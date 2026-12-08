"""ORM models for ordered seat change events, 1-second replica metrics, and system alerts."""

from datetime import datetime, timezone

from sqlalchemy import BigInteger, DateTime, Float, ForeignKey, Integer, JSON, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class SeatEvent(Base):
    """Gap-free ordered seat status delta persisted for audit and client gap resync (Q4.2)."""

    __tablename__ = "seat_events"
    __table_args__ = (
        UniqueConstraint("event_id", "seq", name="uq_seat_events_event_seq"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("events.id", ondelete="CASCADE"), nullable=False, index=True
    )
    seq: Mapped[int] = mapped_column(BigInteger, nullable=False)
    order_id: Mapped[str] = mapped_column(String(36), nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False)
    seat_ids: Mapped[list[int]] = mapped_column(JSON, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
    )


class Metric1s(Base):
    """Per-second, per-replica telemetry row with additive latency histogram buckets (Q6)."""

    __tablename__ = "metrics_1s"

    ts_second: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), primary_key=True
    )
    replica_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    request_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    error_5xx_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    booking_attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    booking_failure_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    payment_success_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    payment_failure_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    ws_connections: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Fixed 19-bucket additive latency histogram counts
    latency_buckets: Mapped[list[int]] = mapped_column(JSON, nullable=False)
    p50_ms: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    p95_ms: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    p99_ms: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
    )


class Alert(Base):
    """Persisted system or business anomaly alert surfaced to Admins."""

    __tablename__ = "alerts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    alert_type: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    severity: Mapped[str] = mapped_column(String(16), nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    details: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        index=True,
    )
