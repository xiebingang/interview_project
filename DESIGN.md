# System Design & Engineering Q&A (`DESIGN.md`)

---

## Q1 — Preventing Seat Overselling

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

### 1. Partial-Failure Time Windows in This System

1. **Window A (Most Dangerous): Admin updates `users.role` / `is_active` and commits PostgreSQL, then API crashes (`kill -9`) before deleting Redis `auth:user:{id}`** (`backend/app/routers/admin.py:105-115`). During this window, a deactivated user's old JWT could still pass cached Redis auth checks.
2. **Window B: Booking/payment/expiration commits in PostgreSQL, then Worker crashes before publishing `SEAT_STATUS_CHANGED` to Redis Pub/Sub** (`backend/app/worker.py:121-127`). Database seat state is updated, but WebSocket viewers haven't been notified yet.
3. **Window C: API commits `order = PENDING_PAYMENT`, calls `mock-payment`, and crashes before or during webhook delivery**. Seats remain locked until expiration.
4. **Window D: Worker reads log entries from Redis Streams (`XREADGROUP`) and crashes before `XACK`** (`backend/app/worker.py:180-192`).

### 2. Recovery After `kill -9` on the Most Dangerous Window (Window A)

- **Mechanism**: `admin.py:93-102` inserts a `USER_AUTH_UPDATED` row into `outbox_events` **inside the same PostgreSQL transaction** as `UPDATE users SET auth_version = auth_version + 1`.
- **Self-convergence**: Even if the API is `kill -9`'d right after `COMMIT` and before `redis.delete(...)`, the outbox row is durably committed. On its next tick (`WORKER_POLL_INTERVAL_SECONDS = 1.0s`), the Worker runs `process_outbox_once` (`backend/app/worker.py:45`), deletes `auth:user:{id}`, publishes `ws:auth:revoke` to close active WebSockets, and marks the outbox event `PUBLISHED`.
- **Time to converge**: **≤ 1–2 seconds** (or bounded by 300s Redis TTL if Worker is also down); **zero manual intervention required**. Verified in `test_req_q2_outbox_compensates_when_sync_redis_delete_fails`.

### 3. Clock Choice for Lock Expiration & Zero-Sleep Testing

- **Clock used**: **PostgreSQL's `NOW()`** (`backend/app/services/booking.py:92-97`, `_db_now`).
- **Why**: Multiple API replicas and Workers can experience OS clock drift relative to each other. Using the single PostgreSQL clock guarantees both `expires_at = NOW() + TTL` (`booking.py:305`) and `WHERE expires_at <= NOW()` (`booking.py:495`) share one authoritative timeline.
- **Zero-sleep testing & clock-skew coverage**: `_db_now(db, offset_seconds)` uses parameterized `func.now() + make_interval(secs => :offset)`. Tests pass `now_offset_seconds = SEAT_LOCK_TTL_SECONDS + 10` (`test_req_q2_3_zero_sleep_timeout_expiration_using_db_clock`) to cover full 10-minute expiration deterministically in < 10ms without calling `sleep()`.

### 4. Concurrent Workers Sweeping the Same Expired Order

- **Still 100% correct**. The exact line that guarantees it is **`backend/app/services/booking.py:503`**:
  ```python
  .with_for_update(skip_locked=True)
  ```
- Worker 1 locks expired order `X`; Worker 2's `SKIP LOCKED` skips `X` completely instead of waiting and double-decrementing `user_event_quotas.active_count`. Verified by `test_concurrency_q2_4_two_workers_sweeping_same_expired_order_no_double_release` (`c1 + c2 == 1`, `quota.active_count == 0`).

---

## Q3 — Retries, Idempotency & 4-Ticket Limit

### 1. Client Timeout Retry With Same `Idempotency-Key` (`booking.py:176-214`)

| Scenario | HTTP Status & Response | Why |
|---|---|---|
| **First request already succeeded** | `201 Created` + exact cached `OrderResponse` JSON | Replaying the stored response makes retries transparent without creating a second order or consuming quota. |
| **First request still in progress** | `409 Conflict` (`IDEMPOTENCY_IN_PROGRESS`) | Claiming `status='PROCESSING'` in an initial committed TX makes in-flight state visible immediately; rejecting concurrent duplicate work prevents double-booking while telling the client to back off and retry. |
| **Same key, different payload** | `422 Unprocessable Entity` (`IDEMPOTENCY_KEY_CONFLICT`) | Request SHA-256 hash (`compute_request_hash`) mismatches the stored hash; prevents accidental misuse of an old key for a different order. |

*(If the first request rolls back due to a business error like `SEAT_UNAVAILABLE`, `_clear_processing_idempotency_key` deletes the `PROCESSING` row so the client can retry cleanly.)*

### 2. Concurrent Requests by Same User Exceeding 4 Tickets

- **Yes — quota check and write are in the same atomic DB transaction**:
  - `backend/app/services/booking.py:239-245` locks the `(user_id, event_id)` row in `user_event_quotas` with `.with_for_update()`.
  - `line 247` checks `quota.active_count + qty <= 4`, and `line 337` increments `quota.active_count += qty` before `commit()` at `line 355`.
  - `backend/app/models/order.py:127` adds a DB `CHECK (active_count >= 0 AND active_count <= 4)` backstop.
- **If it were NOT atomic**: Two concurrent 3-ticket requests with different keys would both read `active_count == 0`, both pass `0 + 3 <= 4`, and commit `6` tickets for one user. Verified by `test_concurrency_q3_2_same_user_two_concurrent_3_ticket_requests_capped_at_4`.

### 3. Seat Auto-Allocation: Inside DB vs. App Memory

- **Picked inside PostgreSQL** (`backend/app/services/booking.py:282-292`):
  ```sql
  SELECT ... FROM seats
  WHERE event_id = :e AND zone_id = :z AND status = 'AVAILABLE'
  ORDER BY id ASC LIMIT :qty
  FOR UPDATE SKIP LOCKED
  ```
- **Why not pick in app memory**: Under a flash sale where 100 buyers request "any 1 seat in VIP", reading available seats into Python memory causes all 100 requests to pick Seat #1; 1 succeeds and 99 collide/fail even though 9,999 seats remain available. `SKIP LOCKED` lets concurrent buyers seamlessly claim Seats #1, #2, #3... in parallel. Verified by `test_concurrency_q3_3_zone_auto_allocation_skip_locked_no_double_assignment` (10 concurrent buyers claim 10 distinct seats with 0 failures).

---

## Q4 — Real-Time Seat Push

### 1. Path From DB Commit to Subscribers & Multi-Replica Ordering

1. Booking/webhook/cancel/expire commits `OutboxEvent(event_type="SEAT_STATUS_CHANGED")` **without locking the `events` row** (avoiding a hot-row serialization bottleneck under 3,000 VUs).
2. Worker drains `outbox_events` ordered by `id ASC` (`backend/app/worker.py:45-127`), locks the `Event` row in batch, assigns dense gap-free `seq = event.seat_event_seq + 1`, persists `SeatEvent(event_id, seq, ...)`, commits, and publishes to Redis Pub/Sub `ws:event:{event_id}`.
3. Every API replica (`api-1`, `api-2`) receives the Pub/Sub message in `RealtimeHub._listen_loop` (`backend/app/services/realtime.py:121`) and fans it out to local subscribers.
- **Ordering guarantee**: Guaranteed by **PostgreSQL** (`events.seat_event_seq` + `UNIQUE (event_id, seq)` on `seat_events`), so it holds identically across any number of API replicas.

### 2. Missed Event Detection & Recovery

- `GET /api/v1/events/{id}/seats` returns `last_seq`.
- Client connects to `WS /ws/events/{id}?since_seq={last_seq}`. Server uses **subscribe-before-catchup** (`backend/app/routers/monitoring.py:165-204`): registers the client's local queue *before* querying missed `seat_events WHERE seq > since_seq`, deduplicating by `seq` so zero events fall through the handshake gap.
- During live streaming, if a client sees `msg.seq > last_seq + 1`, it calls `GET /api/v1/events/{id}/seat-events?after_seq={last_seq}` (`frontend/event.html`) to replay exact missed deltas.

### 3. Slow-Client Backpressure Policy

- Each subscriber has a bounded `asyncio.Queue(maxsize=100)` (`backend/app/services/realtime.py:61`).
- On `asyncio.QueueFull`, `_enqueue_or_trip_breaker` (`realtime.py:88-93`) immediately disconnects the slow client with WebSocket close code **`4000` (`SLOW_CONSUMER_RESYNC_REQUIRED`)**.
- **Trade-off**: We sacrifice uninterrupted connection longevity for slow clients in exchange for bounded O(1) server memory (critical under the 512MB API cap) and zero head-of-line blocking for fast clients.
- **Worst-case staleness**: While the slow client's queue backs up (up to 100 events) plus reconnect/resync backoff (~1.2s in `event.html`), the client's view can be stale by up to ~100 seat updates for ~1–3 seconds before reconnecting and converging cleanly via `?after_seq=`.

### 4. Scenario B Measured Results

See [`LOADTEST.md`](LOADTEST.md#4-scenario-b--2000-concurrent-websocket-subscribers): **`100.00%` (`2,000 / 2,000`)** handshake success after raising `nofile=16384`, `ws_connecting` `p50 = 0.92ms`, `p95 = 6.85ms`, `p99 = 56.94ms`, `api-1` `137 MiB / 512 MiB`, `api-2` `131.1 MiB / 512 MiB`.

---

## Q5 — Authorization & Instant Credential Invalidation

### 1. Immediate Revocation, Cost & Cache Consistency

- **Mechanism** (`backend/app/auth/dependencies.py:55-118`):
  - **Logout**: Writes `auth:revoked:{jti}` to Redis (TTL = remaining token lifetime) and publishes `ws:auth:revoke` to close open WebSockets (`code=4001`). Redis runs with `--appendonly yes`.
  - **Deactivate / Role Change**: Inside one DB TX, increments `users.auth_version += 1` and writes `USER_AUTH_UPDATED` to `outbox_events`, then synchronously deletes `auth:user:{id}` in Redis and publishes `ws:auth:revoke`.
  - **Per-request check**: Single Redis pipeline (`EXISTS auth:revoked:{jti}` + `GET auth:user:{id}`), falling back to PostgreSQL on cache miss. If Redis is unreachable, auth **fails closed (`503 AUTH_STORE_UNAVAILABLE`)**.
- **Measured per-request cost**: 1 Redis pipeline RTT (`test_bench_q5_1_redis_auth_lookup_latency_and_hit_rate` measured `< 10ms` p99 end-to-end for `/api/v1/auth/me` over 100 requests).
- **Max inconsistency window**: **~0 ms** in the normal path (synchronous Redis delete after DB commit); **≤ 1–2 seconds** if the API crashes between DB commit and Redis delete (healed by Outbox Worker).

### 2. Deactivated User With Running Seat Import Job

- **Choice**: **Cancel (`CANCELLED`)**.
- **Implementation**: `backend/app/services/seat_import.py:136` checks `_is_creator_active` before starting, and `line 225` re-checks `_is_creator_active` right before committing rows to `seats`. If deactivated mid-flight, the temp table rolls back and `seats` remains untouched.
- **Why**: A suspended/compromised account must not be allowed to mutate event inventory via a background job queued moments before deactivation.

### 3. Systematic Endpoint Authorization Verification

- **Single source of truth**: Every `/api/v1/*` route must declare either `@public_endpoint` or `Depends(require_roles(...))` (which attaches `_required_roles` directly to the FastAPI dependency callable).
- **Automated coverage**: `backend/tests/integration/test_rbac_matrix.py` introspects `app.routes`:
  1. Fails immediately if any `/api/v1/*` route lacks explicit auth metadata.
  2. Automatically sends requests as Anonymous (`401`), disallowed roles (`403`), and allowed roles (asserting exact expected `2xx`, never allowing a `500` to pass).
  3. Tests resource ownership (`User B` modifying `User A`'s event → `403`).
- **Easiest endpoint to accidentally miss**: **`GET /api/v1/events/{event_id}/report.xlsx`** — because `Viewer` *is* allowed to view all reports while `User` is only allowed to view *own* event reports (Section 4). A naive `require_roles(ADMIN, USER, VIEWER)` passes the RBAC check while accidentally letting `User B` export `User A`'s private sales figures unless the explicit `if current_user.role == USER and event.owner_id != current_user.id` check (`backend/app/routers/reports.py:39`) is enforced and tested!

---

## Q6 — Monitoring & Telemetry

### 1. Data Sources, Windows & Storage

| Metric | Layer Measured | Window | Storage |
|---|---|---|---|
| **RPS & Error Rate (5xx)** | FastAPI HTTP Middleware (`middleware.py`) | 1-second buckets | Batch-upserted every 1s to `metrics_1s(ts_second, replica_id)` |
| **p50 / p95 / p99 Latency** | FastAPI HTTP Middleware (`perf_counter_ns`) into 19-bucket additive histogram | 1-second buckets | Stored as 19-element JSON array `latency_buckets` in `metrics_1s`, merged additively across replicas |
| **Live WS Connections** | In-process `RealtimeHub.active_connection_count` | Point-in-time gauge sampled every 1s | Stored per replica in `metrics_1s.ws_connections`, summed across replicas |
| **Business Counters** | Middleware (`POST /orders`) + Webhook handler (`booking.py:468`) | 1-second buckets | Stored in `metrics_1s` (`booking_*`, `payment_*`) |

### 2. "All HTTP Charts Green (200), Yet Users Are Suffering"

- **Concrete scenario**: `POST /orders` returns `201`, `POST /orders/{id}/pay` returns `202`, and `mock-payment` calls `POST /payments/webhook` returning `200 OK` — **but with `status="fail"`** (or the Outbox Worker stalls so live seat maps freeze while HTTP endpoints return `200`). HTTP 5xx is `0%` and latency is `< 15ms`, yet zero users can complete ticket purchases.
- **How our system detects it**: Worker's `detect_anomalies_for_point` (`backend/app/services/metrics.py:249-297`) evaluates **`PAYMENT_FAILURE_SPIKE`** (`payment_failure_rate > 50%`) and **`OUTBOX_LAG_HIGH`** (`oldest PENDING outbox > 5s`), firing a `CRITICAL` alert to `/ws/admin/monitoring` and persisting it in `alerts`. Verified in `test_anomaly_detector_catches_silent_http_200_payment_failures_and_outbox_lag`.

### 3. Multi-Replica Metrics Aggregation & 20-Second Clock Skew

- **Avoiding double-counting & overwrites**: `metrics_1s` uses composite primary key **`(ts_second, replica_id)`** (`api-1` and `api-2` write independent rows via `ON CONFLICT DO UPDATE`). At read time, counts and 19-bucket latency histograms are **summed** across replicas (`sum_histograms` + `quantile_from_buckets`), avoiding the mathematical fallacy of averaging or taking `MAX` of per-replica percentiles.
- **If one replica's clock lags by 20 seconds**: Its flushed rows land at `T - 20s`. On the live dashboard, the current second `T` initially shows an artificial ~50% dip in RPS (only `api-1`'s traffic), and 20 seconds later the historical point at `T - 20s` retroactively jumps upward when `api-2`'s late bucket arrives.

### 4. When Two Data Sources Disagree, Which One Do We Trust?

- **Always trust PostgreSQL business/transactional tables (`orders`, `seats`, `order_items`) over telemetry (`metrics_1s` / in-memory counters / Redis)**.
- **Why**: `metrics_1s` is best-effort operational observability (flushed asynchronously every 1s; an API `kill -9` can lose up to 1 second of in-memory counters, and clock skew can shift buckets). PostgreSQL transactional tables are ACID-durable and serve as the system's Single Source of Truth (SSOT) for financial, inventory, and audit correctness.
