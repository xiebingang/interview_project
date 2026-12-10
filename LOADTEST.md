# Load Testing & Performance Report

## 1. Test Machine & Environment Specifications

| Resource | Specification |
|---|---|
| **Host Machine** | Apple M5, 10 CPU cores, 16 GiB RAM (macOS) |
| **Docker VM Runtime** | 2 vCPUs, 1.91 GiB RAM (`2,053,578,752` bytes) shared by all 7 services + k6 |
| **API Replicas** | 2 × FastAPI/Uvicorn (`api-1`, `api-2`), each hard-capped at `mem_limit: 512m`, `ulimits.nofile: 16384` |
| **Reverse Proxy** | Nginx Alpine (`worker_connections 8192`, `least_conn`, query-redacted `safe` access log) |
| **Database** | PostgreSQL 16 Alpine (default `max_connections=100`, SQLAlchemy `pool_size=20, max_overflow=30` per replica) |
| **Cache / PubSub** | Redis 7 Alpine (`--appendonly yes`) |
| **Load Generator** | Dockerized `grafana/k6:0.54.0` (`--compatibility-mode=base`, `GOGC=20`, `SharedArray`) |

---

## 2. How to Reproduce

```bash
# 1. Start the full stack
docker compose up -d --build

# 2. Seed a 10,000-seat published event + 3,000 users & tokens
docker compose exec -T worker python - < loadtest/setup_loadtest.py > loadtest/scenario_meta.json

# 3. Run Scenario A (10,000 seats, 3,000 VUs x 60s)
docker compose --profile loadtest run --rm -e GOGC=20 k6 run \
  --compatibility-mode=base \
  --summary-trend-stats="min,avg,med,p(90),p(95),p(99),max" \
  /scripts/scenario_a_booking.js

# 4. Run Post-Test Consistency Verification (all 5 checks must return 0 violations)
docker compose exec -T postgres psql -U ticketing -d ticketing_db < loadtest/verify_consistency.sql

# 5. Run Scenario B (2,000 concurrent WebSocket subscribers + live seat broadcast fan-out)
docker compose --profile loadtest run --rm -e GOGC=20 k6 run \
  --compatibility-mode=base \
  --summary-trend-stats="min,avg,med,p(90),p(95),p(99),max" \
  /scripts/scenario_b_websocket.js

# 6. Run Reproducible 500,000-Order Streaming Excel Export Benchmark (inside 512 MiB api-1 container)
docker compose exec -T api-1 python - < loadtest/bench_500k_report.py
```

---

## 3. Scenario A — Flash-Sale Booking (10,000 Seats, 3,000 VUs × 60s)

- **Script**: [`loadtest/scenario_a_booking.js`](loadtest/scenario_a_booking.js)
- **Workload**: 3,000 VUs ramping over 5s and holding for 55s (60s total), mixing 80% zone auto-allocation (`FOR UPDATE SKIP LOCKED`) and 20% hot specific-seat contention (`FOR UPDATE`), each carrying a unique `Idempotency-Key`.

### Measured Results

| Metric | Measured Value |
|---|---|
| **Total Requests (`http_reqs`)** | `18,478` (`243.17 RPS` avg across 76s incl. graceful drain; `383 RPS` peak in `metrics_1s`) |
| **Orders Created (`201 Created`)** | `4,766` |
| **Expected Business Conflicts (`409 Conflict`)** | `2,945` (`SEAT_UNAVAILABLE` / `QUOTA_EXCEEDED` / `INSUFFICIENT_SEATS`) |
| **Successful Booking Latency (`201` only)** | `p50 = 766.62 ms`, `p95 = 13.13 s`, `p99 = 14.63 s`, `min = 6.75 ms` |
| **Overall Request Latency (incl. queued timeouts)** | `p50 = 10.70 s`, `p95 = 17.84 s`, `p99 = 18.58 s` |
| **Client Timeout / 5xx Rate (`system_5xx_or_timeout_rate`)** | `58.26%` (15s client request timeouts due to 2-vCPU Docker VM saturation & connection backlog queuing; requests that reached FastAPI recorded `0.03%` HTTP 5xx in `metrics_1s`, with all unhandled `500`s captured by `RequestContextMiddleware`) |

### Post-Test Consistency Verification (`loadtest/verify_consistency.sql`)

```text
        check_name        | violations
--------------------------+------------
 1_duplicate_active_seats |          0

       check_name       | violations
------------------------+------------
 2_quota_exceeded_users |          0

          check_name           | violations
-------------------------------+------------
 3_seat_vs_order_item_mismatch |          0

            check_name            | violations
----------------------------------+------------
 4_quota_vs_actual_items_mismatch |          0

          check_name          | violations
------------------------------+------------
 5_pricing_integrity_mismatch |          0
```

**Result**: **0 oversells, 0 over-quota users, 0 seat/order/pricing discrepancies** even under extreme 3,000-VU saturation and client timeouts.

---

## 4. Scenario B — 2,000 Concurrent WebSocket Subscribers

- **Script**: [`loadtest/scenario_b_websocket.js`](loadtest/scenario_b_websocket.js)
- **Workload**: 2,000 VUs ramping over 10s, authenticating via initial JSON frame (`{type: "auth", token}` — zero query-string token leakage), and holding 20s WebSocket sessions on `/ws/events/{event_id}` across `api-1` and `api-2`, while a concurrent `broadcaster` scenario creates live orders to verify end-to-end `Outbox -> Worker -> Redis Pub/Sub -> 2,000 WebSockets` `seat_update` delivery (`ws_seat_updates_received`).

### Before vs. After OS File Descriptor Tuning

1. **Initial Run (default `ulimit -n 1024`)**: `1,935 / 2,000` connections succeeded; the remaining ~65 VUs hit container FD exhaustion (`1024` FDs/replica minus DB/Redis sockets).
2. **Tuned Run (`ulimits.nofile: 16384`, Nginx `worker_connections: 8192`)**:

| Metric | Measured Value |
|---|---|
| **Handshake Success Rate (`HTTP 101`)** | **`100.00%` (`2,000 / 2,000`)** |
| **Connection Error Rate** | **`0.00%`** |
| **Total WS Sessions / Messages** | `4,000` sessions / `4,000` `hello` frames + live `seat_update` broadcast fan-out |
| **WS Connect Latency (`ws_connecting`)** | **`p50 = 0.92 ms`**, **`p95 = 6.85 ms`**, **`p99 = 56.94 ms`**, `max = 93.61 ms` |
| **Container Memory (`api-1` / `api-2` / `nginx`)** | **`137.0 MiB`** (`26.8%`) / **`131.1 MiB`** (`25.6%`) / **`11.36 MiB`** |

---

## 5. Additional Performance Benchmarks (Required SLAs)

| Benchmark | Requirement | Measured Result |
|---|---|---|
| **100,000-Row CSV Seat Import** | `< 60 seconds` | **`~4 seconds`** (10k-chunked PostgreSQL `COPY` + staging set validation + real incremental progress ticks in `make test`) |
| **500,000-Order Excel Export (`.xlsx`)** | Complete within `512 MiB` API RAM | **`11.94 seconds`**, `16.23 MiB` file, **`71.98 MiB / 512 MiB` (`14.06%` RAM)** via [`loadtest/bench_500k_report.py`](loadtest/bench_500k_report.py) |
| **Redis Auth Lookup (`/api/v1/auth/me`, 100 reqs)** | Measured cost (`Q5.1`) | `< 0.5 ms` incremental Redis pipeline RTT (`< 10 ms` p99 full HTTP end-to-end inside Docker test network) |

---

## 6. Bottleneck Analysis

1. **Primary Scenario A Bottleneck — 2-vCPU Docker VM & PostgreSQL Connection Pool**:
   - Running 7 containers + 3,000 k6 VUs on only **2 vCPUs** caused CPU starvation across Uvicorn event loops and PostgreSQL backend processes.
   - Each booking runs 2 short DB commits (claim `idempotency_keys` `PROCESSING` + main atomic booking transaction). With `max_connections=100` in PostgreSQL and 3,000 concurrent requests, ~2,900 requests queue in the Nginx/TCP/SQLAlchemy pool backlog, pushing client-observed tail latency past the 15s k6 timeout before requests even enter FastAPI (explaining why client timeouts hit `58.26%` while ASGI-level HTTP 5xx stayed `0.03%`).
   - **How to scale beyond 1,000+ sustained RPS**:
     - Allocate dedicated CPU cores to PostgreSQL vs. API replicas and run k6 from a separate load-generator host.
     - Put **PgBouncer** (transaction pooling) in front of PostgreSQL and tune `max_connections` / `shared_buffers`.
     - Move `Idempotency-Key` in-flight lock (`SET idem:{user}:{key} NX EX 30`) to Redis to cut DB transactions per booking from 2 down to 1.
2. **Primary Scenario B Bottleneck (Solved During Testing)**:
   - Default Docker container `nofile=1024` and Nginx `worker_connections=1024` capped concurrent WebSockets at ~1,935. Raising both (`16384` / `8192`) achieved `100.00%` (`2,000 / 2,000`) with sub-millisecond median handshake latency and only ~135 MiB RAM per replica.
