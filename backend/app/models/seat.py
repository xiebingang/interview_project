"""Seat ORM model with uniqueness constraint and booking lookup index."""

from datetime import datetime
from enum import StrEnum

from sqlalchemy import DateTime, ForeignKey, Index, Integer, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class SeatStatus(StrEnum):
    """Inventory status of a single seat."""

    AVAILABLE = "AVAILABLE"
    LOCKED = "LOCKED"
    SOLD = "SOLD"


class Seat(Base):
    """Individual bookable seat belonging to an event zone."""

    __tablename__ = "seats"
    __table_args__ = (
        UniqueConstraint(
            "event_id",
            "zone_code",
            "row_label",
            "seat_number",
            name="uq_seats_event_zone_row_num",
        ),
        Index("ix_seats_event_zone_status", "event_id", "zone_id", "status"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("events.id", ondelete="CASCADE"), nullable=False, index=True
    )
    zone_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("event_zones.id", ondelete="CASCADE"), nullable=False
    )
    zone_code: Mapped[str] = mapped_column(String(32), nullable=False)
    row_label: Mapped[str] = mapped_column(String(32), nullable=False)
    seat_number: Mapped[str] = mapped_column(String(32), nullable=False)
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default=SeatStatus.AVAILABLE
    )
    locked_by_order_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    lock_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
