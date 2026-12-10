# High-Concurrency Event Ticketing & Real-Time Monitoring Platform

A commercial-grade flash-sale ticketing and real-time observability platform featuring multi-replica FastAPI backends, PostgreSQL ACID inventory/quota locking, 100,000-row bulk seat ingestion, 2,000-subscriber live WebSocket seat maps, per-second additive latency histograms, anomaly alerting, and constant-memory 500,000-order Excel reporting.

---

## System Architecture

```mermaid
flowchart LR
    Client["Browser SPA / k6 Client"] -->|"HTTP & WS :80"| Nginx["Nginx Reverse Proxy\n(worker_connections 8192)"]
    Nginx -->|"/ & /js/*"| Static["Dual-Surface SaaS SPA\n(Storefront + Ops Console)"]
    Nginx -->|"/api/* & /ws/*"| API1["FastAPI api-1\n(512MB cap)"]
    Nginx -->|"/api/* & /ws/*"| API2["FastAPI api-2\n(512MB cap)"]

    API1 & API2 -->|"SQL SSOT"| PG["PostgreSQL 16\n(Orders, Seats, Quotas,\nOutbox, Metrics, Logs)"]
    API1 & API2 -->|"Auth Cache, Streams,\nPub/Sub"| Redis["Redis 7 (AOF)"]

    API1 & API2 -->|"POST /payments\n+ X-Request-Id"| MockPay["Mock Payment Service"]
    MockPay -->|"Retried HMAC Webhook\n+ X-Request-Id"| Nginx
    MockPay -->|"XADD logs:stream"| Redis

    Worker["Async Worker\n(3 Concurrent Loops)"] -->|"2-Phase Outbox, Expire,\n100k COPY Import, Alerts"| PG
    Worker -->|"XREADGROUP logs:stream\n& Publish WS Fan-Out"| Redis
```

---

## Tech Stack

| Component | Technology | Why |
|---|---|---|
| **Backend API** | FastAPI + Uvicorn (async, 2 replicas) | Mandatory framework; native async WebSockets & OpenAPI `/docs` |
| **Database (SSOT)** | PostgreSQL 16 + SQLAlchemy 2.0 (`asyncpg`) + Alembic | `FOR UPDATE SKIP LOCKED`, Partial Unique Index, `COPY` 100k import, `REPEATABLE READ` report snapshots |
| **Cache & Messaging** | Redis 7 (`--appendonly yes`) | Race-free JWT revocation/version cache, Redis Streams (`XREADGROUP`/`XACK`) reliable logs, cross-replica Pub/Sub |
| **Background Worker** | Standalone Python Async Worker (3 isolated loops) | Concurrent `outbox` (`0.2s`), `telemetry/expiry/alerts` (`1.0s`), and `imports` (`1.0s`) loops |
| **Mock Payment** | Standalone FastAPI service (`mock-payment`) | Independent service verifying cross-service `X-Request-Id` tracing & retried HMAC-SHA256 webhook callbacks |
| **Excel Exporter** | `XlsxWriter (constant_memory=True)` | Streams 500,000 orders in `11.94s` using only `71.98 MiB / 512 MiB` RAM |
| **Frontend** | Dual-Surface Vanilla JS Modules + Design Tokens CSS + Chart.js + SheetJS | Customer Storefront & Operations Console with live `O(1)` WebSocket seat map (contiguous `seq` gap catch-up) & `.xlsx` preview |
| **Load Testing** | Dockerized k6 (`grafana/k6:0.54.0`) | Reproducible 3,000-VU booking & 2,000-WS live broadcast benchmarks without local install |

---

## 1. Docker Deployment (One Command)

```bash
# Optional: copy .env.example to .env to customize any threshold, TTL, fee rate, or secret
cp -n .env.example .env

# Build and start all 7 services (postgres, redis, mock-payment, api-1, api-2, worker, nginx)
docker compose up -d --build
```

Services available immediately once healthy:
- **Web UI (Customer Storefront & Operations Console)**: `http://localhost/`
- **Interactive API Docs (Swagger UI)**: `http://localhost/docs`
- **ReDoc**: `http://localhost/redoc`
- **Health Check**: `http://localhost/api/v1/health`

---

## 2. Local Development Run Steps (Without Full Compose)

If you want to run FastAPI & the Worker directly on macOS/Linux against local Dockerized Postgres & Redis:

```bash
# 1. Start only PostgreSQL, Redis, and Mock Payment
docker compose up -d postgres redis mock-payment

# 2. Install backend dependencies in a Python 3.12 virtualenv
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"

# 3. Run Alembic migrations and start the API + Worker
export DATABASE_URL="postgresql+asyncpg://ticketing:ticketing_secret@localhost:5432/ticketing_db"
export REDIS_URL="redis://localhost:6379/0"
export MOCK_PAYMENT_URL="http://localhost:8001"
alembic upgrade head
uvicorn app.main:app --reload --port 8000
# In a second terminal: python -m app.worker
```

---

## 3. Default Test Accounts (Auto-Seeded on Startup)

| Role | Email | Password | Permissions |
|---|---|---|---|
| **Admin** | `admin@example.com` | `Admin1234!` | Manage all events/orders/users, real-time monitoring & alerts, cross-service `request_id` log tracer, all reports |
| **User** | `user@example.com` | `User1234!` | Create/publish events, import seats, book/pay/cancel orders, update/delete & export reports for **own** events only |
| **Viewer** | `viewer@example.com` | `Viewer1234!` | Read-only browsing of published events, live seats, and **all** event sales reports |

---

## 4. Running Automated Tests (One Command)

Backend unit, integration, RBAC matrix, concurrency, and crash-recovery tests (**58 tests**) run in an isolated stack (`docker-compose.test.yml`) against real **PostgreSQL 16** and **Redis 7** containers:

```bash
make test
```

Live frontend & end-to-end stack verification tests (**10 tests**, run while `docker compose up -d` is active):

```bash
python3 -m unittest frontend/tests/test_frontend_redesign.py
```

Phase-specific quick runs:
```bash
make test-phase1   # Auth, instant revocation, RBAC matrix (REST + WS), Redis Streams crash recovery
make test-phase2   # Keyset pagination, optimistic locking, 100k CSV COPY import (<60s)
make test-phase3   # 50-way seat race, 4-ticket quota race, idempotency, DB-clock expiration
make test-phase4   # WebSocket catchup, slow-client 4000 cutoff, additive histograms, alerts
make test-phase5   # Streaming Excel report (timezone, numeric cells, Section 4 RBAC)
```

---

## 5. Running Load Tests, Benchmarks & Sample Data

- Sample seat import files: [`sample_data/seats_sample.csv`](sample_data/seats_sample.csv), [`sample_data/seats_sample.json`](sample_data/seats_sample.json), and 100k generator [`sample_data/generate_100k_seats.py`](sample_data/generate_100k_seats.py).
- Reproducible 500k-order Excel memory benchmark: [`loadtest/bench_500k_report.py`](loadtest/bench_500k_report.py).
- Full k6 Scenario A & B instructions and measured results: see [`LOADTEST.md`](LOADTEST.md).

---

## 6. Architecture & Engineering Docs

- [`DESIGN.md`](DESIGN.md) — Visual, plain-English & line-verified Q1–Q6 architecture guide with failure timelines, trade-offs, and destructive oversell proof.
- [`LOADTEST.md`](LOADTEST.md) — Scenario A (3,000 VUs × 60s), Scenario B (2,000 WebSockets + live broadcast), 500k Excel 512MB benchmark, and post-test SQL consistency audit.
- [`AI_USAGE.md`](AI_USAGE.md) — AI tools used and 6 genuine AI-generated bugs discovered and fixed during development.

---

## 7. Known Limitations & Future Improvements

1. **External CDN Assets**: The static frontend loads Chart.js and SheetJS from public CDNs; offline air-gapped environments would vendor those scripts locally.
2. **Single-Host Docker VM Bottleneck**: Under Scenario A (3,000 simultaneous VUs) on a 2-vCPU / 2-GiB Docker VM, PostgreSQL's default `max_connections=100` and 2-core CPU saturation cause client queuing timeouts—production deployment would add PgBouncer + dedicated DB/API CPU cores.
3. **Long-Term Retention**: `metrics_1s`, `service_logs`, and `seat_events` do not yet have automated table partitioning or archival jobs.
