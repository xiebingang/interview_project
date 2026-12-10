"""Pydantic schemas for ticket orders, mock payment initiation, and webhooks."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, model_validator


class CreateOrderRequest(BaseModel):
    """Order creation request: either specific seat_ids OR zone_code + quantity (1-4 tickets)."""

    event_id: int = Field(ge=1)
    seat_ids: list[int] | None = Field(default=None, min_length=1, max_length=4)
    zone_code: str | None = Field(default=None, min_length=1, max_length=32)
    quantity: int | None = Field(default=None, ge=1, le=4)

    @model_validator(mode="after")
    def validate_selection_mode(self) -> "CreateOrderRequest":
        has_seats = self.seat_ids is not None
        has_zone = self.zone_code is not None or self.quantity is not None
        if has_seats and has_zone:
            raise ValueError("Provide either seat_ids OR (zone_code and quantity), not both")
        if not has_seats and not has_zone:
            raise ValueError("Must provide either seat_ids OR (zone_code and quantity)")
        if has_seats and self.seat_ids is not None:
            if len(self.seat_ids) != len(set(self.seat_ids)):
                raise ValueError("seat_ids must not contain duplicates")
        if has_zone and (self.zone_code is None or self.quantity is None):
            raise ValueError("Both zone_code and quantity are required for auto-allocation")
        return self


class OrderItemResponse(BaseModel):
    """Individual seat line item within an order."""

    seat_id: int
    zone_code: str
    row_label: str
    seat_number: str
    price: int
    status: str


class OrderResponse(BaseModel):
    """Order details returned to buyer or Admin."""

    id: str
    user_id: int
    event_id: int
    subtotal: int
    service_fee: int
    total_amount: int
    status: str
    expires_at: datetime
    paid_at: datetime | None
    payment_id: str | None
    created_at: datetime
    items: list[OrderItemResponse]


class PayOrderRequest(BaseModel):
    """Optional mock payment parameters for testing success/fail callbacks."""

    simulate_result: Literal["success", "fail"] = "success"
    delay_ms: int = Field(default=50, ge=0, le=5000)


class PaymentWebhookPayload(BaseModel):
    """Webhook callback payload delivered by mock-payment service."""

    order_id: str
    payment_id: str
    status: Literal["success", "fail"]
    amount: int | None = Field(default=None, ge=0)
