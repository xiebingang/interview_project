"""Event and EventZone ORM models with optimistic locking support."""

from datetime import datetime, timezone
from enum import StrEnum

from sqlalchemy import BigInteger, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base


class EventStatus(StrEnum):
    """Lifecycle status of an event."""

    DRAFT = "DRAFT"
    PUBLISHED = "PUBLISHED"


class Event(Base):
    """Ticketed event entity protected by optimistic locking (version)."""

    __tablename__ = "events"
    __table_args__ = (
        Index("ix_events_created_id", "created_at", "id"),
        Index("ix_events_sale_start_id", "sale_start_at", "id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    owner_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True
    )
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    category: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    venue: Mapped[str] = mapped_column(String(255), nullable=False)
    sale_start_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    sale_end_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default=EventStatus.DRAFT, index=True
    )
    # Optimistic locking counter incremented atomically on every update
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    # Monotonic sequence number for ordered real-time seat change events (Q4)
    seat_event_seq: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
    )

    zones: Mapped[list["EventZone"]] = relationship(
        back_populates="event",
        cascade="all, delete-orphan",
        lazy="selectin",
    )


class EventZone(Base):
    """Pricing zone belonging to an event (e.g., VIP, A, B)."""

    __tablename__ = "event_zones"
    __table_args__ = (
        UniqueConstraint("event_id", "code", name="uq_event_zones_event_code"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("events.id", ondelete="CASCADE"), nullable=False, index=True
    )
    code: Mapped[str] = mapped_column(String(32), nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    # Price stored in integer currency units (TWD/dollars)
    price: Mapped[int] = mapped_column(Integer, nullable=False)

    event: Mapped["Event"] = relationship(back_populates="zones")
