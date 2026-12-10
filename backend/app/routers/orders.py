"""Order booking, cancellation, query, payment initiation, and HMAC webhook endpoints."""

import json

from fastapi import APIRouter, Depends, Header, Query, Request, Response
import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    AuthenticatedUser,
    ensure_owner_or_admin,
    public_endpoint,
    require_roles,
)
from app.config import get_settings
from app.db import get_db
from app.errors import AppError
from app.models.order import Order, OrderStatus
from app.models.user import UserRole
from app.schemas.order import (
    CreateOrderRequest,
    OrderResponse,
    PayOrderRequest,
    PaymentWebhookPayload,
)
from app.services.booking import (
    _db_now,
    cancel_order_atomic,
    create_order_atomic,
    handle_payment_webhook,
    order_to_response,
    verify_webhook_signature,
)

router = APIRouter(prefix="/api/v1", tags=["orders"])


@router.post("/orders", response_model=OrderResponse, status_code=201)
async def create_order(
    payload: CreateOrderRequest,
    request: Request,
    response: Response,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> OrderResponse:
    """Create a ticket order (specific seats or zone auto-allocation) with optional Idempotency-Key."""
    request_id = getattr(request.state, "request_id", "")
    order_resp, status_code = await create_order_atomic(
        db,
        user_id=current_user.id,
        payload=payload,
        idempotency_key=idempotency_key,
        request_id=request_id,
    )
    response.status_code = status_code
    return order_resp


@router.get("/orders", response_model=list[OrderResponse])
async def list_orders(
    event_id: int | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> list[OrderResponse]:
    """List orders; Users see only their own orders, Admins see all orders."""
    stmt = select(Order)
    if current_user.role != UserRole.ADMIN:
        stmt = stmt.where(Order.user_id == current_user.id)
    if event_id is not None:
        stmt = stmt.where(Order.event_id == event_id)

    orders = (await db.scalars(stmt.order_by(Order.created_at.desc()).limit(limit))).all()
    return [order_to_response(o) for o in orders]


@router.get("/orders/{order_id}", response_model=OrderResponse)
async def get_order(
    order_id: str,
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> OrderResponse:
    """Fetch a single order by ID (owner or Admin only)."""
    order = await db.scalar(select(Order).where(Order.id == order_id))
    if order is None:
        raise AppError("ORDER_NOT_FOUND", "Order not found", status_code=404)
    ensure_owner_or_admin(order.user_id, current_user)
    return order_to_response(order)


@router.post("/orders/{order_id}/cancel", response_model=OrderResponse)
async def cancel_order(
    order_id: str,
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> OrderResponse:
    """Cancel a PENDING_PAYMENT order and release locked seats + quota."""
    order = await db.scalar(select(Order).where(Order.id == order_id))
    if order is None:
        raise AppError("ORDER_NOT_FOUND", "Order not found", status_code=404)
    ensure_owner_or_admin(order.user_id, current_user)
    return await cancel_order_atomic(db, order_id=order_id)


@router.post("/orders/{order_id}/pay", status_code=202)
async def pay_order(
    order_id: str,
    request: Request,
    payload: PayOrderRequest = PayOrderRequest(),
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> dict[str, str]:
    """Idempotently initiate payment via mock-payment, locking Order to prevent double charges."""
    order = await db.scalar(select(Order).where(Order.id == order_id).with_for_update())
    if order is None:
        raise AppError("ORDER_NOT_FOUND", "Order not found", status_code=404)
    ensure_owner_or_admin(order.user_id, current_user)
    if order.status != OrderStatus.PENDING_PAYMENT:
        raise AppError(
            "ORDER_NOT_PAYABLE",
            f"Order cannot be paid in status {order.status}",
            status_code=409,
        )
    db_now = await _db_now(db)
    if order.expires_at <= db_now:
        raise AppError(
            "ORDER_EXPIRED",
            "Seat reservation has already expired",
            status_code=409,
        )

    # Idempotent guard: if payment was already initiated for this pending order, do not double-charge
    if order.payment_id is not None:
        return {
            "payment_id": order.payment_id,
            "order_id": order.id,
            "status": "ACCEPTED",
        }

    settings = get_settings()
    request_id = getattr(request.state, "request_id", "")
    try:
        async with httpx.AsyncClient(timeout=10.0) as http:
            resp = await http.post(
                f"{settings.payment_service_url}/payments",
                json={
                    "order_id": order.id,
                    "amount": order.total_amount,
                    "simulate_result": payload.simulate_result,
                    "delay_ms": payload.delay_ms,
                },
                headers={"X-Request-Id": request_id},
            )
            resp.raise_for_status()
            resp_data = resp.json()
    except Exception as exc:
        raise AppError(
            "PAYMENT_SERVICE_ERROR",
            f"Failed to contact mock payment service: {exc}",
            status_code=502,
        ) from exc

    order.payment_id = str(resp_data.get("payment_id") or "") or None
    await db.commit()
    return resp_data


@router.post("/payments/webhook", response_model=OrderResponse)
@public_endpoint
async def payment_webhook(
    request: Request,
    signature: str | None = Header(default=None, alias="X-Webhook-Signature"),
    db: AsyncSession = Depends(get_db),
) -> OrderResponse:
    """Receive HMAC-signed asynchronous payment results from mock-payment."""
    raw_body = await request.body()
    if not verify_webhook_signature(raw_body, signature):
        raise AppError("INVALID_WEBHOOK_SIGNATURE", "Invalid webhook signature", status_code=401)

    try:
        parsed = PaymentWebhookPayload(**json.loads(raw_body))
    except Exception as exc:
        raise AppError("INVALID_WEBHOOK_PAYLOAD", "Malformed webhook payload", status_code=422) from exc

    request_id = getattr(request.state, "request_id", "")
    return await handle_payment_webhook(
        db,
        order_id=parsed.order_id,
        payment_id=parsed.payment_id,
        status=parsed.status,
        amount=parsed.amount,
        request_id=request_id,
    )
