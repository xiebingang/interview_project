"""Pydantic schemas for events, zones, seats, keyset pagination, and seat import jobs."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, model_validator


class ZoneCreate(BaseModel):
    """Zone pricing definition when creating or updating an event."""

    code: str = Field(min_length=1, max_length=32)
    name: str = Field(min_length=1, max_length=128)
    price: int = Field(ge=0)


class ZoneResponse(BaseModel):
    """Pricing zone response."""

    id: int
    code: str
    name: str
    price: int


class EventCreateRequest(BaseModel):
    """Payload to create a new draft event with pricing zones."""

    title: str = Field(min_length=1, max_length=255)
    description: str = ""
    category: str = Field(min_length=1, max_length=64)
    venue: str = Field(min_length=1, max_length=255)
    sale_start_at: datetime
    sale_end_at: datetime
    zones: list[ZoneCreate] = Field(min_length=1)

    @model_validator(mode="after")
    def validate_dates_and_zones(self) -> "EventCreateRequest":
        if self.sale_end_at <= self.sale_start_at:
            raise ValueError("sale_end_at must be after sale_start_at")
        codes = [z.code for z in self.zones]
        if len(codes) != len(set(codes)):
            raise ValueError("Zone codes must be unique within an event")
        return self


class EventUpdateRequest(BaseModel):
    """Payload to update an event; requires expected version for optimistic locking."""

    version: int = Field(ge=1)
    title: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = None
    category: str | None = Field(default=None, min_length=1, max_length=64)
    venue: str | None = Field(default=None, min_length=1, max_length=255)
    sale_start_at: datetime | None = None
    sale_end_at: datetime | None = None


class EventResponse(BaseModel):
    """Event details response."""

    id: int
    owner_id: int
    title: str
    description: str
    category: str
    venue: str
    sale_start_at: datetime
    sale_end_at: datetime
    status: str
    version: int
    created_at: datetime
    updated_at: datetime
    zones: list[ZoneResponse]


class EventListResponse(BaseModel):
    """Cursor-paginated event listing."""

    items: list[EventResponse]
    next_cursor: str | None


class SeatResponse(BaseModel):
    """Individual seat representation."""

    id: int
    event_id: int
    zone_id: int
    zone_code: str
    row_label: str
    seat_number: str
    status: str


class SeatListResponse(BaseModel):
    """Cursor-paginated seat listing including authoritative last_seq for WS handshake."""

    items: list[SeatResponse]
    next_cursor: int | None
    last_seq: int = 0


class SeatEventResponse(BaseModel):
    """Ordered seat status delta returned for client gap resynchronization."""

    seq: int
    event_id: int
    order_id: str
    status: str
    seat_ids: list[int]
    created_at: datetime


class ImportJobResponse(BaseModel):
    """Background seat import job status and progress."""

    id: str
    event_id: int
    created_by: int
    file_hash: str
    filename: str
    file_format: str
    mode: Literal["all_or_nothing", "skip_invalid"]
    status: str
    total_rows: int
    processed_rows: int
    success_count: int
    error_count: int
    error_message: str | None
    created_at: datetime
    updated_at: datetime


class ImportJobErrorResponse(BaseModel):
    """Row-level import validation error."""

    row_number: int
    raw_data: str
    reason: str
