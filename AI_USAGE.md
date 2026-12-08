# AI Usage & Verification Log (`AI_USAGE.md`)

## 1. AI Tools Used & Workflow

- **Tool**: Antigravity AI Coding Assistant (Gemini models) inside the local IDE workspace.
- **How AI Was Used**:
  - **Architecture Planning & Design Critique**: Iteratively planning each phase (Phase 0–6) *before* writing code, explicitly reviewing failure modes against `DESIGN.md` Q1–Q6 (e.g., upgrading Phase 1 from Redis List to Redis Streams, upgrading Phase 4 from hot-row `events.seat_event_seq` locks to Worker-assigned dense sequences and additive 19-bucket latency histograms, and adding `REPEATABLE READ` snapshot isolation to Phase 5 Excel reports).
  - **Implementation**: Generating FastAPI routers, SQLAlchemy async models, Alembic migrations, `asyncpg COPY` seat importer, `XlsxWriter` streaming report exporter, plain HTML/JS frontend, and k6 load test scripts.
  - **Verification**: Writing requirement-driven pytest suites (`make test`, 50 automated tests) and executing real Dockerized benchmarks (100k seat import, 500k Excel export in 512MB container, k6 Scenarios A & B, and Q1.3 destructive oversell proof).

---

## 2. Genuine AI-Generated Bugs Discovered & Fixed

Every bug below was genuinely produced by AI during development, caught via automated testing or load testing, diagnosed, and fixed:

### Bug 1: Unified Error Envelope Bypassed on 404 Routes (`fastapi.HTTPException` vs `starlette.exceptions.HTTPException`)
- **Where**: `backend/app/errors.py` (Phase 0).
- **What AI wrote wrong**: Registered `@app.exception_handler(fastapi.HTTPException)` expecting it to intercept all HTTP errors, including unknown routes (`404`).
- **How it was discovered**: `test_unknown_route_returns_unified_error_envelope` failed with:
  `AssertionError: assert 'error' in {'detail': 'Not Found'}`.
- **Root cause & fix**: Starlette's router raises `starlette.exceptions.HTTPException` (the parent class of `fastapi.HTTPException`) for `404`/`405`, so registering the handler on the FastAPI subclass missed router-level 404s. Fixed by registering `@app.exception_handler(StarletteHTTPException)`.

### Bug 2: Unscoped Expiration Sweeper Interfered Across Tests in Shared DB
- **Where**: `backend/app/services/booking.py` (`expire_pending_orders_once`, Phase 3).
- **What AI wrote wrong**: Wrote `expire_pending_orders_once(session, now_offset_seconds=...)` without an optional `event_id` filter, while test assertions assumed `assert expired_future == 1` and `assert c1 + c2 == 1` against a session-scoped Postgres test DB.
- **How it was discovered**: `make test` failed on `test_req_q2_3_zero_sleep_timeout_expiration_using_db_clock` (`assert 8 == 1`) and `test_concurrency_q2_4_two_workers_sweeping_same_expired_order_no_double_release` (`assert (13 + 0) == 1`) because pending orders left by earlier tests in the same suite were also swept.
- **Root cause & fix**: Added an optional `event_id: int | None = None` filter to `expire_pending_orders_once` (production Worker passes `None` to sweep all events; isolated tests scope to their dedicated `event_id`).

### Bug 3: ASGI WebSocket Harness Sent Wrong Event Type + Overly Broad `except Exception` Masked It
- **Where**: `backend/app/routers/monitoring.py` (`_authenticate_ws`) and `backend/tests/requirements/test_phase4_realtime_monitoring.py` (`ASGIWebSocketSession`, Phase 4).
- **What AI wrote wrong**:
  1. In `ASGIWebSocketSession.send_json`, AI pushed `{"type": "websocket.send", ...}` into the app's `receive` queue instead of the ASGI 3.0 client-to-server `"websocket.receive"` event type.
  2. In `_authenticate_ws`, AI wrapped `websocket.receive_text()` in a bare `except Exception:`, silently swallowing Starlette's `RuntimeError` and returning a misleading `4001 AUTH_REQUIRED` close code!
- **How it was discovered**: `test_req_q4_websocket_catchup_live_push_slow_consumer_and_auth_revoke` failed when testing the JSON-frame auth path (`Expected websocket.send, got {'type': 'websocket.close', 'code': 4001, 'reason': 'AUTH_REQUIRED'}`).
- **Root cause & fix**: Corrected the ASGI client event type to `"websocket.receive"` AND narrowed `_authenticate_ws`'s exception clause to `(asyncio.TimeoutError, json.JSONDecodeError, WebSocketDisconnect, TypeError)` so real runtime/protocol bugs are never silently swallowed.

### Bug 4: k6 Init-Context JSON Cloning Caused OOM (Exit 137) at 3,000 VUs
- **Where**: `loadtest/scenario_a_booking.js` and `loadtest/scenario_b_websocket.js` (Phase 6).
- **What AI wrote wrong**: Loaded the 938 KB `scenario_meta.json` (3,000 JWTs) using `const meta = JSON.parse(open(...))` in k6's init context.
- **How it was discovered**: Running Scenario A with 3,000 VUs inside a 2 GiB Docker VM crashed k6 with exit code `137` (OOM kill) at VU #752 because k6 clones init-context JS objects into every single VU's Goja heap (`3,000 × ~3 MB ≈ 9 GB`).
- **Root cause & fix**: Refactored both k6 scripts to use `SharedArray` from `k6/data` (loading the JSON once in shared Go memory across all VUs) and enabled `discardResponseBodies: true` + `GOGC=20`, allowing all 3,000 VUs (Scenario A) and 2,000 concurrent WebSockets (Scenario B) to initialize and run cleanly.
