"""Add composite (event_id, id) index on orders for O(log N) keyset report streaming.

Revision ID: 0006_report_indexes
Revises: 0005_monitoring_and_seat_events
Create Date: 2026-12-08 00:05:00
"""
from typing import Sequence, Union

from alembic import op

revision: str = "0006_report_indexes"
down_revision: Union[str, None] = "0005_monitoring_and_seat_events"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_index("ix_orders_event_id_id", "orders", ["event_id", "id"])


def downgrade() -> None:
    op.drop_index("ix_orders_event_id_id", table_name="orders")
