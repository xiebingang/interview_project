"""High-concurrency atomic booking engine, webhook processing, and timeout convergence."""

from datetime import datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import hmac
import json
import logging
import uuid

from sqlalchemy import func, select, text, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.errors import AppError
from app.logging_stream import emit_log_event
from app.models.event import Event, EventStatus, EventZone
from app.models.order import (
    IdempotencyKey,
    IdempotencyStatus,
    Order,
    OrderItem,
    OrderItemStatus,
    OrderStatus,
    UserEventQuota,
)
from app.models.outbox import OutboxEvent, OutboxStatus
from app.models.seat import Seat, SeatStatus
from app.schemas.order import CreateOrderRequest, OrderItemResponse, OrderResponse
from app.services.metrics import metrics_collector

logger = logging.getLogger("app.services.booking")

# Stale lease timeout for reclaiming orphaned PROCESSING idempotency keys after a crash (kill -9)
IDEMPOTENCY_STALE_SECONDS = 30


def calculate_service_fee(subtotal: int, rate: float = 0.05) -> int:
    """Calculate service fee rounded half-up to the nearest integer currency unit."""
    raw = Decimal(subtotal) * Decimal(str(rate))
    return int(raw.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def compute_request_hash(payload: CreateOrderRequest) -> str:
    """Compute a deterministic SHA-256 fingerprint of the booking request payload."""
    normalized = {
        "event_id": payload.event_id,
        "seat_ids": sorted(payload.seat_ids) if payload.seat_ids else None,
        "zone_code": payload.zone_code,
        "quantity": payload.quantity,
    }
    raw = json.dumps(normalized, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def verify_webhook_signature(raw_body: bytes, signature: str | None) -> bool:
    """Verify HMAC-SHA256 signature on incoming payment webhooks."""
    if not signature:
        return False
    secret = get_settings().payment_webhook_secret.encode("utf-8")
    expected = hmac.new(secret, raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature)


def order_to_response(order: Order) -> OrderResponse:
    """Convert an Order ORM entity to its API response schema."""
    return OrderResponse(
        id=order.id,
        user_id=order.user_id,
        event_id=order.event_id,
        subtotal=order.subtotal,
        service_fee=order.service_fee,
        total_amount=order.total_amount,
        status=order.status,
        expires_at=order.expires_at,
        paid_at=order.paid_at,
        payment_id=order.payment_id,
        created_at=order.created_at,
        items=[
            OrderItemResponse(
                seat_id=it.seat_id,
                zone_code=it.zone_code,
                row_label=it.row_label,
                seat_number=it.seat_number,
                price=it.price,
                status=it.status,
            )
            for it in sorted(order.items, key=lambda x: x.seat_id)
        ],
    )


async def _db_now(db: AsyncSession, offset_seconds: int = 0) -> datetime:
    """Fetch authoritative PostgreSQL clock (supports offset injection for zero-sleep tests)."""
    res = await db.scalar(
        select(func.now() + text("make_interval(secs => :offset)")).params(offset=offset_seconds)
    )
    assert res is not None
    return res


async def _emit_seat_change_outbox(
    db: AsyncSession,
    event_id: int,
    seats: list[Seat],
    new_status: str,
    order_id: str,
) -> None:
    """Append outbox event without locking the Event row; Worker assigns dense seq on drain."""
    db.add(
        OutboxEvent(
            event_type="SEAT_STATUS_CHANGED",
            aggregate_id=str(event_id),
            payload={
                "event_id": event_id,
                "order_id": order_id,
                "status": new_status,
                "seat_ids": [s.id for s in seats],
            },
            status=OutboxStatus.PENDING,
        )
    )


async def _release_order_resources(
    db: AsyncSession,
    order: Order,
    target_order_status: str,
    db_now: datetime,
) -> None:
    """Release locked seats, mark order items RELEASED, restore user quota, and write outbox.

    Follows the global lock hierarchy: Order -> UserEventQuota -> Seat (id ASC) to prevent deadlocks.
    """
    quota = await db.scalar(
        select(UserEventQuota)
        .where(
            UserEventQuota.user_id == order.user_id,
            UserEventQuota.event_id == order.event_id,
        )
        .with_for_update()
    )

    seat_ids = sorted(it.seat_id for it in order.items)
    seats = (
        await db.scalars(
            select(Seat).where(Seat.id.in_(seat_ids)).order_by(Seat.id.asc()).with_for_update()
        )
    ).all()

    for s in seats:
        if s.locked_by_order_id == order.id and s.status == SeatStatus.LOCKED:
            s.status = SeatStatus.AVAILABLE
            s.locked_by_order_id = None
            s.lock_expires_at = None

    for it in order.items:
        it.status = OrderItemStatus.RELEASED

    order.status = target_order_status
    order.updated_at = db_now

    if quota is not None:
        quota.active_count = max(0, quota.active_count - len(order.items))

    await _emit_seat_change_outbox(db, order.event_id, seats, SeatStatus.AVAILABLE, order.id)


async def create_order_atomic(
    db: AsyncSession,
    *,
    user_id: int,
    payload: CreateOrderRequest,
    idempotency_key: str | None,
    request_id: str,
    now_offset_seconds: int = 0,
) -> tuple[OrderResponse, int]:
    """Create a ticket order atomically with idempotency, 4-ticket quota lock, and seat lock."""
    settings = get_settings()
    req_hash = compute_request_hash(payload)

    # Step 1: Claim idempotency key in a short committed TX so concurrent retries observe PROCESSING
    claimed_key = False
    if idempotency_key:
        claim_now = await _db_now(db, now_offset_seconds)
        insert_idem = (
            pg_insert(IdempotencyKey)
            .values(
                user_id=user_id,
                key=idempotency_key,
                request_hash=req_hash,
                status=IdempotencyStatus.PROCESSING,
                created_at=claim_now,
                updated_at=claim_now,
            )
            .on_conflict_do_nothing(index_elements=["user_id", "key"])
            .returning(IdempotencyKey.key)
        )
        inserted = await db.scalar(insert_idem)
        if inserted is not None:
            await db.commit()
            claimed_key = True
        else:
            existing = await db.scalar(
                select(IdempotencyKey).where(
                    IdempotencyKey.user_id == user_id,
                    IdempotencyKey.key == idempotency_key,
                )
            )
            assert existing is not None
            if existing.request_hash != req_hash:
                raise AppError(
                    "IDEMPOTENCY_KEY_CONFLICT",
                    "Idempotency-Key was already used with a different request payload",
                    status_code=422,
                )
            if existing.status == IdempotencyStatus.PROCESSING:
                age_sec = (claim_now - existing.updated_at).total_seconds()
                if age_sec < IDEMPOTENCY_STALE_SECONDS:
                    raise AppError(
                        "IDEMPOTENCY_IN_PROGRESS",
                        "A request with this Idempotency-Key is currently being processed",
                        status_code=409,
                    )
                # Reclaim orphaned PROCESSING key left behind by a crashed API replica (kill -9)
                reclaimed = await db.scalar(
                    update(IdempotencyKey)
                    .where(
                        IdempotencyKey.user_id == user_id,
                        IdempotencyKey.key == idempotency_key,
                        IdempotencyKey.status == IdempotencyStatus.PROCESSING,
                        IdempotencyKey.updated_at == existing.updated_at,
                    )
                    .values(updated_at=claim_now)
                    .returning(IdempotencyKey.key)
                )
                if reclaimed is None:
                    raise AppError(
                        "IDEMPOTENCY_IN_PROGRESS",
                        "A request with this Idempotency-Key is currently being processed",
                        status_code=409,
                    )
                await db.commit()
                claimed_key = True
            else:
                return OrderResponse(**existing.response_body), existing.response_status or 200

    try:
        db_now = await _db_now(db, now_offset_seconds)

        # Step 2: Verify event is published and within sale window using authoritative DB clock
        event = await db.scalar(select(Event).where(Event.id == payload.event_id))
        if event is None:
            raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)
        if event.status != EventStatus.PUBLISHED:
            raise AppError("EVENT_NOT_PUBLISHED", "Event is not open for purchase", status_code=409)
        if not (event.sale_start_at <= db_now <= event.sale_end_at):
            raise AppError("OUTSIDE_SALE_WINDOW", "Event is outside its sale window", status_code=409)

        qty = len(payload.seat_ids) if payload.seat_ids else int(payload.quantity or 0)
        if qty < 1 or qty > settings.max_tickets_per_user_per_event:
            raise AppError("INVALID_QUANTITY", "Order must contain between 1 and 4 seats", status_code=422)

        # Step 3: Acquire row-level lock on (user_id, event_id) quota (Q3.2 atomic limit check)
        await db.execute(
            pg_insert(UserEventQuota)
            .values(user_id=user_id, event_id=payload.event_id, active_count=0)
            .on_conflict_do_nothing(index_elements=["user_id", "event_id"])
        )
        quota = await db.scalar(
            select(UserEventQuota)
            .where(
                UserEventQuota.user_id == user_id,
                UserEventQuota.event_id == payload.event_id,
            )
            .with_for_update()
        )
        assert quota is not None
        if quota.active_count + qty > settings.max_tickets_per_user_per_event:
            raise AppError(
                "QUOTA_EXCEEDED",
                f"Maximum {settings.max_tickets_per_user_per_event} tickets per user per event",
                status_code=409,
            )

        # Step 4: Acquire row-level locks on target seats (Q1 protection begins here)
        zone_prices: dict[int, int] = {z.id: z.price for z in event.zones}
        if payload.seat_ids:
            sorted_ids = sorted(payload.seat_ids)
            seats = (
                await db.scalars(
                    select(Seat)
                    .where(Seat.event_id == payload.event_id, Seat.id.in_(sorted_ids))
                    .order_by(Seat.id.asc())
                    .with_for_update()
                )
            ).all()
            if len(seats) != len(sorted_ids):
                raise AppError("SEAT_NOT_FOUND", "One or more requested seats do not exist", status_code=404)
            unavailable = [s.id for s in seats if s.status != SeatStatus.AVAILABLE]
            if unavailable:
                raise AppError(
                    "SEAT_UNAVAILABLE",
                    "One or more selected seats are already locked or sold",
                    status_code=409,
                    details={"unavailable_seat_ids": unavailable},
                )
        else:
            zone = next((z for z in event.zones if z.code == payload.zone_code), None)
            if zone is None:
                raise AppError("ZONE_NOT_FOUND", "Requested zone does not exist", status_code=404)
            # Pick available seats directly inside PostgreSQL using SKIP LOCKED (Q3.3)
            seats = (
                await db.scalars(
                    select(Seat)
                    .where(
                        Seat.event_id == payload.event_id,
                        Seat.zone_id == zone.id,
                        Seat.status == SeatStatus.AVAILABLE,
                    )
                    .order_by(Seat.id.asc())
                    .limit(qty)
                    .with_for_update(skip_locked=True)
                )
            ).all()
            if len(seats) < qty:
                raise AppError(
                    "INSUFFICIENT_SEATS",
                    f"Not enough available seats in zone {payload.zone_code}",
                    status_code=409,
                )

        # Step 5: Compute pricing, create order + items, update seats/quota/outbox in one TX
        subtotal = sum(zone_prices[s.zone_id] for s in seats)
        service_fee = calculate_service_fee(subtotal, settings.service_fee_rate)
        total_amount = subtotal + service_fee
        order_id = str(uuid.uuid4())
        expires_at = db_now + timedelta(seconds=settings.seat_lock_ttl_seconds)

        order = Order(
            id=order_id,
            user_id=user_id,
            event_id=payload.event_id,
            subtotal=subtotal,
            service_fee=service_fee,
            total_amount=total_amount,
            status=OrderStatus.PENDING_PAYMENT,
            expires_at=expires_at,
            created_at=db_now,
            updated_at=db_now,
        )
        for s in seats:
            s.status = SeatStatus.LOCKED
            s.locked_by_order_id = order_id
            s.lock_expires_at = expires_at
            order.items.append(
                OrderItem(
                    event_id=payload.event_id,
                    seat_id=s.id,
                    zone_code=s.zone_code,
                    row_label=s.row_label,
                    seat_number=s.seat_number,
                    price=zone_prices[s.zone_id],
                    status=OrderItemStatus.LOCKED,
                )
            )

        quota.active_count += qty
        db.add(order)
        await db.flush()
        await _emit_seat_change_outbox(db, payload.event_id, seats, SeatStatus.LOCKED, order_id)

        resp_model = order_to_response(order)
        if claimed_key and idempotency_key:
            await db.execute(
                update(IdempotencyKey)
                .where(IdempotencyKey.user_id == user_id, IdempotencyKey.key == idempotency_key)
                .values(
                    status=IdempotencyStatus.COMPLETED,
                    response_status=201,
                    response_body=resp_model.model_dump(mode="json"),
                    updated_at=db_now,
                )
            )

        # Q1 protection released when transaction commits
        await db.commit()
        return resp_model, 201

    except IntegrityError as exc:
        await db.rollback()
        if claimed_key and idempotency_key:
            await _clear_processing_idempotency_key(db, user_id, idempotency_key)
        raise AppError(
            "SEAT_UNAVAILABLE",
            "Seat lock conflict prevented by database uniqueness guard",
            status_code=409,
        ) from exc
    except Exception:
        await db.rollback()
        if claimed_key and idempotency_key:
            await _clear_processing_idempotency_key(db, user_id, idempotency_key)
        raise


async def _clear_processing_idempotency_key(
    db: AsyncSession, user_id: int, key: str
) -> None:
    """Remove an unfinished PROCESSING idempotency record after rollback so client can retry."""
    await db.execute(
        text(
            "DELETE FROM idempotency_keys "
            "WHERE user_id = :u AND key = :k AND status = 'PROCESSING'"
        ),
        {"u": user_id, "k": key},
    )
    await db.commit()


async def cancel_order_atomic(
    db: AsyncSession,
    *,
    order_id: str,
    now_offset_seconds: int = 0,
) -> OrderResponse:
    """Cancel a PENDING_PAYMENT order, release its seats, and restore user quota."""
    order = await db.scalar(select(Order).where(Order.id == order_id).with_for_update())
    if order is None:
        raise AppError("ORDER_NOT_FOUND", "Order not found", status_code=404)
    if order.status == OrderStatus.CANCELLED:
        return order_to_response(order)
    if order.status != OrderStatus.PENDING_PAYMENT:
        raise AppError(
            "ORDER_NOT_CANCELLABLE",
            f"Cannot cancel order in status {order.status}",
            status_code=409,
        )

    db_now = await _db_now(db, now_offset_seconds)
    await _release_order_resources(db, order, OrderStatus.CANCELLED, db_now)
    await db.commit()
    await db.refresh(order)
    return order_to_response(order)


async def handle_payment_webhook(
    db: AsyncSession,
    *,
    order_id: str,
    payment_id: str,
    status: str,
    request_id: str,
    amount: int | None = None,
    now_offset_seconds: int = 0,
) -> OrderResponse:
    """Idempotently apply payment webhook result to a locked order."""
    order = await db.scalar(select(Order).where(Order.id == order_id).with_for_update())
    if order is None:
        raise AppError("ORDER_NOT_FOUND", "Order not found", status_code=404)

    if amount is not None and amount != order.total_amount:
        raise AppError(
            "PAYMENT_AMOUNT_MISMATCH",
            f"Webhook amount {amount} does not match order total {order.total_amount}",
            status_code=422,
        )

    # Idempotent replay handling for already-finalized orders
    if order.status in (OrderStatus.PAID, OrderStatus.CANCELLED, OrderStatus.EXPIRED):
        logger.info(
            "Webhook ignored/idempotent for order=%s current_status=%s incoming=%s",
            order_id,
            order.status,
            status,
        )
        return order_to_response(order)

    db_now = await _db_now(db, now_offset_seconds)
    if status == "success":
        # Reject late payment if lock already expired according to DB clock
        if order.expires_at <= db_now:
            await _release_order_resources(db, order, OrderStatus.EXPIRED, db_now)
            await db.commit()
            await emit_log_event(
                request_id=request_id,
                service_name="api",
                level="WARNING",
                message=f"Late payment webhook for expired order {order_id}; released seats",
            )
            await db.refresh(order)
            return order_to_response(order)

        seat_ids = [it.seat_id for it in order.items]
        seats = (
            await db.scalars(
                select(Seat).where(Seat.id.in_(seat_ids)).order_by(Seat.id.asc()).with_for_update()
            )
        ).all()
        for s in seats:
            s.status = SeatStatus.SOLD
            s.lock_expires_at = None
        for it in order.items:
            it.status = OrderItemStatus.PAID

        order.status = OrderStatus.PAID
        order.paid_at = db_now
        order.payment_id = payment_id
        order.updated_at = db_now
        metrics_collector.record_payment_outcome(success=True)
        await _emit_seat_change_outbox(db, order.event_id, seats, SeatStatus.SOLD, order.id)
    else:
        order.payment_id = payment_id
        metrics_collector.record_payment_outcome(success=False)
        await _release_order_resources(db, order, OrderStatus.CANCELLED, db_now)

    await db.commit()
    await db.refresh(order)
    return order_to_response(order)


async def expire_pending_orders_once(
    db: AsyncSession,
    *,
    now_offset_seconds: int = 0,
    batch_size: int = 50,
    event_id: int | None = None,
) -> int:
    """Sweep expired PENDING_PAYMENT orders safely across concurrent workers (Q2.3 & Q2.4)."""
    db_now = await _db_now(db, now_offset_seconds)

    stmt = select(Order).where(
        Order.status == OrderStatus.PENDING_PAYMENT,
        Order.expires_at <= db_now,
    )
    if event_id is not None:
        stmt = stmt.where(Order.event_id == event_id)

    # SKIP LOCKED guarantees concurrent workers never process the same expired order twice
    expired_orders = (
        await db.scalars(
            stmt.order_by(Order.expires_at.asc(), Order.id.asc())
            .limit(batch_size)
            .with_for_update(skip_locked=True)
        )
    ).all()

    if not expired_orders:
        return 0

    for order in sorted(expired_orders, key=lambda o: (o.user_id, o.event_id, o.id)):
        await _release_order_resources(db, order, OrderStatus.EXPIRED, db_now)

    await db.commit()
    return len(expired_orders)
