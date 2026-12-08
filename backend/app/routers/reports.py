"""Sales Excel report download endpoint enforcing Section 4 RBAC & ownership rules."""

import os

from fastapi import APIRouter, Depends, Query
from fastapi.responses import FileResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from app.auth.dependencies import AuthenticatedUser, require_roles
from app.db import async_session_factory, get_db
from app.errors import AppError
from app.models.event import Event
from app.models.user import UserRole
from app.services.report import generate_event_report_xlsx

router = APIRouter(prefix="/api/v1", tags=["reports"])


def _cleanup_file(path: str) -> None:
    if os.path.exists(path):
        try:
            os.remove(path)
        except OSError:
            pass


@router.get("/events/{event_id}/report.xlsx")
async def download_event_report(
    event_id: int,
    tz: str = Query(default="Asia/Taipei", description="IANA timezone name, e.g. Asia/Taipei"),
    current_user: AuthenticatedUser = require_roles(
        UserRole.ADMIN, UserRole.USER, UserRole.VIEWER
    ),
    db: AsyncSession = Depends(get_db),
) -> FileResponse:
    """Stream an event's sales Excel report; Users may only export events they created."""
    event = await db.scalar(select(Event).where(Event.id == event_id))
    if event is None:
        raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)

    # Section 4 rule: Admin & Viewer can view all reports; User can only view own event's report
    if current_user.role == UserRole.USER and event.owner_id != current_user.id:
        raise AppError("FORBIDDEN", "Users can only download reports for their own events", status_code=403)

    # Open a fresh session so SET TRANSACTION ISOLATION LEVEL runs as the first statement
    async with async_session_factory() as report_session:
        tmp_path = await generate_event_report_xlsx(
            report_session,
            event_id=event_id,
            tz_name=tz,
        )

    return FileResponse(
        path=tmp_path,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename=f"event_{event_id}_sales_report.xlsx",
        background=BackgroundTask(_cleanup_file, tmp_path),
    )
