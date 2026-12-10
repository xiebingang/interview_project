# AI Usage & Verification Log (`AI_USAGE.md`)

## 1. AI Tools Used & Workflow

- **Tool**: Antigravity AI Coding Assistant (Gemini models) inside the local IDE workspace, supplemented by external static code review critique.
- **How AI Was Used**:
  - **Architecture Planning & Design Critique**: Iteratively planning each phase (Phase 0–6) *before* writing code, explicitly reviewing failure modes against `DESIGN.md` Q1–Q6 (e.g., Redis Streams `XREADGROUP`/`XACK` for cross-service logs, Two-Phase Outbox sequence assignment, additive 19-bucket latency histograms, `REPEATABLE READ` snapshot isolation for 500k Excel exports, and race-free `SET NX` auth cache population).
  - **Implementation**: Generating FastAPI routers, SQLAlchemy async models, Alembic migrations, `asyncpg COPY` 100k seat importer, `XlsxWriter` constant-memory report exporter, Dual-Surface SaaS Vanilla JS frontend, and k6 load test scripts.
  - **Verification**: Writing requirement-driven pytest & unittest suites (`make test` — **58 backend tests**, plus `frontend/tests/test_frontend_redesign.py` — **10 live frontend integration tests**) and executing real Dockerized benchmarks (100k seat import, 500k Excel export in 512MB container, k6 Scenarios A & B, and Q1.3 destructive oversell proof).

---

## 2. Genuine AI-Generated Bugs Discovered & Fixed

Every bug below was genuinely produced by AI during development, caught via automated tests, load testing, or adversarial review, diagnosed, and fixed:

### Bug 1: Unified Error Envelope Bypassed on 404 & Unhandled 500 Routes (`StarletteHTTPException` & `BaseHTTPMiddleware`)
- **Where**: `backend/app/errors.py` and `backend/app/middleware.py`.
- **What AI wrote wrong**:
  1. Initially registered `@app.exception_handler(fastapi.HTTPException)` instead of Starlette's parent `StarletteHTTPException`, missing router-level `404`/`405` responses.
  2. Used Starlette `BaseHTTPMiddleware` without catching unhandled `Exception` around `await call_next(request)` or registering `@app.exception_handler(Exception)` — causing unexpected `500` crashes to bypass `metrics_collector.record_request(...)` and omit `500`s from `metrics_1s.error_count`!
- **How it was discovered**: `test_unknown_route_returns_unified_error_envelope` caught the `404` envelope bypass (`AssertionError: assert 'error' in {'detail': 'Not Found'}`), and static review + `test_3_3_unhandled_500_exception_recorded_in_metrics_and_returns_unified_json` exposed unhandled `500`s escaping `call_next`.
- **Root cause & fix**: Registered handlers on both `StarletteHTTPException` and `Exception` in `errors.py`, and wrapped `await call_next(request)` in `try ... except Exception:` inside `RequestContextMiddleware.dispatch` (`middleware.py:26-47`) so every unhandled `500` returns the unified JSON error envelope with `X-Request-Id` and is recorded in `metrics_1s`.

### Bug 2: Lock-Ordering Inversion (`Quota -> Seat` vs. `Seat -> Quota`) & Premature Outbox `PUBLISHED` Commit
- **Where**: `backend/app/services/booking.py` (`create_order_atomic` vs. `_release_order_resources`) and `backend/app/worker.py` (`process_outbox_once`).
- **What AI wrote wrong**:
  1. `create_order_atomic` locked `UserEventQuota` *first* and `Seat` *second*, whereas `_release_order_resources` (used by order cancellation and expiration) locked `Seat` *first* and `UserEventQuota` *second* — creating an AB/BA deadlock window if a user cancelled an order and immediately re-purchased the same seats concurrently.
  2. `process_outbox_once` marked `OutboxEvent.status = PUBLISHED` and committed PostgreSQL *before* calling `await redis.publish(...)`. If Redis blipped or the Worker crashed right after commit, that real-time WebSocket push was permanently lost.
- **How it was discovered**: Adversarial concurrency review of lock hierarchies and crash windows, verified by `test_3_4_concurrent_cancel_and_repurchase_same_seats_zero_deadlock` and `test_3_1b_outbox_retries_redis_publish_without_duplicate_seq`.
- **Root cause & fix**: Unified global lock order across all booking/cancel/expire paths to `Order -> UserEventQuota -> Seat (id ASC)`, and split `process_outbox_once` into a **2-phase drain** (Phase 1 commits `SeatEvent(seq)` + `assigned_seq` while keeping `OutboxEvent = PENDING`; Phase 2 marks `PUBLISHED` *only after* `redis.publish` succeeds).

### Bug 3: Auth Cache-Aside Race Condition Allowing Stale Redis Re-Population After Admin Deactivation
- **Where**: `backend/app/auth/dependencies.py` (`get_current_user`) and `backend/app/routers/admin.py` (`update_user`).
- **What AI wrote wrong**: On a Redis cache miss, Request A read `User(is_active=True, auth_version=1)` from PostgreSQL and unconditionally called `await redis.set("auth:user:42", ..., ex=300)`. If an Admin deactivated User 42 (`auth_version=2`) and called `redis.delete("auth:user:42")` *between* Request A's DB read and Redis write, Request A overwrote Redis with stale `is_active=True, auth_version=1` for 300 seconds!
- **How it was discovered**: Interleaving analysis on Q5.1's "~0 ms inconsistency" claim, verified deterministically via `asyncio.Event` barriers in `test_3_5_auth_cache_aside_race_cannot_poison_redis_after_deactivation`.
- **Root cause & fix**: Changed `admin.py:114-120` to `DEL` + immediately `SET` the updated `auth_version` state in Redis, and changed `dependencies.py:108-112` on cache miss to use `redis.set(..., nx=True)` followed by `redis.get(...)` so a concurrent slow reader can never overwrite a newer Admin update.

### Bug 4: Frontend-to-Pydantic Schema Field Mismatches & WebSocket `seq` Gap Blindness
- **Where**: `frontend/js/pages/seat_map.js`, `frontend/js/pages/orders.js`, and `frontend/js/pages/event_detail.js`.
- **What AI wrote wrong**:
  1. Early UI code read `zone.zone_code` and `order.seats`, whereas FastAPI's `ZoneResponse` serializes `code` and `OrderResponse` serializes `items` — rendering `"undefined"` badges until caught.
  2. In `seat_map.js`, AI wrote `if (evt.seq > lastSeq) lastSeq = evt.seq;` without checking `evt.seq > lastSeq + 1`, and overwrote `lastSeq = msg.current_seq` on `hello` even when `current_seq - lastSeq > 500` (the server's WS catch-up cap), silently dropping missed gaps.
- **How it was discovered**: End-to-end live API assertions in `frontend/tests/test_frontend_redesign.py` against the running Docker stack plus code review of Q4.2.
- **Root cause & fix**: Aligned all frontend components with `ZoneResponse.code` and `OrderResponse.items`, added contiguous gap detection (`if (lastSeq > 0 && evt.seq > lastSeq + 1) catchUpSeatEvents(lastSeq)`), and added full `loadSeats(false)` snapshot reload when `msg.current_seq - lastSeq > 500`.

### Bug 5: ASGI WebSocket Harness Sent Wrong Event Type + Overly Broad `except Exception` Masked It
- **Where**: `backend/app/routers/monitoring.py` (`_authenticate_ws`) and `backend/tests/requirements/test_phase4_realtime_monitoring.py` (`ASGIWebSocketSession`).
- **What AI wrote wrong**:
  1. `ASGIWebSocketSession.send_json` pushed `{"type": "websocket.send", ...}` into the app's `receive` queue instead of ASGI 3.0's `"websocket.receive"`.
  2. `_authenticate_ws` wrapped `websocket.receive_text()` in a bare `except Exception:`, silently swallowing Starlette's `RuntimeError` and returning a misleading `4001 AUTH_REQUIRED` close code.
- **How it was discovered**: `test_req_q4_websocket_catchup_live_push_slow_consumer_and_auth_revoke` failed (`Expected websocket.send, got {'type': 'websocket.close', 'code': 4001}`).
- **Root cause & fix**: Fixed the ASGI event type to `"websocket.receive"` and narrowed `_authenticate_ws`'s `except` clause to `(asyncio.TimeoutError, json.JSONDecodeError, WebSocketDisconnect, TypeError)`.

### Bug 6: k6 Init-Context JSON Cloning Caused OOM (Exit 137) at 3,000 VUs
- **Where**: `loadtest/scenario_a_booking.js` and `loadtest/scenario_b_websocket.js`.
- **What AI wrote wrong**: Loaded the 938 KB `scenario_meta.json` (3,000 JWTs) via `JSON.parse(open(...))` in k6's global init context.
- **How it was discovered**: Running Scenario A with 3,000 VUs inside a 2 GiB Docker VM crashed k6 with exit code `137` (OOM kill) at VU #752 because k6 clones init-context JS objects into every VU's Goja heap (`3,000 × ~3 MB ≈ 9 GB`).
- **Root cause & fix**: Refactored both scripts to use `SharedArray` from `k6/data` plus `discardResponseBodies: true` and `GOGC=20`, allowing all 3,000 VUs (Scenario A) and 2,000 WebSockets (Scenario B) to run cleanly.
