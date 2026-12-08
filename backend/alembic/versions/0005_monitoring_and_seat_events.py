"""Create seat_events, metrics_1s, and alerts tables.

Revision ID: 0005_monitoring_and_seat_events
Revises: 0004_orders_quotas_idempotency
Create Date: 2026-12-08 00:04:00
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0005_monitoring_and_seat_events"
down_revision: Union[str, None] = "0004_orders_quotas_idempotency"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "seat_events",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("event_id", sa.Integer(), nullable=False),
        sa.Column("seq", sa.BigInteger(), nullable=False),
        sa.Column("order_id", sa.String(length=36), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("seat_ids", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["event_id"], ["events.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("event_id", "seq", name="uq_seat_events_event_seq"),
    )
    op.create_index("ix_seat_events_event_id", "seat_events", ["event_id"])

    op.create_table(
        "metrics_1s",
        sa.Column("ts_second", sa.DateTime(timezone=True), nullable=False),
        sa.Column("replica_id", sa.String(length=64), nullable=False),
        sa.Column("request_count", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("error_5xx_count", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("booking_attempt_count", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("booking_failure_count", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("payment_success_count", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("payment_failure_count", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("ws_connections", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("latency_buckets", sa.JSON(), nullable=False),
        sa.Column("p50_ms", sa.Float(), nullable=False, server_default=sa.text("0")),
        sa.Column("p95_ms", sa.Float(), nullable=False, server_default=sa.text("0")),
        sa.Column("p99_ms", sa.Float(), nullable=False, server_default=sa.text("0")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("ts_second", "replica_id"),
    )

    op.create_table(
        "alerts",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("alert_type", sa.String(length=64), nullable=False),
        sa.Column("severity", sa.String(length=16), nullable=False),
        sa.Column("message", sa.Text(), nullable=False),
        sa.Column("details", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_alerts_alert_type", "alerts", ["alert_type"])
    op.create_index("ix_alerts_created_at", "alerts", ["created_at"])


def downgrade() -> None:
    op.drop_table("alerts")
    op.drop_table("metrics_1s")
    op.drop_table("seat_events")
