# System Design & Engineering Guide (`DESIGN.md`)

This document explains **how FlashTicket works under the hood** in plain, approachable language with visual diagrams — followed by exact file/line references, failure timelines, trade-offs, and automated test proofs for **Q1–Q6**.

---

## 0. Big-Picture Architecture, Assumptions & Trade-Offs

> **In Plain English:** Think of FlashTicket like a busy concert ticket booth:
> - **PostgreSQL (The Vault)** is the **Single Source of Truth** for money, seats, orders, and the 4-ticket limit. If it is not committed in PostgreSQL, it did not happen.
> - **Redis (The Fast Whiteboard & Loudspeaker)** handles fast login/logout checks, buffers logs/metrics off the database's hot path, and broadcasts live seat changes across all API servers.
> - **Worker (The Back-Office Assistant)** runs background chores every second: importing 100k seat files, unlocking expired 10-minute unpaid holds, relaying live seat updates, and firing Admin alerts.

```mermaid
flowchart LR
    Browser["Browser SPA / k6"] -->|"HTTP & WebSocket (:80)"| Nginx["Nginx Reverse Proxy"]
    Nginx -->|"Static UI"| SPA["Frontend SPA (JS Modules)"]
    Nginx -->|"/api/* & /ws/*"| API1["FastAPI api-1 (512MB)"]
    Nginx -->|"/api/* & /ws/*"| API2["FastAPI api-2 (512MB)"]

    API1 & API2 -->|"ACID Transactions (Orders, Seats, Quotas)"| PG[("PostgreSQL 16 (Single Source of Truth)")]
    API1 & API2 -->|"Auth Cache, Blacklist, Logs Stream"| Redis[("Redis 7 (AOF + Pub/Sub)")]
    API1 & API2 -->|"Async Charge + X-Request-Id"| Pay["Mock Payment Service"]
    Pay -->|"HMAC-SHA256 Webhook"| Nginx

    Worker["Async Worker"] -->|"100k COPY Import, Expiry, Outbox, Metrics"| PG
    Worker -->|"Broadcast Seat Events & Drain Logs"| Redis
    Redis -->|"Pub/Sub Fan-Out"| API1 & API2
```

### Core Design Assumptions, Alternatives & Trade-Offs

| Area | Design Assumption & Choice | Alternative Considered | Trade-Off (What We Gain vs. Give Up) | How It Is Verified |
|---|---|---|---|---|
| **Seat Locking & Quota** | Lock seats & 4-ticket quota directly in **PostgreSQL** (`FOR UPDATE` / `SKIP LOCKED` + Partial Unique Index) | Pre-deduct seat inventory in **Redis Lua** + async MQ write to DB | **Gain**: 100% ACID correctness (zero overselling, zero Redis-to-DB sync bugs). **Give up**: Single-DB write ceiling (~thousands of TPS vs. 100k+ TPS in Redis). | `test_booking_concurrency.py` + k6 Scenario A (`verify_consistency.sql` = 0 violations) |
| **Auth Revocation** | **Hybrid JWT + Redis** (`auth:revoked:{jti}` blacklist + `auth:user:{id}` version cache, **fail-closed `503`**) | Pure stateless JWT, or DB lookup on every request | **Gain**: Instant logout/ban revocation (`~0 ms`) with `< 1 ms` Redis pipeline check and zero DB load on cache hit. **Give up**: Auth depends on Redis availability. | `test_phase1_auth_admin.py` |
| **DB-to-WebSocket Sync** | **Transactional Outbox** (`outbox_events` in same DB TX -> Worker -> Redis Pub/Sub) | Direct `redis.publish()` inside the HTTP handler | **Gain**: Zero ghost updates (if DB rolls back) and zero lost updates (if Redis hiccups or API crashes). **Give up**: ~0.1–1.0s worker polling hop. | `test_phase4_realtime_monitoring.py` |
| **Slow WS Clients** | Bounded queue (`maxsize=100`); disconnect on full with code **`4000`** | Unbounded per-client memory queue, or blocking `await send()` | **Gain**: Bounded `O(1)` RAM per client inside 512MB containers; fast clients never stall. **Give up**: Slow clients briefly reconnect & resync via `after_seq`. | `test_phase4_realtime_monitoring.py` + k6 Scenario B (`2,000/2,000` WS) |
| **100k Seat Import** | Stream upload to disk + SHA-256 dedup + PostgreSQL **`COPY`** into staging table | Row-by-row ORM `INSERT` in HTTP request | **Gain**: 100,000 rows imported well under 60s without blocking API workers or duplicate imports. **Give up**: Slight staging-table SQL complexity. | `test_phase2_events_import.py` |
| **500k Excel Report** | **`XlsxWriter(constant_memory=True)`** + keyset-paginated DB batches under `REPEATABLE READ` | Load DataFrame / `openpyxl` workbook in memory | **Gain**: Exports 500k orders in `11.94s` using **`71.98 MiB / 512 MiB`** RAM. **Give up**: Forward-only row writing (cannot edit earlier rows after flushing). | `test_phase5_reports.py` + 500k benchmark in `LOADTEST.md` |

---

## Q1 — Preventing Seat Overselling

> **In Plain English:** When 50 people click the exact same seat at the exact same millisecond, how do we make sure **only 1 person** gets it?
> We use **3 layers of defense** inside one "all-or-nothing" PostgreSQL transaction:
> 1. **Idempotency Sticker (`Idempotency-Key`)**: Stops the *same* buyer's double-click or network retry from buying twice.
> 2. **Single-File Row Locks (`FOR UPDATE`)**: Puts a *"Do Not Touch — In Use"* lock on the buyer's 4-ticket counter and the requested seats (always sorted from smallest ID to largest ID so two buyers never deadlock each other).
> 3. **Database Unique Rule (`uq_order_items_active_seat`)**: Even if a programmer made a bug and deleted every lock in Python, PostgreSQL itself physically refuses to store two active (`LOCKED` or `PAID`) rows for the same seat.

```mermaid
flowchart TD
    Req["POST /api/v1/orders (seat_ids)"] --> Auth["1. Verify JWT + Redis Revocation (orders.py:36)"]
    Auth --> Idem["2. Claim Idempotency-Key = PROCESSING (booking.py:177-193)"]
    Idem --> Window["3. Check PUBLISHED & Sale Window via DB NOW() (booking.py:217-226)"]
    Window --> QLock["4. Lock User Quota Row FOR UPDATE, Check <= 4 (booking.py:239-252)"]
    QLock --> SLock["5. LOCK BEGINS: Sort seat_ids ASC + SELECT seats FOR UPDATE (booking.py:257-265)"]
    SLock --> Check{"All seats AVAILABLE?"}
    Check -->|"No"| Abort["Rollback & Return 409 SEAT_UNAVAILABLE"]
    Check -->|"Yes"| Mutate["6. Mark Seats LOCKED + Insert Order & Items + Increment Quota (booking.py:319-337)"]
    Mutate --> Guard["7. DB Last Line of Defense: Partial Unique Index uq_order_items_active_seat (order.py:95-100)"]
    Guard --> Commit["8. LOCK RELEASED: await db.commit() (booking.py:355)"]
```

### 1. Request Path, Lock Acquisition & Release (Exact File & Line Numbers)

Tracing `POST /api/v1/orders` (specific seat purchase) from API ingress to DB commit:

1. **HTTP ingress & auth**: `backend/app/routers/orders.py:36` (`create_order`) validates JWT + Redis revocation (`backend/app/auth/dependencies.py:55`), then calls `create_order_atomic` (`backend/app/services/booking.py:163`).
2. **Idempotency claim**: `backend/app/services/booking.py:177-193` inserts `idempotency_keys (status='PROCESSING')` in a short committed TX so concurrent retries immediately observe `409 IDEMPOTENCY_IN_PROGRESS`.
3. **Sale window check**: `backend/app/services/booking.py:217-226` verifies `Event.status == PUBLISHED` and `sale_start_at <= NOW() <= sale_end_at` using PostgreSQL's clock.
4. **Quota lock acquired**: `backend/app/services/booking.py:239-245` executes `SELECT ... FROM user_event_quotas WHERE user_id = :u AND event_id = :e FOR UPDATE`, serializing concurrent bookings by the same user on the same event.
5. **Seat protection BEGINS**: `backend/app/services/booking.py:257-265` sorts `seat_ids` ascending (`sorted(payload.seat_ids)`) to prevent AB/BA deadlocks, then executes `SELECT ... FROM seats WHERE event_id = :e AND id IN (:ids) ORDER BY id ASC FOR UPDATE`.
6. **State check & mutation**: `backend/app/services/booking.py:268-276` verifies every locked seat is `AVAILABLE`; lines `319-336` mark seats `LOCKED`, insert `orders` + `order_items`, and increment `user_event_quotas.active_count`.
7. **Database-level last line of defense**: `backend/app/models/order.py:95-100` defines partial unique index `uq_order_items_active_seat` on `order_items(seat_id) WHERE status IN ('LOCKED', 'PAID')`. Even if application code omitted row locks, PostgreSQL physically rejects a second active item on the same seat.
8. **Seat protection RELEASED**: `backend/app/services/booking.py:355` executes `await db.commit()`, atomically persisting the order, seat locks, quota increment, outbox event, and completed idempotency record while releasing all PostgreSQL row locks.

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
    Note over API: Locks order_A FOR UPDATE, sees status == EXPIRED (or expires_at <= db_now). Ignores late webhook safely!
```

**Failure Timeline (Late Payment Webhook After Lock Expiration)**:
- `T+00:00`: User A locks Seat #1 (`order_A`, `expires_at = T+10:00`).
- `T+09:59`: User A calls `/pay`; `mock-payment` accepts payment, then stalls due to network lag.
- `T+10:01`: Expiration Worker runs (`expire_pending_orders_once`), locks `order_A` (`FOR UPDATE SKIP LOCKED`), marks `order_A = EXPIRED`, sets Seat #1 = `AVAILABLE`, and marks `order_A`'s `order_item = RELEASED`.
- `T+10:02`: User B locks and pays for Seat #1 (`order_B = PAID`, Seat #1 = `SOLD`).
- `T+10:05`: The delayed `success` webhook for `order_A` finally arrives at `POST /api/v1/payments/webhook`.

**Why our implementation blocks overselling**:
1. `handle_payment_webhook` (`backend/app/services/booking.py:424`) locks `order_A` with `FOR UPDATE` and checks `order.status in (PAID, CANCELLED, EXPIRED)` (`line 429`). Seeing `EXPIRED`, it returns idempotently without touching Seat #1.
2. Even if the webhook arrived at `T+10:00:01` *before* the Worker ran, `line 440` checks `if order.expires_at <= db_now:` against PostgreSQL's clock, rejects the late payment, and transitions `order_A` to `EXPIRED`.
3. Even if a bug bypassed both checks, `uq_order_items_active_seat` (`backend/app/models/order.py:96`) physically prevents two active `order_items` for Seat #1.

*(Residual trade-off: User A was charged at the payment gateway after expiration; in production, the logged warning at `line 444` triggers an automated refund workflow.)*

### 3. Concurrency Test & Destructive Verification Proof

**Test**: `backend/tests/concurrency/test_booking_concurrency.py::test_concurrency_q1_50_buyers_racing_for_same_seat_zero_oversell` — launches 50 concurrent users via `asyncio.gather` racing for 1 seat; asserts strictly `1` winner and `49` failures.

**Destructive Experiment** (temporarily stripping `.with_for_update()` in `booking.py` and changing `uq_order_items_active_seat` to `unique=False` inside an ephemeral test container):

```text
tests/concurrency/test_booking_concurrency.py::test_concurrency_q1_50_buyers_racing_for_same_seat_zero_oversell FAILED [100%]

>       assert results.count(True) == 1, f"Expected exactly 1 winner, got {results.count(True)}"
E       AssertionError: Expected exactly 1 winner, got 32
E       assert 32 == 1
=========================== short test summary info ============================
FAILED tests/concurrency/test_booking_concurrency.py::test_concurrency_q1_50_buyers_racing_for_same_seat_zero_oversell - AssertionError: Expected exactly 1 winner, got 32
============================== 1 failed in 4.82s ===============================
```

Without locks and the partial unique index, **32 of 50 buyers simultaneously won the same seat**. Restoring both guards immediately returns the test to `PASSED` (`1` winner, `49` conflicts).

---

## Q2 — State Convergence After Partial Failures

> **In Plain English:** Because PostgreSQL and Redis are two separate systems, there are brief moments where **PostgreSQL has saved a change, but Redis or connected browsers haven't heard about it yet**. What if the server loses power (`kill -9`) at that exact millisecond?
> We solve this with an **Outbox Mail Tray (`outbox_events` table)**: whenever PostgreSQL saves an important change, it drops a note into `outbox_events` inside the **same transaction**. Even if the API server dies right after, the background **Outbox Worker** picks up the note within 1–2 seconds and finishes updating Redis automatically.

### 1. Partial-Failure Time Windows in This System

1. **Window A (Most Dangerous): Admin updates `users.role` / `is_active` and commits PostgreSQL, then API crashes (`kill -9`) before deleting Redis `auth:user:{id}`** (`backend/app/routers/admin.py:105-115`). During this window, a deactivated user's old JWT could still pass cached Redis auth checks.
2. **Window B: Booking/payment/expiration commits in PostgreSQL, then Worker crashes before publishing `SEAT_STATUS_CHANGED` to Redis Pub/Sub** (`backend/app/worker.py:121-127`). Database seat state is updated, but WebSocket viewers haven't been notified yet.
3. **Window C: API commits `order = PENDING_PAYMENT`, calls `mock-payment`, and crashes before or during webhook delivery**. Seats remain locked until expiration.
4. **Window D: Worker reads log entries from Redis Streams (`XREADGROUP`) and crashes before `XACK`** (`backend/app/worker.py:180-192`).

### 2. Recovery After `kill -9` on the Most Dangerous Window (Window A)

```mermaid
sequenceDiagram
    participant Admin as Admin UI
    participant API as FastAPI Server
    participant PG as PostgreSQL (users + outbox_events)
    participant W as Outbox Worker
    participant R as Redis Cache & Pub/Sub

    Admin->>API: PATCH /api/v1/admin/users/42 (is_active = false)
    API->>PG: BEGIN: auth_version += 1 AND INSERT outbox_events (COMMIT)
    Note over API: CRASH! (kill -9 before Redis delete)
    Note over W: Next poll tick (~1s later)
    W->>PG: SELECT unpublished outbox_events FOR UPDATE SKIP LOCKED
    W->>R: DEL auth:user:42 + PUBLISH ws:auth:revoke
    W->>PG: Mark outbox_event = PUBLISHED (COMMIT)
```

- **Mechanism**: `admin.py:93-102` inserts a `USER_AUTH_UPDATED` row into `outbox_events` **inside the same PostgreSQL transaction** as `UPDATE users SET auth_version = auth_version + 1`.
- **Self-convergence**: Even if the API is `kill -9`'d right after `COMMIT` and before `redis.delete(...)`, the outbox row is durably committed. On its next tick (`WORKER_POLL_INTERVAL_SECONDS = 1.0s`), the Worker runs `process_outbox_once` (`backend/app/worker.py:47`), deletes `auth:user:{id}`, publishes `ws:auth:revoke` to close active WebSockets, and marks the outbox event `PUBLISHED`.
- **Time to converge**: **<= 1–2 seconds** (or bounded by 300s Redis TTL if Worker is also down); **zero manual intervention required**. Verified in `test_req_q2_outbox_compensates_when_sync_redis_delete_fails`.

### 3. Clock Choice for Lock Expiration & Zero-Sleep Testing

- **Clock used**: **PostgreSQL's `NOW()`** (`backend/app/services/booking.py:92-97`, `_db_now`).
- **Why (Plain English)**: If Server A's clock says `10:00:00` and Server B's clock drifted to `10:00:15`, orders could expire 15 seconds too early or too late! Using **one single clock — PostgreSQL's `NOW()`** — for both setting `expires_at = NOW() + 10m` (`booking.py:306`) and checking `WHERE expires_at <= NOW()` (`booking.py:495`) guarantees one consistent timeline across all servers.
- **Zero-sleep testing & clock-skew coverage**: `_db_now(db, offset_seconds)` uses parameterized `func.now() + make_interval(secs => :offset)`. Tests pass `now_offset_seconds = SEAT_LOCK_TTL_SECONDS + 10` (`test_req_q2_3_zero_sleep_timeout_expiration_using_db_clock`) to fast-forward DB time and test 10-minute expiration deterministically in `< 10 ms` without calling `sleep()`.

### 4. Concurrent Workers Sweeping the Same Expired Order

- **Still 100% correct**. The exact line that guarantees two workers never double-release the same expired order is **`backend/app/services/booking.py:503`**:
  ```python
  .with_for_update(skip_locked=True)
  ```
- **Why**: Worker 1 locks expired order `X`; Worker 2's `SKIP LOCKED` tells PostgreSQL *"skip any row another worker is already cleaning up"*, preventing double-decrementing `user_event_quotas.active_count`. Verified by `test_concurrency_q2_4_two_workers_sweeping_same_expired_order_no_double_release` (`c1 + c2 == 1`, `quota.active_count == 0`).

---

## Q3 — Retries, Idempotency & 4-Ticket Limit

### 1. Client Timeout Retry With Same `Idempotency-Key` (`booking.py:176-214`)

> **In Plain English:** Every checkout click sends a unique receipt number (`Idempotency-Key`). If the user's Wi-Fi lags and retries with the same receipt number, the server checks its `idempotency_keys` table before doing anything else.

```mermaid
flowchart LR
    Retry["Client Sends POST /orders with Idempotency-Key K"] --> Lookup{"Does (user_id, K) exist?"}
    Lookup -->|"No"| Claim["Insert status=PROCESSING (commit) & Run Booking"]
    Lookup -->|"Yes: Hash Mismatch"| E422["422 IDEMPOTENCY_KEY_CONFLICT"]
    Lookup -->|"Yes: status == PROCESSING"| E409["409 IDEMPOTENCY_IN_PROGRESS"]
    Lookup -->|"Yes: status == COMPLETED"| Replay["201 Created (Replay Saved Order JSON)"]
```

| Scenario | HTTP Status & Response | Why |
|---|---|---|
| **First request already succeeded** | `201 Created` + exact cached `OrderResponse` JSON | Replaying the stored response lets the timed-out client recover its order cleanly without creating a duplicate order or consuming extra quota. |
| **First request still in progress** | `409 Conflict` (`IDEMPOTENCY_IN_PROGRESS`) | Claiming `status='PROCESSING'` in an initial committed TX makes in-flight work visible immediately; rejecting concurrent duplicate work prevents double-booking while telling the client to retry shortly. |
| **Same key, different payload** | `422 Unprocessable Entity` (`IDEMPOTENCY_KEY_CONFLICT`) | Request SHA-256 hash (`compute_request_hash`) mismatches the stored hash; prevents a client bug from silently returning an old order for different seats. |

*(If the first request rolls back due to a business error like `SEAT_UNAVAILABLE`, `_clear_processing_idempotency_key` deletes the `PROCESSING` row so the client can retry cleanly. Verified by `test_req_q3_1_idempotency_three_scenarios`.)*

### 2. Concurrent Requests by Same User Exceeding 4 Tickets

- **Yes — quota check and write happen inside the exact same atomic DB transaction**:
  - `backend/app/services/booking.py:239-245` locks the `(user_id, event_id)` row in `user_event_quotas` with `.with_for_update()`.
  - `line 247` checks `quota.active_count + qty <= 4`, and `line 336` increments `quota.active_count += qty` before `commit()` at `line 355`.
  - `backend/app/models/order.py:127` adds a DB `CHECK (active_count >= 0 AND active_count <= 4)` constraint as a hard floor/ceiling.
- **If it were NOT atomic (Plain English)**: If Request A (3 tickets) and Request B (3 tickets) both ran `SELECT active_count` without a row lock at the same millisecond, both would read `0`, both would think `0 + 3 <= 4` is fine, and the user would walk away with **6 tickets**! With `FOR UPDATE`, Request B waits in line until Request A commits `active_count = 3`, then immediately fails `3 + 3 > 4` with `409 QUOTA_EXCEEDED`. Verified by `test_concurrency_q3_2_same_user_two_concurrent_3_ticket_requests_capped_at_4`.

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

- **Picked inside PostgreSQL** (`backend/app/services/booking.py:281-293`):
  ```sql
  SELECT ... FROM seats
  WHERE event_id = :e AND zone_id = :z AND status = 'AVAILABLE'
  ORDER BY id ASC LIMIT :qty
  FOR UPDATE SKIP LOCKED
  ```
- **Verified by**: `test_concurrency_q3_3_zone_auto_allocation_skip_locked_no_double_assignment` (10 concurrent buyers requesting 1 seat each in the same zone claim 10 distinct seats with `0` failures).

---

## Q4 — Real-Time Seat Push

> **In Plain English:** How do 2,000 browsers watching the live stadium seat map stay in sync across multiple API servers without missing updates or crashing server memory?
> Every seat change gets a **strictly numbered ticket (`seq = 1, 2, 3...`)** assigned in PostgreSQL. If a browser ever sees `seq` jump from `10` to `13` (or reconnects after a drop), it knows it missed `11` and `12` and asks the server *"Give me everything after seq 10!"*

```mermaid
flowchart LR
    TX["1. Booking / Payment TX"] -->|"Insert OutboxEvent"| PG[("PostgreSQL")]
    PG -->|"2. Poll Outbox & Assign seq = N+1"| W["Worker (worker.py:47-127)"]
    W -->|"3. Persist SeatEvent & PUBLISH"| R[("Redis Pub/Sub ws:event:{id}")]
    R -->|"4. Fan-Out"| A1["api-1 Bounded Queue (max 100)"]
    R -->|"4. Fan-Out"| A2["api-2 Bounded Queue (max 100)"]
    A1 -->|"Fast Client"| B1["Browser Seat Map (rAF 60fps)"]
    A2 -->|"Queue Full -> Close 4000"| B2["Slow Browser -> Reconnect ?since_seq=N"]
```

### 1. Path From DB Commit to Subscribers & Multi-Replica Ordering

1. Booking/webhook/cancel/expire commits `OutboxEvent(event_type="SEAT_STATUS_CHANGED")` **without locking the `events` row** (avoiding a hot-row bottleneck during flash sales).
2. Worker drains `outbox_events` ordered by `id ASC` (`backend/app/worker.py:47-127`), locks the `Event` row in batch, assigns dense gap-free `seq = event.seat_event_seq + 1`, persists `SeatEvent(event_id, seq, ...)`, commits, and publishes to Redis Pub/Sub `ws:event:{event_id}`.
3. Every API replica (`api-1`, `api-2`) receives the Pub/Sub message in `RealtimeHub._listen_loop` (`backend/app/services/realtime.py:121`) and fans it out to local WebSocket subscribers.
- **Ordering guarantee**: Guaranteed by **PostgreSQL** (`events.seat_event_seq` + `UNIQUE (event_id, seq)` on `seat_events`), so event order holds identically regardless of how many API replicas are running.

### 2. Missed Event Detection & Recovery

- `GET /api/v1/events/{id}/seats` returns the snapshot plus `last_seq`.
- Browser connects to `WS /ws/events/{id}?since_seq={last_seq}` (`frontend/js/pages/seat_map.js` + `frontend/js/realtime.js`, authenticating via initial JSON frame so JWTs never leak in URLs).
- Server uses **subscribe-before-catchup** (`backend/app/routers/monitoring.py:165-204`): it registers the client's live memory queue *before* querying `seat_events WHERE seq > since_seq` and deduplicates by `seq`, ensuring zero updates slip through the connection handshake gap.
- Upon reconnect (or after a `4000` slow-consumer eviction), the client calls `GET /api/v1/events/{id}/seat-events?after_seq={last_seq}` to replay exact missed deltas.

### 3. Slow-Client Backpressure Policy

- Each subscriber gets a bounded `asyncio.Queue(maxsize=100)` (`backend/app/services/realtime.py:61`).
- On `asyncio.QueueFull`, `_enqueue_or_trip_breaker` (`realtime.py:88-93`) immediately disconnects that slow client with WebSocket close code **`4000` (`SLOW_CONSUMER_RESYNC_REQUIRED`)**.
- **Trade-off**:
  - **What we give up**: Uninterrupted WebSocket uptime for clients on stalled/2G connections.
  - **What we gain**: Strictly bounded `O(1)` server RAM per connection (vital under the `512 MB` API container limit) and zero head-of-line blocking for healthy buyers.
- **Worst-case staleness**: While the slow client's 100-item buffer fills plus exponential reconnect backoff (`~1.0–1.5s` first retry in `frontend/js/realtime.js`), its screen can lag by up to **~100 seat changes for ~1–3 seconds** before reconnecting and catching up cleanly via `since_seq` / `after_seq`.

### 4. Scenario B Measured Results

See [`LOADTEST.md`](LOADTEST.md#4-scenario-b--2000-concurrent-websocket-subscribers): **`100.00%` (`2,000 / 2,000`)** concurrent WebSocket handshake & subscription success, `ws_connecting` `p50 = 0.92 ms`, `p95 = 6.85 ms`, `p99 = 56.94 ms`, while container memory stayed flat at `137 MiB / 512 MiB` (`api-1`) and `131.1 MiB / 512 MiB` (`api-2`).

---

## Q5 — Authorization & Instant Credential Invalidation

> **In Plain English:** Standard JWTs are like paper concert wristbands — once handed out, they stay valid until their printed expiration time even if the guest logs out or gets kicked out!
> To make logout and account bans **instant** without hitting PostgreSQL on every request, we pair JWTs with **1 sub-millisecond Redis check**:
> - **Logout** blacklists *that single token's ID (`jti`)* in Redis until it naturally expires.
> - **Admin Ban / Role Change** bumps the user's **`auth_version` (`v1 -> v2`)** in PostgreSQL and deletes their Redis cache entry — instantly invalidating *all* devices/tokens of that user at once!

```mermaid
flowchart TD
    Req["Incoming Request with Bearer JWT"] --> Sig["1. Verify JWT Signature & exp Locally"]
    Sig --> Pipe["2. Single Redis Pipeline (dependencies.py:64-67): EXISTS auth:revoked:{jti} + GET auth:user:{id}"]
    Pipe -->|"Redis Down"| E503["Fail-Closed: 503 AUTH_STORE_UNAVAILABLE"]
    Pipe -->|"is_revoked == 1"| E401A["401 TOKEN_REVOKED (Logged Out)"]
    Pipe -->|"Cache Miss"| DB["Query PostgreSQL users & Warm Redis (TTL 300s)"]
    Pipe -->|"Cache Hit"| Check
    DB --> Check{"is_active AND token.auth_version == state.auth_version?"}
    Check -->|"No"| E401B["401 USER_INACTIVE / TOKEN_SUPERSEDED"]
    Check -->|"Yes"| RBAC["3. Enforce require_roles() & Resource Ownership"]
```

### 1. Immediate Revocation, Cost & Cache Consistency

- **Mechanism** (`backend/app/auth/dependencies.py:55-112`):
  - **Logout** (`auth.py:125-148`): Writes `auth:revoked:{jti}` to Redis with `TTL = max(1, exp - now)` (so expired keys auto-clean without leaking RAM) and publishes `ws:auth:revoke` to close open WebSockets (`code=4001`). Redis runs with `--appendonly yes`.
  - **Deactivate / Role Change** (`admin.py:85-118`): Inside one DB TX, increments `users.auth_version += 1` and writes `USER_AUTH_UPDATED` to `outbox_events`, then synchronously deletes `auth:user:{id}` in Redis and publishes `ws:auth:revoke`.
  - **Per-request check**: Single Redis pipeline (`EXISTS auth:revoked:{jti}` + `GET auth:user:{id}`), falling back to PostgreSQL only on cache miss. If Redis is unreachable, auth **fails closed (`503 AUTH_STORE_UNAVAILABLE`)**.
- **Measured per-request cost**: **1 Redis pipeline RTT** (`test_bench_q5_1_redis_auth_lookup_latency_and_hit_rate` measured **`< 10 ms` p99** end-to-end for `/api/v1/auth/me` across 100 requests).
- **Max inconsistency window**: **~0 ms** in the normal path (synchronous Redis delete immediately after DB commit); **<= 1–2 seconds** if the API crashes between DB commit and Redis delete (healed automatically by the Outbox Worker).

### 2. Deactivated User With Running Seat Import Job

- **Choice**: **Cancel (`CANCELLED`)**.
- **Implementation**: `backend/app/services/seat_import.py:136` checks `_is_creator_active` before starting, and `line 225` re-checks `_is_creator_active` right before committing rows from the staging table into `seats`. If the account was deactivated mid-import, the staging table rolls back cleanly and `seats` remains untouched.
- **Why**: A deactivated or compromised account must not continue mutating system inventory via a background job queued moments before suspension.

### 3. Systematic Endpoint Authorization Verification

- **Single source of truth**: Every `/api/v1/*` route must explicitly declare either `@public_endpoint` or `Depends(require_roles(...))` (which attaches `_required_roles` metadata directly onto the FastAPI dependency callable).
- **Automated RBAC matrix test** (`backend/tests/integration/test_rbac_matrix.py`):
  1. Introspects `app.routes` and fails immediately if any `/api/v1/*` endpoint forgot to declare auth metadata.
  2. Automatically tests Anonymous (`401`), disallowed roles (`403`), and allowed roles (`2xx`) across every route.
  3. Verifies resource-level ownership (`User B` editing/deleting `User A`'s event -> `403`).
- **Easiest endpoint to accidentally get wrong**: **`GET /api/v1/events/{event_id}/report.xlsx`** — because `Viewer` *is* permitted to export reports for **all** events, whereas `User` may export reports **only for events they created**! A naive role guard `require_roles(ADMIN, USER, VIEWER)` passes both roles, which would accidentally let `User B` download `User A`'s private revenue report unless the ownership check `if current_user.role == USER and event.owner_id != current_user.id` (`backend/app/routers/reports.py:39`) is explicitly enforced and tested.

---

## Q6 — Monitoring & Telemetry

> **In Plain English:** When two API servers (`api-1` and `api-2`) run side-by-side, you **cannot average their `p99` latencies** (if `api-1` serves 1,000 fast requests and `api-2` serves 1 slow request, averaging their p99s gives a completely wrong number!).
> Instead, each server puts request times into **19 fixed speed buckets** (like `<5ms`, `5–10ms`, ..., `>5000ms`). Every second, we **add the buckets together** across all servers to compute the true system-wide `p50 / p95 / p99`!

```mermaid
flowchart LR
    A1["api-1 Middleware (19 Latency Buckets + Counters)"] -->|"1s Upsert (ts, 'api-1')"| M[("PostgreSQL metrics_1s")]
    A2["api-2 Middleware (19 Latency Buckets + Counters)"] -->|"1s Upsert (ts, 'api-2')"| M
    M -->|"Sum Counts & Add 19 Buckets"| W["Worker Evaluator (metrics.py)"]
    W -->|"Check HTTP + Business Rules"| Alert["Alerts Table + /ws/admin/monitoring"]
```

### 1. Data Sources, Windows & Storage

| Metric | Layer Measured | Time Window | Storage Strategy |
|---|---|---|---|
| **RPS & Error Rate (5xx)** | FastAPI HTTP Middleware (`middleware.py`) | 1-second buckets | Batch-upserted every 1s into `metrics_1s(ts_second, replica_id)` |
| **p50 / p95 / p99 Latency** | FastAPI HTTP Middleware (`perf_counter_ns`) into 19-bucket histogram | 1-second buckets | Stored as 19-integer JSON array `latency_buckets` in `metrics_1s`, summed across replicas |
| **Live WS Connections** | In-process `RealtimeHub.active_connection_count` | Point-in-time gauge sampled every 1s | Stored per replica in `metrics_1s.ws_connections`, summed across replicas |
| **Business Health Counters** | Middleware (`POST /orders`) + Webhook handler (`booking.py:468`) | 1-second buckets | Stored in `metrics_1s` (`booking_*`, `payment_*`) for business-level alerting |

### 2. "All HTTP Charts Green (200 OK), Yet Users Are Suffering"

- **Concrete scenario**: `POST /orders` returns `201`, `POST /orders/{id}/pay` returns `202`, and `mock-payment` calls `POST /payments/webhook` returning `200 OK` — **but every webhook payload says `status="fail"`** (e.g., broken downstream card processor), or the Outbox Worker stalls so every buyer's live seat map freezes while HTTP endpoints stay `200 OK` at `< 15 ms` latency and `0%` 5xx errors!
- **How our system detects it**: The Worker's `detect_anomalies_for_point` (`backend/app/services/metrics.py:249-297`) monitors **domain/business signals** alongside HTTP metrics, firing `CRITICAL` alerts for **`PAYMENT_FAILURE_SPIKE`** (`payment_failure_rate > 50%`) and **`OUTBOX_LAG_HIGH`** (`oldest unpublished outbox row > 5s`), persisting them to `alerts` and pushing live notifications to `/ws/admin/monitoring`. Verified by `test_anomaly_detector_catches_silent_http_200_payment_failures_and_outbox_lag`.

### 3. Multi-Replica Metrics Aggregation & 20-Second Clock Skew

- **Avoiding double-counting & overwrites**: `metrics_1s` uses composite primary key **`(ts_second, replica_id)`** so `api-1` and `api-2` upsert independent rows (`ON CONFLICT DO UPDATE`) without overwriting each other. At query time, request counts, WS gauges, and 19-bucket latency histograms are **summed** across replicas (`sum_histograms` + `quantile_from_buckets`).
- **What happens on the chart if `api-2`'s clock lags by 20 seconds**:
  1. At live second `T`, `api-2` stamps its traffic with `T - 20s`, so the rightmost live point `T` on the Admin chart initially shows **only ~50% of true RPS** (`api-1` alone).
  2. Simultaneously, the historical point **20 seconds earlier (`T - 20s`) retroactively jumps upward** to ~100% RPS as `api-2`'s delayed bucket lands there — creating a visible "step down" over the most recent 20 seconds of the live line chart.

### 4. When Two Data Sources Disagree, Which One Do We Trust?

- **Always trust PostgreSQL transactional tables (`orders`, `seats`, `order_items`) over telemetry (`metrics_1s` / in-memory counters / Redis)**.
- **Why**: Telemetry (`metrics_1s`) is best-effort operational observability — up to 1 second of in-memory counters can be lost if an API container is `kill -9`'d before flushing, and replica clock drift can shift buckets across timestamps. PostgreSQL transactional tables are ACID-durable, constraint-checked, and serve as the platform's **Single Source of Truth** for inventory, money, and audit reconciliation.
