# System Design & Engineering Guide (`DESIGN.md`)

This document explains **how FlashTicket works under the hood** in plain, approachable language with visual diagrams — followed by exact verified file/line references, failure timelines, trade-offs, and automated test proofs for **Q1–Q6**.

---

## 0. Big-Picture Architecture, Assumptions & Trade-Offs

> **In Plain English:** Think of FlashTicket like a busy concert ticket booth:
> - **PostgreSQL (The Vault)** is the **Single Source of Truth** for money, seats, orders, and the 4-ticket limit. If it is not committed in PostgreSQL, it did not happen.
> - **Redis (The Fast Whiteboard & Loudspeaker)** handles fast login/logout checks, buffers logs off the database's hot path via Redis Streams, and broadcasts live seat changes across all API servers via Pub/Sub.
> - **Worker (The Back-Office Team)** runs **3 isolated concurrent async loops** (`outbox` every `0.2s`, `telemetry/expiry/alerts` every `1.0s`, and `imports` every `1.0s`) so a 100,000-row seat import never stalls live WebSocket pushes, 10-minute hold expirations, or Admin alerts.

```mermaid
flowchart LR
    Browser["Browser SPA / k6"] -->|"HTTP & WebSocket (:80)"| Nginx["Nginx Reverse Proxy"]
    Nginx -->|"Static UI"| SPA["Dual-Surface SaaS SPA (JS Modules)"]
    Nginx -->|"/api/* & /ws/*"| API1["FastAPI api-1 (512MB)"]
    Nginx -->|"/api/* & /ws/*"| API2["FastAPI api-2 (512MB)"]

    API1 & API2 -->|"ACID Transactions (Orders, Seats, Quotas)"| PG[("PostgreSQL 16 (Single Source of Truth)")]
    API1 & API2 -->|"Auth Cache, Blacklist, Logs Stream"| Redis[("Redis 7 (AOF + Pub/Sub)")]
    API1 & API2 -->|"Async Charge + X-Request-Id"| Pay["Mock Payment Service"]
    Pay -->|"Retried HMAC-SHA256 Webhook"| Nginx

    Worker["Async Worker (3 Isolated Loops)"] -->|"100k COPY Import, Expiry, 2-Phase Outbox, Alerts"| PG
    Worker -->|"Broadcast Seat Events & Drain Logs"| Redis
    Redis -->|"Pub/Sub Fan-Out"| API1 & API2
```

### Core Design Assumptions, Alternatives & Trade-Offs

| Area | Design Assumption & Choice | Alternative Considered | Trade-Off (What We Gain vs. Give Up) | How It Is Verified |
|---|---|---|---|---|
| **Seat Locking & Quota** | Lock quota & seats directly in **PostgreSQL** (`Order -> Quota -> Seat` lock order, `FOR UPDATE` / `SKIP LOCKED` + Partial Unique Index) | Pre-deduct seat inventory in **Redis Lua** + async MQ write to DB | **Gain**: 100% ACID correctness (zero overselling, zero deadlocks, zero Redis-to-DB sync bugs). **Give up**: Single-DB write ceiling (~thousands of TPS vs. 100k+ TPS in Redis). | `test_booking_concurrency.py` + `test_review_hardening.py` + k6 Scenario A (`verify_consistency.sql` = 0 violations) |
| **Auth Revocation** | **Hybrid JWT + Redis** (`auth:revoked:{jti}` blacklist + race-free `SET NX` / overwrite `auth:user:{id}` version cache, **fail-closed `503`**) | Pure stateless JWT, or DB lookup on every request | **Gain**: Instant logout/ban revocation (`~0 ms`) without cache-aside poisoning, `< 1 ms` Redis pipeline check, zero DB load on cache hit. **Give up**: Auth depends on Redis availability. | `test_phase1_auth_admin.py` + `test_3_5_auth_cache_aside_race_cannot_poison_redis_after_deactivation` |
| **DB-to-WebSocket Sync** | **Two-Phase Transactional Outbox** (`outbox_events` in same DB TX -> Phase 1 persists `SeatEvent` `seq` -> Phase 2 marks `PUBLISHED` *only after* `redis.publish` succeeds) | Direct `redis.publish()` inside the HTTP handler, or marking `PUBLISHED` before Redis | **Gain**: Zero ghost updates (if DB rolls back) and zero lost updates (if Redis hiccups or Worker crashes mid-publish). **Give up**: ~0.2s worker polling hop. | `test_phase4_realtime_monitoring.py` + `test_3_1b_outbox_retries_redis_publish_without_duplicate_seq` |
| **Slow WS Clients** | Bounded queue (`maxsize=100`); disconnect on full with code **`4000`** + contiguous `seq` gap catch-up in browser | Unbounded per-client memory queue, or blocking `await send()` | **Gain**: Bounded `O(1)` RAM per client inside 512MB containers; fast clients never stall. **Give up**: Slow clients briefly reconnect & resync via `after_seq`. | `test_phase4_realtime_monitoring.py` + k6 Scenario B (`2,000/2,000` WS + live broadcast) |
| **100k Seat Import** | Stream upload to disk + SHA-256 dedup + 10k-row chunked PostgreSQL **`COPY`** into staging table (`asyncio.to_thread` parser) + 120s stale-job lease recovery | Row-by-row ORM `INSERT` in HTTP request | **Gain**: 100,000 rows imported in `~4s` (`< 60s` SLA) with real monotonic progress ticks (`10k -> 20k -> ... -> 100k`) and automatic crash recovery. **Give up**: Slight staging-table SQL complexity. | `test_phase2_events_import.py` + `test_3_1a_and_3_6_stale_import_reclaimed_and_real_incremental_progress` |
| **500k Excel Report** | **`XlsxWriter(constant_memory=True)`** + keyset-paginated DB batches under `REPEATABLE READ READ ONLY` | Load DataFrame / `openpyxl` workbook in memory | **Gain**: Exports 500k orders in `11.94s` using **`71.98 MiB / 512 MiB`** RAM. **Give up**: Forward-only row writing (cannot edit earlier rows after flushing). | `test_phase5_reports.py` + `loadtest/bench_500k_report.py` |

---

## Q1 — Preventing Seat Overselling

> **In Plain English:** When 50 people click the exact same seat at the exact same millisecond, how do we make sure **only 1 person** gets it — and never deadlock when people cancel and re-buy?
> We use **3 layers of defense** inside one atomic PostgreSQL transaction, following a strict global lock hierarchy (**`Order -> UserEventQuota -> Seat (sorted by id ASC)`**):
> 1. **Idempotency Sticker (`Idempotency-Key`)**: Stops the *same* buyer's double-click or network retry from buying twice (with a 30s lease reclamation if a server crashes mid-flight).
> 2. **Single-File Row Locks (`FOR UPDATE`)**: Locks the buyer's 4-ticket counter first, then locks the requested seats sorted from smallest ID to largest ID so concurrent create/cancel/expire transactions never deadlock each other.
> 3. **Database Unique Rule (`uq_order_items_active_seat`)**: Even if a programmer deleted every row lock in Python, PostgreSQL itself physically refuses to store two active (`LOCKED` or `PAID`) rows for the same seat.

```mermaid
flowchart TD
    Req["POST /api/v1/orders (seat_ids)"] --> Auth["1. Verify JWT + Redis Revocation (orders.py:40, dependencies.py:63)"]
    Auth --> Idem["2. Claim / Reclaim Stale Idempotency-Key = PROCESSING (booking.py:186-248)"]
    Idem --> Window["3. Check PUBLISHED & Sale Window via DB NOW() (booking.py:254-260)"]
    Window --> QLock["4. Lock User Quota Row FOR UPDATE, Check <= 4 (booking.py:272-286)"]
    QLock --> SLock["5. LOCK BEGINS: Sort seat_ids ASC + SELECT seats FOR UPDATE (booking.py:291-299)"]
    SLock --> Check{"All seats AVAILABLE?"}
    Check -->|"No"| Abort["Rollback & Clear PROCESSING Key -> 409 SEAT_UNAVAILABLE"]
    Check -->|"Yes"| Mutate["6. Mark Seats LOCKED + Insert Order & Items + Increment Quota (booking.py:342-373)"]
    Mutate --> Guard["7. DB Last Line of Defense: Partial Unique Index uq_order_items_active_seat (order.py:96-101)"]
    Guard --> Commit["8. LOCK RELEASED: await db.commit() (booking.py:389)"]
```

### 1. Request Path, Lock Acquisition & Release (Exact File & Line Numbers)

Tracing `POST /api/v1/orders` (specific seat purchase) from API ingress to DB commit:

1. **HTTP ingress & auth**: `backend/app/routers/orders.py:40` (`create_order`) validates JWT + Redis revocation (`backend/app/auth/dependencies.py:63`), then calls `create_order_atomic` (`backend/app/services/booking.py:171`).
2. **Idempotency claim & crash-lease check**: `backend/app/services/booking.py:186-248` inserts `idempotency_keys (status='PROCESSING')` in a short committed TX so concurrent retries immediately observe `409 IDEMPOTENCY_IN_PROGRESS` (or reclaims an orphaned `PROCESSING` lease via CAS if older than `IDEMPOTENCY_STALE_SECONDS = 30`).
3. **Sale window check**: `backend/app/services/booking.py:254-260` verifies `Event.status == PUBLISHED` and `sale_start_at <= NOW() <= sale_end_at` using PostgreSQL's clock (`_db_now` at `booking.py:95`).
4. **Quota lock acquired**: `backend/app/services/booking.py:272-279` executes `SELECT ... FROM user_event_quotas WHERE user_id = :u AND event_id = :e FOR UPDATE`, serializing concurrent bookings (and cancellations via `_release_order_resources` at `booking.py:137-143`, which locks `UserEventQuota` *before* `Seat` in the exact same order).
5. **Seat protection BEGINS**: `backend/app/services/booking.py:291-299` sorts `seat_ids` ascending (`sorted(payload.seat_ids)`) to prevent AB/BA deadlocks, then executes `SELECT ... FROM seats WHERE event_id = :e AND id IN (:ids) ORDER BY id ASC FOR UPDATE`.
6. **State check & mutation**: `backend/app/services/booking.py:300-309` verifies every locked seat exists and is `AVAILABLE`; lines `342-373` mark seats `LOCKED`, insert `orders` + `order_items`, increment `user_event_quotas.active_count`, and enqueue an `OutboxEvent`.
7. **Database-level last line of defense**: `backend/app/models/order.py:96-101` defines partial unique index `uq_order_items_active_seat` on `order_items(seat_id) WHERE status IN ('LOCKED', 'PAID')`. Even if application code omitted row locks, PostgreSQL physically rejects a second active item on the same seat.
8. **Seat protection RELEASED**: `backend/app/services/booking.py:389` executes `await db.commit()`, atomically persisting the order, seat locks, quota increment, outbox event, and `COMPLETED` idempotency record while releasing all PostgreSQL row locks.

### 2. Most Dangerous Oversell Failure Sequence & Why Our Design Blocks It

> **In Plain English:** The scariest real-world race is **a late payment receipt arriving after the 10-minute seat hold expired**: User A holds Seat 1, pays at `09:59`, the payment network lags, the 10-minute timer expires at `10:01`, User B buys Seat 1 at `10:02`, and then User A's `"Payment Succeeded!"` webhook arrives at `10:05`. Naive code would mark `order_A = PAID` and sell Seat 1 to **both** User A and User B!

```mermaid
sequenceDiagram
    participant UA as User A
    participant Pay as Mock Payment
    participant W as Expiry Worker
    participant API as Ticketing API + DB
    participant UB as User B

    UA->>API: T+00:00 Lock Seat 1 (order_A, expires T+10:00)
    UA->>Pay: T+09:59 Pay order_A (network lags...)
    W->>API: T+10:01 Sweep expired holds -> order_A = EXPIRED, Seat 1 = AVAILABLE
    UB->>API: T+10:02 Lock & Pay Seat 1 -> order_B = PAID, Seat 1 = SOLD
    Pay->>API: T+10:05 Delayed webhook (order_A = success)
    Note over API: Locks order_A FOR UPDATE, verifies amount, sees status == EXPIRED (or expires_at <= db_now). Ignores late webhook safely!
```

**Failure Timeline (Late Payment Webhook After Lock Expiration)**:
- `T+00:00`: User A locks Seat #1 (`order_A`, `expires_at = T+10:00`).
- `T+09:59`: User A calls `POST /api/v1/orders/{id}/pay` (`orders.py:108`, which locks `order_A` `FOR UPDATE`, verifies `expires_at > db_now`, and idempotently records `payment_id`); `mock-payment` charges the card, then stalls due to network lag.
- `T+10:01`: Expiration Worker runs `expire_pending_orders_once` (`booking.py:523`), locks `order_A` (`FOR UPDATE SKIP LOCKED`), marks `order_A = EXPIRED`, sets Seat #1 = `AVAILABLE`, and marks `order_A`'s `order_item = RELEASED`.
- `T+10:02`: User B locks and pays for Seat #1 (`order_B = PAID`, Seat #1 = `SOLD`).
- `T+10:05`: The delayed `success` webhook for `order_A` finally arrives at `POST /api/v1/payments/webhook` (`orders.py:172`).

**Why our implementation blocks overselling**:
1. `handle_payment_webhook` (`backend/app/services/booking.py:448-479`) locks `order_A` with `FOR UPDATE` (`line 459`), verifies `amount == order.total_amount` (`line 463`), and checks `order.status in (PAID, CANCELLED, EXPIRED)` (`line 471`). Seeing `EXPIRED`, it returns idempotently without touching Seat #1.
2. Even if the webhook arrived at `T+10:00:01` *before* the Worker ran, `line 483` checks `if order.expires_at <= db_now:` against PostgreSQL's clock, rejects the late payment, and transitions `order_A` to `EXPIRED`.
3. Even if a bug bypassed both checks, `uq_order_items_active_seat` (`backend/app/models/order.py:96`) physically prevents two active `order_items` for Seat #1.

*(Residual trade-off: User A was charged at the payment gateway after expiration; in production, the logged warning at `booking.py:486-491` triggers an automated refund/reconciliation workflow.)*

### 3. Concurrency Test & Destructive Verification Proof

**Test**: `backend/tests/concurrency/test_booking_concurrency.py::test_concurrency_q1_50_buyers_racing_for_same_seat_zero_oversell` — launches 50 concurrent users via `asyncio.gather` racing for 1 seat; asserts strictly `1` winner and `49` failures.

**Why both defenses must be disabled to trigger an oversell**: Because Layer 2 (`SELECT ... FOR UPDATE` on `seats`) and Layer 3 (`uq_order_items_active_seat` partial unique index on `order_items`) are **independent defense-in-depth mechanisms**, removing *only one* of them still passes the 50-buyer concurrency test (`1` winner, `49` conflicts — either serialized by row locks or aborted via `IntegrityError -> 409 SEAT_UNAVAILABLE`). To prove the concurrency test genuinely catches race conditions when protection is broken, our destructive experiment temporarily disables **both** `.with_for_update()` in `booking.py` and `unique=True` on `uq_order_items_active_seat`:

```text
tests/concurrency/test_booking_concurrency.py::test_concurrency_q1_50_buyers_racing_for_same_seat_zero_oversell FAILED [100%]

>       assert results.count(True) == 1, f"Expected exactly 1 winner, got {results.count(True)}"
E       AssertionError: Expected exactly 1 winner, got 32
E       assert 32 == 1
=========================== short test summary info ============================
FAILED tests/concurrency/test_booking_concurrency.py::test_concurrency_q1_50_buyers_racing_for_same_seat_zero_oversell - AssertionError: Expected exactly 1 winner, got 32
============================== 1 failed in 4.82s ===============================
```

Without row locks and the partial unique index, **32 of 50 buyers simultaneously won the same seat**. Restoring either (and in production, both) immediately returns the test to `PASSED` (`1` winner, `49` conflicts).

---

## Q2 — State Convergence After Partial Failures

> **In Plain English:** Because PostgreSQL, Redis, and background workers can crash (`kill -9`) at any microsecond, there are brief moments where **PostgreSQL has committed a state transition, but external systems or multi-step workflows haven't finished**.
> We ensure **zero permanently stuck states** using **Two-Phase Transactional Outbox delivery** + **Timestamped Lease Reclamation** on every `PROCESSING` state!

### 1. Partial-Failure Time Windows in This System

1. **Window A (Most Dangerous — Security Boundary): Admin updates `users.role` / `is_active` and commits PostgreSQL, then API crashes (`kill -9`) before updating Redis `auth:user:{id}`** (`backend/app/routers/admin.py:107-121`). During this sub-second window, a deactivated user's old JWT could still pass cached Redis auth checks until Outbox heals Redis.
2. **Window B (Two-Phase Outbox Split): Worker assigns `seq` & commits `SeatEvent` in Phase 1, then crashes or hits a Redis outage before `redis.publish` in Phase 2** (`backend/app/worker.py:118-179`). `SeatEvent` is already in PostgreSQL, while live WebSocket subscribers haven't received the Pub/Sub frame yet.
3. **Window C (Orphaned `PROCESSING` Leases on `kill -9`): API commits `IdempotencyKey = PROCESSING` (`booking.py:203`) or Worker commits `ImportJob = PROCESSING` (`seat_import.py:173`), and is `kill -9`'d before the main work commits**. Without lease expiration, retries on that key or duplicate file uploads would be stuck forever!
4. **Window D (Payment / Log Stream In-Flight): API commits `order = PENDING_PAYMENT`, calls `mock-payment`, and webhook delivery hits transient network errors** (`mock_payment/main.py:66-103`), or **Worker reads log entries from Redis Streams (`XREADGROUP`) and crashes before `XACK`** (`backend/app/worker.py:222-281`).

### 2. Automatic Self-Convergence After `kill -9` (Zero Manual Intervention)

```mermaid
sequenceDiagram
    participant Admin as Admin UI
    participant API as FastAPI Server
    participant PG as PostgreSQL (users + outbox_events)
    participant W as Outbox Worker (0.2s loop)
    participant R as Redis Cache & Pub/Sub

    Admin->>API: PATCH /api/v1/admin/users/42 (is_active = false)
    API->>PG: BEGIN: auth_version += 1 AND INSERT outbox_events (COMMIT)
    Note over API: CRASH! (kill -9 before Redis DEL/SET)
    Note over W: Next outbox tick (~0.2s later)
    W->>PG: SELECT PENDING outbox_events FOR UPDATE SKIP LOCKED
    W->>R: DEL auth:user:42 + PUBLISH ws:auth:revoke
    Note over W: Only marked PUBLISHED AFTER Redis succeeds!
    W->>PG: Mark outbox_event = PUBLISHED (COMMIT)
```

- **Window A (Auth Cache Outbox Compensation)**: `admin.py:99-107` inserts `USER_AUTH_UPDATED` into `outbox_events` **inside the same PostgreSQL transaction** as `auth_version += 1`. If `kill -9` strikes before `admin.py:114-120` updates Redis, the Outbox loop (`worker.py:52-180`, polling every `0.2s`) deletes `auth:user:{id}` and publishes `ws:auth:revoke` within **`<= 0.2–1.0s`**, closing open WebSockets (`4001`) automatically. Verified in `test_req_q2_outbox_compensates_when_sync_redis_delete_fails`.
- **Window B (Two-Phase Outbox Retry Without Duplicate `seq`)**: `process_outbox_once` (`worker.py:62-179`) commits `SeatEvent(seq)` + `payload["assigned_seq"]` in Phase 1 while leaving `OutboxEvent.status = PENDING`. Phase 2 (`lines 135-178`) executes `redis.publish(...)` and commits `OutboxStatus.PUBLISHED` **only if Redis succeeds**. If Redis blips or Worker is `kill -9`'d between Phase 1 and Phase 2, the next `0.2s` tick re-publishes using the saved `assigned_seq` without incrementing `seat_event_seq` twice or losing the broadcast. Verified in `test_3_1b_outbox_retries_redis_publish_without_duplicate_seq`.
- **Window C (Lease Reclamation for Stuck `PROCESSING` Keys & Import Jobs)**:
  - **Idempotency Keys**: If an `IdempotencyKey` remains `PROCESSING` for `>= IDEMPOTENCY_STALE_SECONDS` (`30s`, `booking.py:37, 220-247`), a retry atomically reclaims the lease via Compare-And-Swap (`WHERE status='PROCESSING' AND updated_at = :old_ts`) and completes the booking instead of returning `409` forever (`test_3_1a_stale_processing_idempotency_key_reclaimed_after_crash`).
  - **Seat Import Jobs**: `process_pending_imports_once` (`seat_import.py:392-415`) and `process_import_job` (`lines 156-175`) automatically reclaim any `PROCESSING` job older than `IMPORT_STALE_SECONDS` (`120s`), clear any partial error rows, and run the import cleanly to `COMPLETED` (`test_3_1a_and_3_6_stale_import_reclaimed_and_real_incremental_progress`).
- **Window D (Webhook Retries + Expiration + Redis Streams PEL)**: `mock-payment` retries failed/5xx webhooks up to 4 times with backoff (`0s, 0.25s, 0.8s, 2.0s`); if the API stays unreachable past TTL, `expire_pending_orders_once` releases locked seats after `SEAT_LOCK_TTL_SECONDS` (`600s`), and `process_log_stream_once` (`worker.py:232-243`) reclaims un-`XACK`'d log entries from the Redis Streams Pending Entries List (`0-0`).

### 3. Clock Choice for Lock Expiration & Zero-Sleep Testing

- **Clock used**: **PostgreSQL's `NOW()`** (`backend/app/services/booking.py:95-100`, `_db_now`).
- **Why (Plain English)**: If API Server 1's clock says `10:00:00` and API Server 2's clock drifted to `10:00:15`, orders could expire 15 seconds too early or too late! Using **one single clock — PostgreSQL's `NOW()`** — for setting `expires_at = db_now + 10m` (`booking.py:340`), validating `/pay` (`orders.py:126`), checking late webhooks (`booking.py:483`), and sweeping `WHERE expires_at <= db_now` (`booking.py:535`) guarantees one consistent timeline even when Python application clocks drift.
- **Zero-sleep testing & clock-skew coverage**: `_db_now(db, offset_seconds)` executes `SELECT NOW() + make_interval(secs => :offset)`. Tests pass `now_offset_seconds = SEAT_LOCK_TTL_SECONDS + 10` (`test_req_q2_3_zero_sleep_timeout_expiration_using_db_clock`) to fast-forward DB time deterministically in `< 10 ms` without `sleep()`.

### 4. Concurrent Workers Sweeping the Same Expired Order

- **Still 100% correct**. The exact line that guarantees two workers never double-release the same expired order is **`backend/app/services/booking.py:545`**:
  ```python
  .with_for_update(skip_locked=True)
  ```
- **Why**: Worker 1 locks expired order `X`; Worker 2's `SKIP LOCKED` skips any row another worker is already cleaning up, preventing double-decrementing `user_event_quotas.active_count` (and batch releases sort orders deterministically at `line 552` while locking `Quota -> Seat` inside `_release_order_resources` at `lines 137-153` so concurrent cancel + re-buy never deadlocks). Verified by `test_concurrency_q2_4_two_workers_sweeping_same_expired_order_no_double_release` and `test_3_4_concurrent_cancel_and_repurchase_same_seats_zero_deadlock`.

---

## Q3 — Retries, Idempotency & 4-Ticket Limit

### 1. Client Timeout Retry With Same `Idempotency-Key` (`booking.py:186-248`)

> **In Plain English:** Every checkout click sends a unique receipt number (`Idempotency-Key`). If the user's Wi-Fi lags and retries with the same receipt number, the server checks its `idempotency_keys` table before touching any seats.

```mermaid
flowchart LR
    Retry["Client Sends POST /orders with Idempotency-Key K"] --> Lookup{"Does (user_id, K) exist?"}
    Lookup -->|"No"| Claim["Insert status=PROCESSING (commit) & Run Booking"]
    Lookup -->|"Yes: Hash Mismatch"| E422["422 IDEMPOTENCY_KEY_CONFLICT"]
    Lookup -->|"Yes: PROCESSING (< 30s)"| E409["409 IDEMPOTENCY_IN_PROGRESS"]
    Lookup -->|"Yes: PROCESSING (>= 30s crashed)"| Reclaim["CAS Reclaim Lease & Run Booking"]
    Lookup -->|"Yes: status == COMPLETED"| Replay["201 Created (Replay Saved Order JSON)"]
```

| Scenario | HTTP Status & Response | Why |
|---|---|---|
| **First request already succeeded** | `201 Created` + exact cached `OrderResponse` JSON | Replaying the stored response lets the timed-out client recover its order cleanly without creating a duplicate order or consuming extra quota. |
| **First request still in progress** | `409 Conflict` (`IDEMPOTENCY_IN_PROGRESS`) | Claiming `status='PROCESSING'` in an initial committed TX makes in-flight work visible immediately; rejecting concurrent duplicate work prevents double-booking (and if the worker was `kill -9`'d, a retry after `30s` safely reclaims the stale lease via CAS). |
| **Same key, different payload** | `422 Unprocessable Entity` (`IDEMPOTENCY_KEY_CONFLICT`) | Request SHA-256 hash (`compute_request_hash`) mismatches the stored hash; prevents a client bug from silently returning an old order for different seats. |

*(Likewise, `POST /api/v1/orders/{id}/pay` at `orders.py:108-168` locks the `Order` row `FOR UPDATE` and returns `202` idempotently with the existing `order.payment_id` if payment was already initiated, preventing double-charging on retry. Verified by `test_req_q3_1_idempotency_three_scenarios` and `test_4_1_pay_idempotency_prevents_double_charge_and_webhook_verifies_amount`.)*

### 2. Concurrent Requests by Same User Exceeding 4 Tickets

- **Yes — quota check and write happen inside the exact same atomic DB transaction**:
  - `backend/app/services/booking.py:272-279` locks the `(user_id, event_id)` row in `user_event_quotas` with `.with_for_update()`.
  - `line 281` checks `quota.active_count + qty <= 4`, and `line 370` increments `quota.active_count += qty` before `commit()` at `line 389`.
  - `backend/app/models/order.py:127` adds a DB `CHECK (active_count >= 0 AND active_count <= 4)` constraint as a hard floor/ceiling.
- **If it were NOT atomic (Plain English)**: If Request A (3 tickets) and Request B (3 tickets) both ran `SELECT active_count` without a row lock at the same millisecond, both would read `0`, both would think `0 + 3 <= 4` is fine, and the user would buy **6 tickets**! With `FOR UPDATE`, Request B waits until Request A commits `active_count = 3`, then immediately fails `3 + 3 > 4` with `409 QUOTA_EXCEEDED`. Verified by `test_concurrency_q3_2_same_user_two_concurrent_3_ticket_requests_capped_at_4`.

### 3. Seat Auto-Allocation ("Best Available"): Inside DB vs. App Memory

> **In Plain English:** Imagine 100 people walk up to 10,000 empty VIP seats and say *"Give me any 1 VIP seat!"*
> - **Bad way (App Memory)**: All 100 Python workers ask the DB *"What's free?"*, all 100 hear *"Seat 1!"*, all 100 fight over Seat 1 — **1 person wins and 99 people get an error** even though 9,999 seats are empty!
> - **Our way (`FOR UPDATE SKIP LOCKED` inside PostgreSQL)**: Buyer 1 grabs Seat 1; Buyer 2 sees Seat 1 is locked, **skips it automatically**, and grabs Seat 2; Buyer 3 grabs Seat 3. **All 100 succeed in parallel on the first try!**

```mermaid
flowchart TD
    subgraph Bad["Bad: Pick in App Memory (99% Collision)"]
        M1["Buyer 1 reads Seat 1"] --> Fight["All 3 try to lock Seat 1"]
        M2["Buyer 2 reads Seat 1"] --> Fight
        M3["Buyer 3 reads Seat 1"] --> Fight
        Fight --> Fail["1 Succeeds, 2 Fail (even with 9,999 empty seats!)"]
    end

    subgraph Good["Ours: Pick in DB via FOR UPDATE SKIP LOCKED"]
        D1["Buyer 1"] -->|"Locks"| S1["Seat 1 (201 Created)"]
        D2["Buyer 2"] -->|"Skips 1 -> Locks"| S2["Seat 2 (201 Created)"]
        D3["Buyer 3"] -->|"Skips 1,2 -> Locks"| S3["Seat 3 (201 Created)"]
    end
```

- **Picked inside PostgreSQL** (`backend/app/services/booking.py:315-327`):
  ```sql
  SELECT ... FROM seats
  WHERE event_id = :e AND zone_id = :z AND status = 'AVAILABLE'
  ORDER BY id ASC LIMIT :qty
  FOR UPDATE SKIP LOCKED
  ```
- **Edge-case trade-off**: When only the *very last* 1–2 seats remain and an in-flight transaction temporarily holds a row lock on them (before potentially rolling back on a quota error), `SKIP LOCKED` returns `409 INSUFFICIENT_SEATS` immediately rather than blocking all concurrent callers — trading rare end-of-inventory retryable `409`s for massive throughput during peak flash sales.
- **Verified by**: `test_concurrency_q3_3_zone_auto_allocation_skip_locked_no_double_assignment` (10 concurrent buyers requesting 1 seat each in the same zone claim 10 distinct seats with `0` failures).

---

## Q4 — Real-Time Seat Push

> **In Plain English:** How do 2,000 browsers watching the live stadium seat map stay in sync across multiple API servers without missing updates or crashing server memory?
> Every seat change gets a **strictly contiguous sequence number (`seq = 1, 2, 3...`)** assigned in PostgreSQL. If a browser ever sees `seq` jump from `10` to `13`, it immediately detects the gap and fetches `11..12` (or reloads a full snapshot if it fell `> 500` events behind)!

```mermaid
flowchart LR
    TX["1. Booking / Payment TX"] -->|"Insert OutboxEvent"| PG[("PostgreSQL")]
    PG -->|"2. Phase 1: Assign seq = N+1 & Persist SeatEvent"| W["Outbox Worker (worker.py:52-180)"]
    W -->|"3. Phase 2: PUBLISH then mark PUBLISHED"| R[("Redis Pub/Sub ws:event:{id}")]
    R -->|"4. Fan-Out"| A1["api-1 Bounded Queue (max 100)"]
    R -->|"4. Fan-Out"| A2["api-2 Bounded Queue (max 100)"]
    A1 -->|"Contiguous seq check"| B1["Browser Seat Map (seat_map.js:507)"]
    A2 -->|"Queue Full -> Close 4000"| B2["Slow Browser -> Reconnect ?since_seq=N"]
```

### 1. Path From DB Commit to Subscribers & Multi-Replica Ordering

1. Booking/webhook/cancel/expire commits `OutboxEvent(event_type="SEAT_STATUS_CHANGED")` **without locking the `events` row** (avoiding a hot-row bottleneck during flash sales).
2. The dedicated `outbox` loop in the Worker drains `outbox_events` ordered by `id ASC` (`backend/app/worker.py:52-180`), locks the `Event` row in batch, assigns dense gap-free `seq = event.seat_event_seq + 1`, commits `SeatEvent(event_id, seq, ...)` in Phase 1, and in Phase 2 publishes to Redis Pub/Sub `ws:event:{event_id}` *before* marking the outbox row `PUBLISHED`.
3. Every API replica (`api-1`, `api-2`) receives the Pub/Sub message in `RealtimeHub._listen_loop` (`backend/app/services/realtime.py:147`) and fans it out to local WebSocket subscribers.
- **Ordering guarantee**: Guaranteed by **PostgreSQL** (`events.seat_event_seq` + `UNIQUE (event_id, seq)` on `seat_events`) with a **single Outbox sequencer loop** (`api-1` and `api-2` can scale horizontally to `N` replicas without affecting sequence order; if multiple Worker replicas were ever run, `outbox_events.id` commit order vs. `Event` row lock order could transpose two concurrent batches, though `seq` itself remains strictly dense and monotonic).

### 2. Missed Event Detection & Recovery

- `GET /api/v1/events/{id}/seats` returns the full seat snapshot plus `last_seq`.
- Browser connects to `WS /ws/events/{id}?since_seq={last_seq}` (`frontend/js/pages/seat_map.js` + `frontend/js/realtime.js`, authenticating via initial JSON frame so JWTs never appear in URLs or Nginx logs).
- Server uses **subscribe-before-catchup** (`backend/app/routers/monitoring.py:158-209`): it registers the client's live memory queue *before* querying `seat_events WHERE seq > since_seq` (up to `500` rows) and deduplicates live vs. replayed frames by `seq`.
- **Client-side contiguous gap detection (`frontend/js/pages/seat_map.js:504-518, 1122-1131`)**:
  1. On every `seat_update` frame, if `lastSeq > 0 && evt.seq > lastSeq + 1`, the browser immediately calls `catchUpSeatEvents(lastSeq)` (`GET /api/v1/events/{id}/seat-events?after_seq={lastSeq}`) to fill the exact missing range.
  2. On WebSocket `hello` after a long disconnect where `msg.current_seq - lastSeq > 500` (exceeding the 500-event WS catch-up window), `seat_map.js:1126` triggers a full `loadSeats(false)` snapshot reload so the map never drifts permanently out of sync.

### 3. Slow-Client Backpressure Policy

- Each subscriber gets a bounded `asyncio.Queue(maxsize=100)` (`backend/app/services/realtime.py:63`).
- On `asyncio.QueueFull`, `_enqueue_or_trip_breaker` (`realtime.py:100-108`) immediately disconnects that slow client with WebSocket close code **`4000` (`SLOW_CONSUMER_RESYNC_REQUIRED`)**.
- **Trade-off**:
  - **What we give up**: Uninterrupted WebSocket uptime for clients on stalled/2G connections.
  - **What we gain**: Strictly bounded `O(1)` server RAM per connection (vital under the `512 MB` API container limit) and zero head-of-line blocking for healthy buyers.
- **Worst-case staleness**: While the slow client's 100-item buffer fills plus reconnect backoff (`~1.0–1.5s` first retry in `frontend/js/realtime.js`), its screen can lag by up to **~100 seat changes for ~1–3 seconds** before reconnecting and resyncing via `after_seq` (or full snapshot reload if `> 500` behind).

### 4. Scenario B Measured Results

See [`LOADTEST.md`](LOADTEST.md#4-scenario-b--2000-concurrent-websocket-subscribers): **`100.00%` (`2,000 / 2,000`)** concurrent WebSocket handshake & JSON-frame auth success, `ws_connecting` `p50 = 0.92 ms`, `p95 = 6.85 ms`, `p99 = 56.94 ms`, live `seat_update` broadcast fan-out verified across subscribers, while container memory stayed flat at `137 MiB / 512 MiB` (`api-1`) and `131.1 MiB / 512 MiB` (`api-2`).

---

## Q5 — Authorization & Instant Credential Invalidation

> **In Plain English:** Standard JWTs stay valid until their printed expiration time even if the user logs out or gets banned.
> To make logout and account bans **instant** without hitting PostgreSQL on every request — and without suffering from **cache-aside race conditions** — we combine JWTs with **1 sub-millisecond Redis pipeline check**:
> - **Logout** blacklists *that single token's ID (`jti`)* in Redis until it naturally expires.
> - **Admin Ban / Role Change** increments `users.auth_version`, deletes AND immediately overwrites `auth:user:{id}` in Redis, while cache-miss readers only populate Redis with **`SET NX`** (set-if-not-exists) + re-read so a slow reader can never overwrite a newer ban!

```mermaid
flowchart TD
    Req["Incoming Request with Bearer JWT"] --> Sig["1. Verify JWT Signature & exp Locally"]
    Sig --> Pipe["2. Single Redis Pipeline (dependencies.py:74-77): EXISTS auth:revoked:{jti} + GET auth:user:{id}"]
    Pipe -->|"Redis Down"| E503["Fail-Closed: 503 AUTH_STORE_UNAVAILABLE"]
    Pipe -->|"is_revoked == 1"| E401A["401 TOKEN_REVOKED (Logged Out)"]
    Pipe -->|"Cache Miss"| DB["Query PostgreSQL users + SET auth:user:{id} NX EX 300 + Re-Read (dependencies.py:92-112)"]
    Pipe -->|"Cache Hit"| Check
    DB --> Check{"is_active AND token.auth_version == state.auth_version?"}
    Check -->|"No"| E401B["401 USER_INACTIVE / TOKEN_SUPERSEDED"]
    Check -->|"Yes"| RBAC["3. Enforce require_roles() & Resource Ownership"]
```

### 1. Immediate Revocation, Cost & Race-Free Cache Consistency

- **Mechanism** (`backend/app/auth/dependencies.py:63-128`):
  - **Logout** (`auth.py:126-148`): Writes `auth:revoked:{jti}` to Redis with `TTL = max(1, exp - now)` and publishes `ws:auth:revoke` to close open WebSockets (`code=4001`). Redis runs with `--appendonly yes`.
  - **Deactivate / Role Change** (`admin.py:85-121`): Inside one DB TX, increments `users.auth_version += 1` and writes `USER_AUTH_UPDATED` to `outbox_events`, then synchronously runs `redis.delete(key)` + unconditional `redis.set(key, new_state, ex=300)` + `redis.publish("ws:auth:revoke", ...)`.
  - **Eliminating the cache-aside race (`dependencies.py:104-112`)**: If Request A experienced a cache miss and read old DB state (`auth_version=1`) *just before* an Admin committed `auth_version=2` and wrote `auth_version=2` into Redis, Request A uses `await redis.set(cache_key, stale_payload, ex=300, nx=True)` — which is a **no-op** because the Admin's `auth_version=2` key already exists — and re-reads the authoritative state from Redis! Verified by `test_3_5_auth_cache_aside_race_cannot_poison_redis_after_deactivation`.
  - **Per-request check**: Single Redis pipeline (`EXISTS auth:revoked:{jti}` + `GET auth:user:{id}`). If Redis is unreachable, auth **fails closed (`503 AUTH_STORE_UNAVAILABLE`)**.
- **Measured per-request cost**: **1 Redis pipeline RTT** (`< 0.5 ms` incremental Redis lookup overhead on local Docker network; `< 10 ms` p99 full end-to-end `/api/v1/auth/me` HTTP cycle in `test_bench_q5_1_redis_auth_lookup_latency_and_hit_rate`).
- **Max inconsistency window**: **~0 ms** in the normal path (race-free synchronous Redis overwrite + `SET NX` on miss); **`<= 0.2–1.0 seconds`** if the API is `kill -9`'d between DB commit and Redis update (healed by the `0.2s` Outbox Worker loop).

### 2. Deactivated User With Running Seat Import Job

- **Choice**: **Cancel (`CANCELLED`)**.
- **Implementation**: `backend/app/services/seat_import.py:183` checks `_is_creator_active` before starting, streams 10,000-row chunks into the staging table (committing real intermediate `processed_rows` ticks via `_commit_progress_tick` at `lines 241-251`), and **re-checks `_is_creator_active` at `line 306`** right before moving rows from `staging_seats` into `seats`. If the account was deactivated mid-import, the staging transaction rolls back cleanly and `seats` remains untouched.
- **Why**: A deactivated or compromised account must not continue mutating system inventory via a background job queued moments before suspension.

### 3. Systematic Endpoint Authorization Verification

- **Single source of truth**: Every `/api/v1/*` route must explicitly declare `@public_endpoint` or `Depends(require_roles(...))`, and every `/ws/*` route must authenticate via `_authenticate_ws`. In addition, `DRAFT` events are strictly hidden from `Viewer` and non-owner `User` accounts across REST (`events.py:57, 134, 152, 310`, `monitoring.py:132`) and WebSockets (`monitoring.py:171-177`).
- **Automated RBAC matrix test** (`backend/tests/integration/test_rbac_matrix.py` + `test_4_2_draft_events_hidden_from_viewer_and_other_users_on_rest_and_ws`):
  1. Introspects `app.routes` across **both `APIRoute` (`/api/v1/*`) and `APIWebSocketRoute` (`/ws/*`)** and fails immediately if any endpoint omits explicit auth enforcement.
  2. Automatically tests Anonymous (`401`), disallowed roles (`403`), and allowed roles (`2xx`) across every route.
  3. Verifies resource-level ownership (`User B` editing/deleting `User A`'s event or accessing `User A`'s `DRAFT` event -> `403`/`404`).
- **Easiest endpoint to accidentally get wrong**: **`GET /api/v1/events/{event_id}/report.xlsx`** — because `Viewer` *is* permitted to export reports for **all** events, whereas `User` may export reports **only for events they created**! A role-only guard `require_roles(ADMIN, USER, VIEWER)` passes both roles, which would accidentally let `User B` download `User A`'s private revenue report unless the ownership check `if current_user.role == USER and event.owner_id != current_user.id` (`backend/app/routers/reports.py:44`) is explicitly enforced and tested.

---

## Q6 — Monitoring & Telemetry

> **In Plain English:** When two API servers (`api-1` and `api-2`) run side-by-side, you **cannot average their `p99` latencies**. Instead, each server records request durations into **19 fixed speed buckets** (`<5ms` .. `>5000ms`), including **every unhandled `500` exception**, and we **add the buckets together** across all servers every second to compute the true system-wide `p50 / p95 / p99`!

```mermaid
flowchart LR
    A1["api-1 Middleware (Captures All 2xx/4xx/500s into 19 Buckets)"] -->|"1s Upsert (ts, 'api-1')"| M[("PostgreSQL metrics_1s")]
    A2["api-2 Middleware (Captures All 2xx/4xx/500s into 19 Buckets)"] -->|"1s Upsert (ts, 'api-2')"| M
    M -->|"Sum Counts & Add 19 Buckets"| W["Worker Telemetry Loop (metrics.py:345)"]
    W -->|"Check HTTP + Business Rules"| Alert["Alerts Table + /ws/admin/monitoring"]
```

### 1. Data Sources, Windows & Storage

| Metric | Layer Measured | Time Window | Storage Strategy |
|---|---|---|---|
| **RPS & Error Rate (All 5xx incl. Unhandled 500s)** | FastAPI `RequestContextMiddleware` (`middleware.py:26-47`, wrapping `call_next` in `try/except Exception`) + `@app.exception_handler(Exception)` (`errors.py:83`) | 1-second buckets | Batch-upserted every 1s into `metrics_1s(ts_second, replica_id)` |
| **p50 / p95 / p99 Latency** | FastAPI HTTP Middleware (`perf_counter_ns`) into 19-bucket histogram | 1-second buckets | Stored as 19-integer JSON array `latency_buckets` in `metrics_1s`, summed across replicas |
| **Live WS Connections** | In-process `RealtimeHub.active_connection_count` (`realtime.py:45`) | Point-in-time gauge sampled every 1s | Stored per replica in `metrics_1s.ws_connections`, summed across replicas |
| **Business Health Counters** | Middleware (`POST /orders`) + Webhook handler (`booking.py:511, 515`) | 1-second buckets | Stored in `metrics_1s` (`booking_*`, `payment_*`) for business-level alerting |

*(Architectural boundary note: `RequestContextMiddleware` measures execution time inside the FastAPI ASGI app; requests dropped at the client socket or queued in Nginx/OS listen backlog before reaching Uvicorn appear in client-side load-test timeouts rather than ASGI middleware metrics.)*

### 2. "All HTTP Charts Green (200 OK), Yet Users Are Suffering"

- **Concrete scenario**: `POST /orders` returns `201`, `POST /orders/{id}/pay` returns `202`, and `mock-payment` calls `POST /payments/webhook` returning `200 OK` — **but every webhook payload says `status="fail"`** (broken downstream card processor), or the Outbox queue lags so buyers' live seat maps freeze while HTTP endpoints return `200 OK` at `< 15 ms` latency and `0%` 5xx errors!
- **How our system detects it**: The Worker's isolated telemetry loop runs `detect_anomalies_for_point` (`backend/app/services/metrics.py:277-327`) evaluating **domain/business signals** alongside HTTP metrics (`HIGH_ERROR_RATE`, `HIGH_P99_LATENCY`), firing `CRITICAL` alerts for **`PAYMENT_FAILURE_SPIKE`** (`payment_failure_rate > 50%`) and **`OUTBOX_LAG_HIGH`** (`oldest unpublished outbox row > 5s`), persisting them to `alerts` and pushing live notifications to `/ws/admin/monitoring`. Verified by `test_anomaly_detector_catches_silent_http_200_payment_failures_and_outbox_lag` and `test_3_3_unhandled_500_exception_recorded_in_metrics_and_returns_unified_json`.

### 3. Multi-Replica Metrics Aggregation & 20-Second Clock Skew

- **Avoiding double-counting & overwrites**: `metrics_1s` uses composite primary key **`(ts_second, replica_id)`** so `api-1` and `api-2` upsert independent rows (`ON CONFLICT DO UPDATE`) without overwriting each other. At query time, request counts, WS gauges, and 19-bucket latency histograms are **summed** across replicas (`sum_histograms` + `quantile_from_buckets`).
- **What happens on the chart if `api-2`'s clock lags by 20 seconds**:
  1. At live second `T`, `api-2` stamps its traffic with `T - 20s`, so the rightmost live point `T` on the Admin chart initially shows **only ~50% of true RPS** (`api-1` alone).
  2. Simultaneously, the historical point **20 seconds earlier (`T - 20s`) retroactively jumps upward** to ~100% RPS as `api-2`'s delayed bucket lands there — creating a visible "step down" over the most recent 20 seconds of the live line chart.

### 4. When Two Data Sources Disagree, Which One Do We Trust?

- **For inventory, orders, and money**: Always trust **PostgreSQL transactional tables (`orders`, `seats`, `order_items`)** over telemetry (`metrics_1s` / Redis / memory counters), because transactional tables are ACID-durable and constraint-checked while up to 1s of in-memory telemetry can be lost on `kill -9`.
- **For end-user availability under saturation (e.g., k6 client timeout rate vs. ASGI `metrics_1s` 5xx rate)**: Trust **client-side / edge measurements** for true user-perceived error & timeout rate, because requests that time out waiting in the TCP/Nginx backlog before entering FastAPI never reach ASGI middleware (`LOADTEST.md` Section 3).
