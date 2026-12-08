"""Additive 19-bucket latency histogram collector, 1s batch DB flusher, and alert evaluator."""

from bisect import bisect_left
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import json
import logging
import time

import redis.asyncio as aioredis
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.monitoring import Alert, Metric1s
from app.models.outbox import OutboxEvent, OutboxStatus

logger = logging.getLogger("app.services.metrics")

WS_ADMIN_CHANNEL = "ws:admin:monitoring"

# 18 upper bounds (ms) + 1 overflow bucket (+Inf) = 19 additive buckets
HISTOGRAM_BOUNDS_MS: tuple[float, ...] = (
    1.0,
    2.0,
    5.0,
    10.0,
    20.0,
    35.0,
    50.0,
    75.0,
    100.0,
    150.0,
    250.0,
    400.0,
    600.0,
    1000.0,
    2500.0,
    5000.0,
    10000.0,
    30000.0,
)
NUM_BUCKETS = len(HISTOGRAM_BOUNDS_MS) + 1


def empty_histogram() -> list[int]:
    """Return a zeroed 19-bucket latency histogram."""
    return [0] * NUM_BUCKETS


def bucket_index_for_ms(duration_ms: float) -> int:
    """Map a request latency in milliseconds to its histogram bucket index in O(log B)."""
    idx = bisect_left(HISTOGRAM_BOUNDS_MS, max(0.0, duration_ms))
    return min(idx, NUM_BUCKETS - 1)


def sum_histograms(histograms: list[list[int]]) -> list[int]:
    """Element-wise sum of latency histograms across multiple API replicas."""
    total = empty_histogram()
    for h in histograms:
        for i in range(min(NUM_BUCKETS, len(h))):
            total[i] += int(h[i])
    return total


def quantile_from_buckets(buckets: list[int], quantile: float) -> float:
    """Estimate latency quantile (e.g. 0.50, 0.95, 0.99) via Prometheus-style linear interpolation."""
    total = sum(buckets)
    if total <= 0:
        return 0.0

    target = quantile * total
    cumulative = 0
    for idx, count in enumerate(buckets):
        prev_cum = cumulative
        cumulative += count
        if cumulative >= target and count > 0:
            if idx >= len(HISTOGRAM_BOUNDS_MS):
                return float(HISTOGRAM_BOUNDS_MS[-1])
            lower = 0.0 if idx == 0 else HISTOGRAM_BOUNDS_MS[idx - 1]
            upper = HISTOGRAM_BOUNDS_MS[idx]
            fraction = (target - prev_cum) / count
            return round(lower + (upper - lower) * max(0.0, min(1.0, fraction)), 2)

    return float(HISTOGRAM_BOUNDS_MS[-1])


@dataclass
class SecondBucket:
    """In-memory per-second telemetry accumulator for a single API replica."""

    request_count: int = 0
    error_5xx_count: int = 0
    booking_attempt_count: int = 0
    booking_failure_count: int = 0
    payment_success_count: int = 0
    payment_failure_count: int = 0
    latency_buckets: list[int] = field(default_factory=empty_histogram)


class MetricsCollector:
    """Lock-free single-event-loop per-second telemetry collector."""

    def __init__(self) -> None:
        self._buckets: dict[int, SecondBucket] = {}

    def record_request(
        self,
        *,
        duration_ms: float,
        status_code: int,
        method: str,
        path: str,
        ts_sec: int | None = None,
    ) -> None:
        """Record an HTTP request's latency, status, and booking business outcome."""
        sec = ts_sec if ts_sec is not None else int(time.time())
        bucket = self._buckets.get(sec)
        if bucket is None:
            bucket = SecondBucket()
            self._buckets[sec] = bucket

        bucket.request_count += 1
        if status_code >= 500:
            bucket.error_5xx_count += 1
        bucket.latency_buckets[bucket_index_for_ms(duration_ms)] += 1

        if method == "POST" and path == "/api/v1/orders":
            bucket.booking_attempt_count += 1
            if status_code >= 400:
                bucket.booking_failure_count += 1

    def record_payment_outcome(self, *, success: bool, ts_sec: int | None = None) -> None:
        """Record downstream payment webhook outcome (catches HTTP-200 silent payment failures)."""
        sec = ts_sec if ts_sec is not None else int(time.time())
        bucket = self._buckets.get(sec)
        if bucket is None:
            bucket = SecondBucket()
            self._buckets[sec] = bucket
        if success:
            bucket.payment_success_count += 1
        else:
            bucket.payment_failure_count += 1

    async def flush_to_db(
        self,
        session: AsyncSession,
        *,
        replica_id: str,
        ws_connections: int,
        flush_all: bool = False,
        now_sec: int | None = None,
    ) -> int:
        """Batch-upsert completed 1-second buckets into metrics_1s."""
        current_sec = now_sec if now_sec is not None else int(time.time())
        if flush_all:
            ready_secs = sorted(self._buckets.keys())
        else:
            ready_secs = sorted(s for s in self._buckets if s < current_sec)

        # Ensure live WebSocket gauge is still written even when HTTP traffic is idle
        prev_sec = current_sec - 1
        if not ready_secs and ws_connections > 0 and prev_sec not in self._buckets:
            self._buckets[prev_sec] = SecondBucket()
            ready_secs = [prev_sec]

        if not ready_secs:
            return 0

        rows = []
        now_dt = datetime.now(timezone.utc)
        for sec in ready_secs:
            b = self._buckets.pop(sec)
            rows.append(
                {
                    "ts_second": datetime.fromtimestamp(sec, tz=timezone.utc),
                    "replica_id": replica_id,
                    "request_count": b.request_count,
                    "error_5xx_count": b.error_5xx_count,
                    "booking_attempt_count": b.booking_attempt_count,
                    "booking_failure_count": b.booking_failure_count,
                    "payment_success_count": b.payment_success_count,
                    "payment_failure_count": b.payment_failure_count,
                    "ws_connections": ws_connections,
                    "latency_buckets": b.latency_buckets,
                    "p50_ms": quantile_from_buckets(b.latency_buckets, 0.50),
                    "p95_ms": quantile_from_buckets(b.latency_buckets, 0.95),
                    "p99_ms": quantile_from_buckets(b.latency_buckets, 0.99),
                    "created_at": now_dt,
                }
            )

        stmt = pg_insert(Metric1s).values(rows)
        stmt = stmt.on_conflict_do_update(
            index_elements=["ts_second", "replica_id"],
            set_={
                "request_count": stmt.excluded.request_count,
                "error_5xx_count": stmt.excluded.error_5xx_count,
                "booking_attempt_count": stmt.excluded.booking_attempt_count,
                "booking_failure_count": stmt.excluded.booking_failure_count,
                "payment_success_count": stmt.excluded.payment_success_count,
                "payment_failure_count": stmt.excluded.payment_failure_count,
                "ws_connections": stmt.excluded.ws_connections,
                "latency_buckets": stmt.excluded.latency_buckets,
                "p50_ms": stmt.excluded.p50_ms,
                "p95_ms": stmt.excluded.p95_ms,
                "p99_ms": stmt.excluded.p99_ms,
            },
        )
        await session.execute(stmt)
        await session.commit()
        return len(rows)


metrics_collector = MetricsCollector()


def aggregate_metric_rows(rows: list[Metric1s]) -> list[dict]:
    """Aggregate per-replica Metric1s rows by ts_second using additive histograms."""
    by_ts: dict[datetime, list[Metric1s]] = {}
    for r in rows:
        by_ts.setdefault(r.ts_second, []).append(r)

    points: list[dict] = []
    for ts in sorted(by_ts.keys()):
        group = by_ts[ts]
        reqs = sum(r.request_count for r in group)
        errs = sum(r.error_5xx_count for r in group)
        b_att = sum(r.booking_attempt_count for r in group)
        b_fail = sum(r.booking_failure_count for r in group)
        p_ok = sum(r.payment_success_count for r in group)
        p_fail = sum(r.payment_failure_count for r in group)
        ws_conn = sum(r.ws_connections for r in group)
        merged_hist = sum_histograms([r.latency_buckets for r in group])

        points.append(
            {
                "ts_second": ts.isoformat(),
                "replicas": len(group),
                "rps": reqs,
                "error_5xx_count": errs,
                "error_rate": round(errs / reqs, 4) if reqs > 0 else 0.0,
                "p50_ms": quantile_from_buckets(merged_hist, 0.50),
                "p95_ms": quantile_from_buckets(merged_hist, 0.95),
                "p99_ms": quantile_from_buckets(merged_hist, 0.99),
                "ws_connections": ws_conn,
                "booking_attempt_count": b_att,
                "booking_failure_count": b_fail,
                "booking_failure_rate": round(b_fail / b_att, 4) if b_att > 0 else 0.0,
                "payment_success_count": p_ok,
                "payment_failure_count": p_fail,
                "payment_failure_rate": (
                    round(p_fail / (p_ok + p_fail), 4) if (p_ok + p_fail) > 0 else 0.0
                ),
            }
        )
    return points


async def get_aggregated_metrics(
    session: AsyncSession,
    *,
    seconds: int = 60,
) -> list[dict]:
    """Fetch and aggregate recent 1-second system metrics across all API replicas."""
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=seconds)
    rows = (
        await session.scalars(
            select(Metric1s)
            .where(Metric1s.ts_second >= cutoff)
            .order_by(Metric1s.ts_second.asc())
        )
    ).all()
    return aggregate_metric_rows(list(rows))


def detect_anomalies_for_point(point: dict, outbox_lag_seconds: float = 0.0) -> list[dict]:
    """Evaluate system & business alert rules on a single aggregated 1s point."""
    candidates: list[dict] = []

    if point["rps"] >= 5 and point["error_rate"] > 0.05:
        candidates.append(
            {
                "alert_type": "HIGH_5XX_ERROR_RATE",
                "severity": "CRITICAL",
                "message": f"5xx error rate spiked to {point['error_rate'] * 100:.1f}%",
                "details": {"rps": point["rps"], "error_rate": point["error_rate"]},
            }
        )

    if point["rps"] >= 5 and point["p99_ms"] > 500.0:
        candidates.append(
            {
                "alert_type": "HIGH_P99_LATENCY",
                "severity": "WARNING",
                "message": f"System p99 latency reached {point['p99_ms']:.1f}ms (> 500ms)",
                "details": {"p99_ms": point["p99_ms"], "rps": point["rps"]},
            }
        )

    # Catches Q6.2: All HTTP responses are 200/202, yet payment callbacks are failing!
    pay_total = point["payment_success_count"] + point["payment_failure_count"]
    if pay_total >= 3 and point["payment_failure_rate"] > 0.50:
        candidates.append(
            {
                "alert_type": "PAYMENT_FAILURE_SPIKE",
                "severity": "CRITICAL",
                "message": (
                    f"Downstream payment failure rate is {point['payment_failure_rate'] * 100:.1f}% "
                    "despite healthy HTTP 200 responses"
                ),
                "details": {
                    "payment_failure_rate": point["payment_failure_rate"],
                    "total_callbacks": pay_total,
                },
            }
        )

    if point["booking_attempt_count"] >= 10 and point["booking_failure_rate"] > 0.80:
        candidates.append(
            {
                "alert_type": "BOOKING_CONTENTION_SPIKE",
                "severity": "WARNING",
                "message": f"Booking rejection rate reached {point['booking_failure_rate'] * 100:.1f}%",
                "details": {
                    "booking_attempt_count": point["booking_attempt_count"],
                    "booking_failure_rate": point["booking_failure_rate"],
                },
            }
        )

    if outbox_lag_seconds > 5.0:
        candidates.append(
            {
                "alert_type": "OUTBOX_LAG_HIGH",
                "severity": "CRITICAL",
                "message": f"Outbox relay lag is {outbox_lag_seconds:.1f}s; live seat maps may be stale",
                "details": {"outbox_lag_seconds": round(outbox_lag_seconds, 2)},
            }
        )

    return candidates


async def evaluate_alerts_once(
    session: AsyncSession,
    redis: aioredis.Redis,
    *,
    target_ts: datetime | None = None,
    cooldown_seconds: int = 30,
) -> list[Alert]:
    """Single-evaluator alert check in Worker with Redis cooldown deduplication."""
    now = datetime.now(timezone.utc)
    if target_ts is None:
        # Evaluate the completed second 2s ago so all API replicas have flushed
        eval_ts = now.replace(microsecond=0) - timedelta(seconds=2)
    else:
        eval_ts = target_ts

    rows = (
        await session.scalars(select(Metric1s).where(Metric1s.ts_second == eval_ts))
    ).all()
    points = aggregate_metric_rows(list(rows))
    point = points[0] if points else {
        "ts_second": eval_ts.isoformat(),
        "replicas": 0,
        "rps": 0,
        "error_5xx_count": 0,
        "error_rate": 0.0,
        "p50_ms": 0.0,
        "p95_ms": 0.0,
        "p99_ms": 0.0,
        "ws_connections": 0,
        "booking_attempt_count": 0,
        "booking_failure_count": 0,
        "booking_failure_rate": 0.0,
        "payment_success_count": 0,
        "payment_failure_count": 0,
        "payment_failure_rate": 0.0,
    }

    # Broadcast live 1s aggregated metrics to Admin dashboard WebSockets
    try:
        await redis.publish(
            WS_ADMIN_CHANNEL,
            json.dumps({"type": "metrics_1s", "data": point}),
        )
    except Exception as exc:
        logger.warning("Failed to publish live metrics_1s: %s", exc)

    oldest_pending = await session.scalar(
        select(OutboxEvent.created_at)
        .where(OutboxEvent.status == OutboxStatus.PENDING)
        .order_by(OutboxEvent.created_at.asc())
        .limit(1)
    )
    outbox_lag = (now - oldest_pending).total_seconds() if oldest_pending else 0.0

    candidates = detect_anomalies_for_point(point, outbox_lag_seconds=outbox_lag)
    created_alerts: list[Alert] = []

    for c in candidates:
        cooldown_key = f"alerts:cooldown:{c['alert_type']}"
        acquired = await redis.set(cooldown_key, "1", nx=True, ex=cooldown_seconds)
        if not acquired:
            continue

        alert = Alert(
            alert_type=c["alert_type"],
            severity=c["severity"],
            message=c["message"],
            details=c["details"],
            created_at=now,
        )
        session.add(alert)
        await session.flush()
        created_alerts.append(alert)

    if created_alerts:
        await session.commit()
        for a in created_alerts:
            try:
                await redis.publish(
                    WS_ADMIN_CHANNEL,
                    json.dumps(
                        {
                            "type": "alert",
                            "data": {
                                "id": a.id,
                                "alert_type": a.alert_type,
                                "severity": a.severity,
                                "message": a.message,
                                "details": a.details,
                                "created_at": a.created_at.isoformat(),
                            },
                        }
                    ),
                )
            except Exception as exc:
                logger.warning("Failed to publish alert notification: %s", exc)

    return created_alerts
