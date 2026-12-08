# High-Concurrency Event Ticketing & Real-Time Monitoring Platform

A high-concurrency flash-sale ticketing platform with real-time WebSocket seat maps, multi-replica per-second telemetry, anomaly alerting, 100k-row bulk seat ingestion, and constant-memory 500k-order Excel reporting.

---

## System Architecture

```mermaid
flowchart LR
    Client["Browser / k6 Client"] -->|HTTP & WS :80| Nginx["Nginx Reverse Proxy\n(worker_connections 8192)"]
    Nginx -->|/ & /*.html| Static["Static Frontend\n(HTML/JS + Chart.js)"]
    Nginx -->|/api/* & /ws/*| API1["FastAPI api-1\n(512MB cap)"]
    Nginx -->|/api/* & /ws/*| API2["FastAPI api-2\n(512MB cap)"]

    API1 & API2 -->|SQL SSOT| PG["PostgreSQL 16\n(Orders, Seats, Quotas,\nOutbox, Metrics, Logs)"]
    API1 & API2 -->|Auth Cache, Streams,\nPub/Sub| Redis["Redis 7 (AOF)"]

    API1 & API2 -->|POST /payments\n+ X-Request-Id| MockPay["Mock Payment Service"]
    MockPay -->|HMAC Webhook\n+ X-Request-Id| Nginx
    MockPay -->|XADD logs:stream| Redis

    Worker["Async Worker"] -->|Poll Outbox, Expire,\n100k COPY Import, Alerts| PG
    Worker -->|XREADGROUP logs:stream\n& Publish WS Fan-Out| Redis
```

---

## Tech Stack

| Component | Technology | Why |
|---|---|---|
| **Backend API** | FastAPI + Uvicorn (async, 2 replicas) | Mandatory framework; native async WebSockets & OpenAPI `/docs` |
| **Database (SSOT)** | PostgreSQL 16 + SQLAlchemy 2.0 (`asyncpg`) + Alembic | `FOR UPDATE SKIP LOCKED`, Partial Unique Index, `COPY` 100k import, `REPEATABLE READ` report snapshots |
| **Cache & Messaging** | Redis 7 (`--appendonly yes`) | Instant JWT revocation/cache, Redis Streams (`XREADGROUP`/`XACK`) reliable logs, cross-replica Pub/Sub |
| **Background Worker** | Standalone Python Async Worker | Outbox publisher (gap-free `seq`), DB-clock seat expiration sweeper, 100k seat importer, single-evaluator alerts |
| **Mock Payment** | Standalone FastAPI service (`mock-payment`) | Independent service verifying cross-service `X-Request-Id` tracing & HMAC-SHA256 async webhook callbacks |
| **Excel Exporter** | `XlsxWriter (constant_memory=True)` | Streams 500,000 orders in `11.94s` using only `71.98 MiB / 512 MiB` RAM |
| **Frontend** | Plain HTML + Vanilla JS + Tailwind CDN + Chart.js CDN | Zero build-pipeline fragility; live `O(1)` Map WebSocket seat map & 1s Chart.js monitoring dashboard |
| **Load Testing** | Dockerized k6 (`grafana/k6`) | Reproducible 3,000-VU booking & 2,000-WS concurrency benchmarks without local install |

---

## Quick Start (One-Command Docker Compose)

```bash
docker compose up -d --build
```

Services available immediately once healthy:
- **Web UI (Ticketing & Admin Monitor)**: `http://localhost/`
- **Interactive API Docs (Swagger UI)**: `http://localhost/docs`
- **ReDoc**: `http://localhost/redoc`
- **Health Check**: `http://localhost/api/v1/health`

Optional: copy `.env.example` to `.env` to customize secrets or thresholds (safe defaults are built into `docker-compose.yml` so startup works out of the box).

---

## Default Test Accounts (Auto-Seeded on Startup)

| Role | Email | Password | Permissions |
|---|---|---|---|
| **Admin** | `admin@example.com` | `Admin1234!` | Manage all events/orders/users, real-time monitoring & alerts, cross-service log tracer, all reports |
| **User** | `user@example.com` | `User1234!` | Create/publish events, import seats, book/pay/cancel orders, update/delete & export reports for **own** events only |
| **Viewer** | `viewer@example.com` | `Viewer1234!` | Read-only browsing of events, live seats, and **all** event sales reports |

---

## Running Automated Tests (One Command)

Tests run in a completely isolated stack (`docker-compose.test.yml`) against real **PostgreSQL 16** and **Redis 7** containers:

```bash
make test
```

Phase-specific quick runs:
```bash
make test-phase1   # Auth, instant revocation, RBAC matrix, Redis Streams crash recovery
make test-phase2   # Keyset pagination, optimistic locking, 100k CSV COPY import (<60s)
make test-phase3   # 50-way seat race, 4-ticket quota race, idempotency, DB-clock expiration
make test-phase4   # WebSocket catchup, slow-client 4000 cutoff, additive histograms, alerts
make test-phase5   # Streaming Excel report (timezone, numeric cells, Section 4 RBAC)
```

---

## Running Load Tests & Sample Data

- Sample seat import files: [`sample_data/seats_sample.csv`](sample_data/seats_sample.csv), [`sample_data/seats_sample.json`](sample_data/seats_sample.json), and 100k generator [`sample_data/generate_100k_seats.py`](sample_data/generate_100k_seats.py).
- Full load test instructions and measured results: see [`LOADTEST.md`](LOADTEST.md).

---

## Architecture & Engineering Docs

- [`DESIGN.md`](DESIGN.md) — Detailed Q1–Q6 architecture answers with verified file paths, line numbers, trade-offs, and destructive oversell proof.
- [`LOADTEST.md`](LOADTEST.md) — Scenario A (3,000 VUs × 60s), Scenario B (2,000 WebSockets), 500k Excel 512MB benchmark, and post-test SQL consistency audit.
- [`AI_USAGE.md`](AI_USAGE.md) — AI tools used and 4 genuine AI-generated bugs discovered and fixed during development.

---

## Known Limitations & Future Improvements

1. **Minimal Frontend Scope**: `PUT /events/{id}` (optimistic locking) and `DELETE /events/{id}` are implemented and fully tested at the API layer, but edit/delete buttons are omitted from the minimal `index.html` event cards.
2. **External CDN Assets**: The static frontend loads Tailwind CSS and Chart.js from public CDNs; offline air-gapped environments would need locally vendored assets.
3. **Single-Host Docker VM Bottleneck**: Under Scenario A (3,000 simultaneous VUs) on a 2-CPU / 2-GiB Docker VM, PostgreSQL's default `max_connections=100` and 2-core CPU saturation cause client queuing timeouts—production deployment would add PgBouncer + more DB/API cores.
4. **Long-Term Retention**: `metrics_1s`, `service_logs`, and `seat_events` do not yet have automated table partitioning or TTL archival jobs.
