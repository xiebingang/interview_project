"""Event CRUD (keyset pagination, optimistic locking), publish, seats, and bulk import APIs."""

import base64
from datetime import datetime, timezone
import json
import os
from typing import Literal
import uuid

from fastapi import APIRouter, Depends, File, Form, Query, Request, Response, UploadFile
from sqlalchemy import func, or_, select, tuple_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import AuthenticatedUser, ensure_owner_or_admin, require_roles
from app.db import get_db
from app.errors import AppError
from app.models.event import Event, EventStatus, EventZone
from app.models.import_job import ImportJob, ImportJobError, ImportJobStatus, ImportMode
from app.models.monitoring import SeatEvent
from app.models.order import Order
from app.models.seat import Seat, SeatStatus
from app.models.user import UserRole
from app.schemas.event import (
    EventCreateRequest,
    EventListResponse,
    EventResponse,
    EventUpdateRequest,
    ImportJobErrorResponse,
    ImportJobResponse,
    SeatEventResponse,
    SeatListResponse,
    SeatResponse,
    ZoneResponse,
)
from app.services.seat_import import save_upload_streaming

router = APIRouter(prefix="/api/v1", tags=["events"])


def _to_event_response(ev: Event) -> EventResponse:
    return EventResponse(
        id=ev.id,
        owner_id=ev.owner_id,
        title=ev.title,
        description=ev.description,
        category=ev.category,
        venue=ev.venue,
        sale_start_at=ev.sale_start_at,
        sale_end_at=ev.sale_end_at,
        status=ev.status,
        version=ev.version,
        created_at=ev.created_at,
        updated_at=ev.updated_at,
        zones=[
            ZoneResponse(id=z.id, code=z.code, name=z.name, price=z.price)
            for z in sorted(ev.zones, key=lambda x: x.id)
        ],
    )


def _to_job_response(job: ImportJob) -> ImportJobResponse:
    return ImportJobResponse(
        id=job.id,
        event_id=job.event_id,
        created_by=job.created_by,
        file_hash=job.file_hash,
        filename=job.filename,
        file_format=job.file_format,
        mode=job.mode,  # type: ignore[arg-type]
        status=job.status,
        total_rows=job.total_rows,
        processed_rows=job.processed_rows,
        success_count=job.success_count,
        error_count=job.error_count,
        error_message=job.error_message,
        created_at=job.created_at,
        updated_at=job.updated_at,
    )


def _encode_cursor(sort_val: datetime, row_id: int) -> str:
    raw = json.dumps({"v": sort_val.isoformat(), "id": row_id}).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii")


def _decode_cursor(cursor: str) -> tuple[datetime, int]:
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii"))
        data = json.loads(raw)
        return datetime.fromisoformat(data["v"]), int(data["id"])
    except Exception as exc:
        raise AppError("INVALID_CURSOR", "Malformed pagination cursor", status_code=400) from exc


def _ensure_event_visible(event: Event, user: AuthenticatedUser) -> None:
    """Block non-owners and Viewers from viewing unpublished DRAFT events."""
    if event.status == EventStatus.DRAFT:
        if user.role == UserRole.ADMIN or event.owner_id == user.id:
            return
        raise AppError("FORBIDDEN", "Draft events are only visible to their creator or an Admin", status_code=403)


@router.post("/events", response_model=EventResponse, status_code=201)
async def create_event(
    payload: EventCreateRequest,
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> EventResponse:
    """Create a new draft event along with its pricing zones using authoritative DB clock."""
    db_now = await db.scalar(select(func.now()))
    assert db_now is not None
    event = Event(
        owner_id=current_user.id,
        title=payload.title,
        description=payload.description,
        category=payload.category,
        venue=payload.venue,
        sale_start_at=payload.sale_start_at,
        sale_end_at=payload.sale_end_at,
        status=EventStatus.DRAFT,
        version=1,
        created_at=db_now,
        updated_at=db_now,
    )
    for z in payload.zones:
        event.zones.append(EventZone(code=z.code, name=z.name, price=z.price))

    db.add(event)
    await db.commit()
    await db.refresh(event)
    return _to_event_response(event)


@router.get("/events", response_model=EventListResponse)
async def list_events(
    category: str | None = Query(default=None),
    status: Literal["DRAFT", "PUBLISHED"] | None = Query(default=None),
    q: str | None = Query(default=None, description="Case-insensitive title search"),
    sort_by: Literal["created_at", "sale_start_at"] = Query(default="created_at"),
    sort_order: Literal["asc", "desc"] = Query(default="desc"),
    cursor: str | None = Query(default=None),
    limit: int = Query(default=20, ge=1, le=100),
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER, UserRole.VIEWER),
    db: AsyncSession = Depends(get_db),
) -> EventListResponse:
    """List events using keyset pagination; DRAFT events are visible only to their owner or Admin."""
    sort_col = Event.created_at if sort_by == "created_at" else Event.sale_start_at
    stmt = select(Event)

    if current_user.role == UserRole.VIEWER:
        stmt = stmt.where(Event.status == EventStatus.PUBLISHED)
    elif current_user.role == UserRole.USER:
        stmt = stmt.where(
            or_(Event.status == EventStatus.PUBLISHED, Event.owner_id == current_user.id)
        )

    if category:
        stmt = stmt.where(Event.category == category)
    if status:
        stmt = stmt.where(Event.status == status)
    if q:
        stmt = stmt.where(Event.title.ilike(f"%{q}%"))

    if cursor:
        cursor_dt, cursor_id = _decode_cursor(cursor)
        if sort_order == "asc":
            stmt = stmt.where(tuple_(sort_col, Event.id) > (cursor_dt, cursor_id))
        else:
            stmt = stmt.where(tuple_(sort_col, Event.id) < (cursor_dt, cursor_id))

    if sort_order == "asc":
        stmt = stmt.order_by(sort_col.asc(), Event.id.asc())
    else:
        stmt = stmt.order_by(sort_col.desc(), Event.id.desc())

    rows = (await db.scalars(stmt.limit(limit + 1))).all()
    has_more = len(rows) > limit
    page = rows[:limit]

    next_cursor = None
    if has_more and page:
        last = page[-1]
        last_val = last.created_at if sort_by == "created_at" else last.sale_start_at
        next_cursor = _encode_cursor(last_val, last.id)

    return EventListResponse(
        items=[_to_event_response(e) for e in page],
        next_cursor=next_cursor,
    )


@router.get("/events/{event_id}", response_model=EventResponse)
async def get_event(
    event_id: int,
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER, UserRole.VIEWER),
    db: AsyncSession = Depends(get_db),
) -> EventResponse:
    """Fetch a single event and its pricing zones."""
    event = await db.scalar(select(Event).where(Event.id == event_id))
    if event is None:
        raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)
    _ensure_event_visible(event, current_user)
    return _to_event_response(event)


@router.put("/events/{event_id}", response_model=EventResponse)
async def update_event(
    event_id: int,
    payload: EventUpdateRequest,
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> EventResponse:
    """Update an event atomically using optimistic locking on version."""
    existing = await db.scalar(select(Event).where(Event.id == event_id))
    if existing is None:
        raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)
    ensure_owner_or_admin(existing.owner_id, current_user)

    new_start = payload.sale_start_at if payload.sale_start_at is not None else existing.sale_start_at
    new_end = payload.sale_end_at if payload.sale_end_at is not None else existing.sale_end_at
    if new_end <= new_start:
        raise AppError("INVALID_DATES", "sale_end_at must be after sale_start_at", status_code=422)

    values: dict = {
        "version": Event.version + 1,
        "updated_at": datetime.now(timezone.utc),
    }
    if payload.title is not None:
        values["title"] = payload.title
    if payload.description is not None:
        values["description"] = payload.description
    if payload.category is not None:
        values["category"] = payload.category
    if payload.venue is not None:
        values["venue"] = payload.venue
    if payload.sale_start_at is not None:
        values["sale_start_at"] = payload.sale_start_at
    if payload.sale_end_at is not None:
        values["sale_end_at"] = payload.sale_end_at

    # Atomic optimistic lock check: only succeeds if DB version still equals payload.version
    stmt = (
        update(Event)
        .where(Event.id == event_id, Event.version == payload.version)
        .values(**values)
        .returning(Event.id)
    )
    updated_id = await db.scalar(stmt)
    if updated_id is None:
        raise AppError(
            "VERSION_CONFLICT",
            "Event was modified concurrently; refresh and retry with latest version",
            status_code=409,
        )

    await db.commit()
    db.expire_all()
    refreshed = await db.scalar(select(Event).where(Event.id == event_id))
    assert refreshed is not None
    return _to_event_response(refreshed)


@router.delete("/events/{event_id}", status_code=204)
async def delete_event(
    event_id: int,
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Delete an event if owned by caller/Admin and no seats are locked or sold."""
    event = await db.scalar(select(Event).where(Event.id == event_id).with_for_update())
    if event is None:
        raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)
    ensure_owner_or_admin(event.owner_id, current_user)

    order_count = await db.scalar(
        select(func.count(Order.id)).where(Order.event_id == event_id)
    )
    active_seat_count = await db.scalar(
        select(func.count(Seat.id)).where(
            Seat.event_id == event_id,
            Seat.status != SeatStatus.AVAILABLE,
        )
    )
    if (order_count and order_count > 0) or (active_seat_count and active_seat_count > 0):
        raise AppError(
            "EVENT_HAS_ORDERS",
            "Cannot delete an event with existing orders or locked/sold seats",
            status_code=409,
        )

    await db.delete(event)
    await db.commit()
    return Response(status_code=204)


@router.post("/events/{event_id}/publish", response_model=EventResponse)
async def publish_event(
    event_id: int,
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> EventResponse:
    """Transition an event from DRAFT to PUBLISHED."""
    event = await db.scalar(select(Event).where(Event.id == event_id).with_for_update())
    if event is None:
        raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)
    ensure_owner_or_admin(event.owner_id, current_user)

    if event.status == EventStatus.PUBLISHED:
        return _to_event_response(event)

    if not event.zones:
        raise AppError("NO_ZONES", "Event must have at least one zone to publish", status_code=400)

    event.status = EventStatus.PUBLISHED
    event.version += 1
    event.updated_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(event)
    return _to_event_response(event)


@router.get("/events/{event_id}/seats", response_model=SeatListResponse)
async def list_event_seats(
    event_id: int,
    zone_code: str | None = Query(default=None),
    status: Literal["AVAILABLE", "LOCKED", "SOLD"] | None = Query(default=None),
    cursor: int | None = Query(default=None, description="Last seen seat ID"),
    limit: int = Query(default=100, ge=1, le=500),
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER, UserRole.VIEWER),
    db: AsyncSession = Depends(get_db),
) -> SeatListResponse:
    """List seats for an event using ID keyset pagination alongside authoritative last_seq."""
    event = await db.scalar(select(Event).where(Event.id == event_id))
    if event is None:
        raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)
    _ensure_event_visible(event, current_user)

    stmt = select(Seat).where(Seat.event_id == event_id)
    if zone_code:
        stmt = stmt.where(Seat.zone_code == zone_code)
    if status:
        stmt = stmt.where(Seat.status == status)
    if cursor is not None:
        stmt = stmt.where(Seat.id > cursor)

    rows = (await db.scalars(stmt.order_by(Seat.id.asc()).limit(limit + 1))).all()
    has_more = len(rows) > limit
    page = rows[:limit]
    next_cursor = page[-1].id if (has_more and page) else None

    return SeatListResponse(
        items=[
            SeatResponse(
                id=s.id,
                event_id=s.event_id,
                zone_id=s.zone_id,
                zone_code=s.zone_code,
                row_label=s.row_label,
                seat_number=s.seat_number,
                status=s.status,
            )
            for s in page
        ],
        next_cursor=next_cursor,
        last_seq=int(event.seat_event_seq),
    )


@router.get("/events/{event_id}/seat-events", response_model=list[SeatEventResponse])
async def list_seat_events(
    event_id: int,
    after_seq: int = Query(default=0, ge=0, description="Return deltas with seq > after_seq"),
    limit: int = Query(default=200, ge=1, le=1000),
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER, UserRole.VIEWER),
    db: AsyncSession = Depends(get_db),
) -> list[SeatEventResponse]:
    """Return ordered seat status deltas after a client's last known sequence number (Q4.2)."""
    event = await db.scalar(select(Event).where(Event.id == event_id))
    if event is None:
        raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)
    _ensure_event_visible(event, current_user)

    deltas = (
        await db.scalars(
            select(SeatEvent)
            .where(SeatEvent.event_id == event_id, SeatEvent.seq > after_seq)
            .order_by(SeatEvent.seq.asc())
            .limit(limit)
        )
    ).all()
    return [
        SeatEventResponse(
            seq=int(d.seq),
            event_id=d.event_id,
            order_id=d.order_id,
            status=d.status,
            seat_ids=d.seat_ids,
            created_at=d.created_at,
        )
        for d in deltas
    ]


@router.post("/events/{event_id}/seats/import", response_model=ImportJobResponse)
async def import_event_seats(
    event_id: int,
    request: Request,
    response: Response,
    file: UploadFile = File(...),
    mode: Literal["all_or_nothing", "skip_invalid"] = Form(default=ImportMode.ALL_OR_NOTHING),
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> ImportJobResponse:
    """Upload a CSV/JSON seat file for background import; deduplicated by content SHA-256."""
    event = await db.scalar(select(Event).where(Event.id == event_id))
    if event is None:
        raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)
    ensure_owner_or_admin(event.owner_id, current_user)

    if event.status != EventStatus.DRAFT:
        raise AppError(
            "EVENT_ALREADY_PUBLISHED",
            "Seats can only be imported before an event is published",
            status_code=409,
        )

    tmp_path, file_hash, file_format = await save_upload_streaming(file)

    # Idempotency check: return existing job if identical file content was already uploaded
    existing = await db.scalar(
        select(ImportJob).where(
            ImportJob.event_id == event_id,
            ImportJob.file_hash == file_hash,
        )
    )
    if existing is not None:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        response.status_code = 200
        return _to_job_response(existing)

    job = ImportJob(
        id=str(uuid.uuid4()),
        event_id=event_id,
        created_by=current_user.id,
        request_id=getattr(request.state, "request_id", ""),
        file_hash=file_hash,
        filename=file.filename or f"seats.{file_format}",
        file_format=file_format,
        mode=mode,
        status=ImportJobStatus.PENDING,
        file_path=tmp_path,
    )
    db.add(job)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        existing = await db.scalar(
            select(ImportJob).where(
                ImportJob.event_id == event_id,
                ImportJob.file_hash == file_hash,
            )
        )
        assert existing is not None
        response.status_code = 200
        return _to_job_response(existing)

    await db.refresh(job)
    response.status_code = 202
    return _to_job_response(job)


@router.get("/import-jobs/{job_id}", response_model=ImportJobResponse)
async def get_import_job(
    job_id: str,
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> ImportJobResponse:
    """Check real-time progress and counts of a background seat import job."""
    job = await db.scalar(select(ImportJob).where(ImportJob.id == job_id))
    if job is None:
        raise AppError("IMPORT_JOB_NOT_FOUND", "Import job not found", status_code=404)
    ensure_owner_or_admin(job.created_by, current_user)
    return _to_job_response(job)


@router.get("/import-jobs/{job_id}/errors", response_model=list[ImportJobErrorResponse])
async def get_import_job_errors(
    job_id: str,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    current_user: AuthenticatedUser = require_roles(UserRole.ADMIN, UserRole.USER),
    db: AsyncSession = Depends(get_db),
) -> list[ImportJobErrorResponse]:
    """Fetch row-level error report for a seat import job."""
    job = await db.scalar(select(ImportJob).where(ImportJob.id == job_id))
    if job is None:
        raise AppError("IMPORT_JOB_NOT_FOUND", "Import job not found", status_code=404)
    ensure_owner_or_admin(job.created_by, current_user)

    errors = (
        await db.scalars(
            select(ImportJobError)
            .where(ImportJobError.job_id == job_id)
            .order_by(ImportJobError.row_number.asc())
            .offset(offset)
            .limit(limit)
        )
    ).all()
    return [
        ImportJobErrorResponse(
            row_number=e.row_number,
            raw_data=e.raw_data,
            reason=e.reason,
        )
        for e in errors
    ]
