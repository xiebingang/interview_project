"""Order, OrderItem, UserEventQuota, and IdempotencyKey ORM models."""

from datetime import datetime, timezone
from enum import StrEnum

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    JSON,
    String,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base


class OrderStatus(StrEnum):
    """Lifecycle status of a ticket order."""

    PENDING_PAYMENT = "PENDING_PAYMENT"
    PAID = "PAID"
    CANCELLED = "CANCELLED"
    EXPIRED = "EXPIRED"


class OrderItemStatus(StrEnum):
    """Lifecycle status of an individual seat line item in an order."""

    LOCKED = "LOCKED"
    PAID = "PAID"
    RELEASED = "RELEASED"


class IdempotencyStatus(StrEnum):
    """Processing status of an idempotency key record."""

    PROCESSING = "PROCESSING"
    COMPLETED = "COMPLETED"


class Order(Base):
    """Ticket purchase order acting as the unit of seat locking and payment."""

    __tablename__ = "orders"
    __table_args__ = (
        Index("ix_orders_status_expires", "status", "expires_at"),
        Index("ix_orders_event_id", "event_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True
    )
    event_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("events.id", ondelete="RESTRICT"), nullable=False
    )
    subtotal: Mapped[int] = mapped_column(Integer, nullable=False)
    service_fee: Mapped[int] = mapped_column(Integer, nullable=False)
    total_amount: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[str] = mapped_column(
        String(24), nullable=False, default=OrderStatus.PENDING_PAYMENT
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    payment_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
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

    items: Mapped[list["OrderItem"]] = relationship(
        back_populates="order",
        cascade="all, delete-orphan",
        lazy="selectin",
    )


class OrderItem(Base):
    """Single seat belonging to an order; partial unique index physically blocks overselling."""

    __tablename__ = "order_items"
    __table_args__ = (
        # Database-level last line of defense: a seat can only have ONE active (LOCKED or PAID) item
        Index(
            "uq_order_items_active_seat",
            "seat_id",
            unique=True,
            postgresql_where=text("status IN ('LOCKED', 'PAID')"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    order_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("orders.id", ondelete="CASCADE"), nullable=False, index=True
    )
    event_id: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    seat_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("seats.id", ondelete="RESTRICT"), nullable=False
    )
    zone_code: Mapped[str] = mapped_column(String(32), nullable=False)
    row_label: Mapped[str] = mapped_column(String(32), nullable=False)
    seat_number: Mapped[str] = mapped_column(String(32), nullable=False)
    price: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default=OrderItemStatus.LOCKED
    )

    order: Mapped["Order"] = relationship(back_populates="items")


class UserEventQuota(Base):
    """Per-(user, event) ticket counter locked atomically to enforce the 4-ticket limit."""

    __tablename__ = "user_event_quotas"
    __table_args__ = (
        CheckConstraint("active_count >= 0 AND active_count <= 4", name="ck_quota_0_to_4"),
    )

    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    event_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("events.id", ondelete="CASCADE"), primary_key=True
    )
    active_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class IdempotencyKey(Base):
    """Per-user idempotency key store supporting cached replay, in-flight 409, and hash check."""

    __tablename__ = "idempotency_keys"

    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    request_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default=IdempotencyStatus.PROCESSING
    )
    response_status: Mapped[int | None] = mapped_column(Integer, nullable=True)
    response_body: Mapped[dict | None] = mapped_column(JSON, nullable=True)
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
