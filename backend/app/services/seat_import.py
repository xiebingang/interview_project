"""High-speed bulk seat import service using PostgreSQL COPY and staging-table validation."""

import csv
from datetime import datetime, timezone
import hashlib
import json
import logging
import os
from pathlib import Path
import uuid

from fastapi import UploadFile
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.errors import AppError
from app.logging_stream import emit_log_event
from app.models.import_job import ImportJob, ImportJobStatus, ImportMode
from app.models.user import User

logger = logging.getLogger("app.services.seat_import")

UPLOAD_CHUNK_SIZE = 64 * 1024  # 64KB streaming chunks


async def save_upload_streaming(upload: UploadFile) -> tuple[str, str, str]:
    """Stream uploaded file to disk, enforce 20MB limit, and return (path, sha256, format)."""
    settings = get_settings()
    filename = upload.filename or "seats.csv"
    ext = Path(filename).suffix.lower()
    if ext == ".csv":
        file_format = "csv"
    elif ext == ".json":
        file_format = "json"
    else:
        raise AppError(
            "UNSUPPORTED_FORMAT",
            "Only .csv and .json files are supported",
            status_code=400,
        )

    os.makedirs(settings.import_upload_dir, exist_ok=True)
    tmp_path = os.path.join(settings.import_upload_dir, f"{uuid.uuid4().hex}{ext}")
    hasher = hashlib.sha256()
    total_bytes = 0

    try:
        with open(tmp_path, "wb") as out:
            while True:
                chunk = await upload.read(UPLOAD_CHUNK_SIZE)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > settings.import_max_file_bytes:
                    raise AppError(
                        "FILE_TOO_LARGE",
                        f"File exceeds maximum size of {settings.import_max_file_bytes} bytes",
                        status_code=413,
                    )
                hasher.update(chunk)
                out.write(chunk)
    except Exception:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise

    if total_bytes == 0:
        os.remove(tmp_path)
        raise AppError("EMPTY_FILE", "Uploaded file is empty", status_code=400)

    return tmp_path, hasher.hexdigest(), file_format


def _parse_seat_file(
    file_path: str, file_format: str, max_rows: int
) -> tuple[list[tuple[int, str, str, str]], list[tuple[int, str, str]], int]:
    """Parse CSV or JSON into (copy_records, format_errors, total_rows)."""
    copy_records: list[tuple[int, str, str, str]] = []
    format_errors: list[tuple[int, str, str]] = []
    total_rows = 0

    if file_format == "csv":
        with open(file_path, "r", encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            expected = {"zone_code", "row_label", "seat_number"}
            if not reader.fieldnames or not expected.issubset(set(reader.fieldnames)):
                raise ValueError("CSV must contain headers: zone_code,row_label,seat_number")
            for idx, row in enumerate(reader, start=1):
                total_rows += 1
                if total_rows > max_rows:
                    raise ValueError(f"Row count exceeds maximum limit of {max_rows}")
                zc = (row.get("zone_code") or "").strip()
                rl = (row.get("row_label") or "").strip()
                sn = (row.get("seat_number") or "").strip()
                if not zc or not rl or not sn:
                    format_errors.append(
                        (idx, json.dumps(row, ensure_ascii=False), "Missing required seat field")
                    )
                else:
                    copy_records.append((idx, zc, rl, sn))
    else:
        with open(file_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, list):
            raise ValueError("JSON seat import must be a top-level array of objects")
        if len(data) > max_rows:
            raise ValueError(f"Row count exceeds maximum limit of {max_rows}")
        for idx, item in enumerate(data, start=1):
            total_rows += 1
            if not isinstance(item, dict):
                format_errors.append((idx, str(item), "Row must be a JSON object"))
                continue
            zc = str(item.get("zone_code") or "").strip()
            rl = str(item.get("row_label") or "").strip()
            sn = str(item.get("seat_number") or "").strip()
            if not zc or not rl or not sn:
                format_errors.append(
                    (idx, json.dumps(item, ensure_ascii=False), "Missing required seat field")
                )
            else:
                copy_records.append((idx, zc, rl, sn))

    return copy_records, format_errors, total_rows


async def _is_creator_active(session: AsyncSession, user_id: int) -> bool:
    """Check whether the user who initiated the import is still active (Q5.2)."""
    active = await session.scalar(select(User.is_active).where(User.id == user_id))
    return bool(active)


async def process_import_job(session: AsyncSession, job_id: str) -> ImportJob | None:
    """Execute a single PENDING import job using PostgreSQL COPY and staging validation."""
    settings = get_settings()
    job = await session.scalar(
        select(ImportJob)
        .where(ImportJob.id == job_id, ImportJob.status == ImportJobStatus.PENDING)
        .with_for_update(skip_locked=True)
    )
    if job is None:
        return None

    # Q5.2 check #1: Abort immediately if creator was deactivated before job start
    if not await _is_creator_active(session, job.created_by):
        job.status = ImportJobStatus.CANCELLED
        job.error_message = "Import cancelled because creator account is inactive"
        job.updated_at = datetime.now(timezone.utc)
        await session.commit()
        await emit_log_event(
            request_id=job.request_id or job.id,
            parent_request_id=job.request_id,
            job_id=job.id,
            service_name="worker",
            message=f"Import job {job.id} cancelled: creator {job.created_by} inactive",
        )
        return job

    job.status = ImportJobStatus.PROCESSING
    job.updated_at = datetime.now(timezone.utc)
    await session.commit()

    try:
        copy_records, format_errors, total_rows = _parse_seat_file(
            job.file_path, job.file_format, settings.import_max_rows
        )
    except Exception as exc:
        job.status = ImportJobStatus.FAILED
        job.error_message = str(exc)
        job.updated_at = datetime.now(timezone.utc)
        await session.commit()
        return job

    job.total_rows = total_rows
    job.processed_rows = total_rows // 2
    job.updated_at = datetime.now(timezone.utc)
    await session.commit()

    # Run staging COPY, set-based validation, and final insert inside one transaction
    conn = await session.connection()
    raw_sa = await conn.get_raw_connection()
    asyncpg_conn = raw_sa.driver_connection

    await session.execute(
        text(
            """
            CREATE TEMP TABLE staging_seats (
                row_num INTEGER NOT NULL,
                zone_code TEXT NOT NULL,
                row_label TEXT NOT NULL,
                seat_number TEXT NOT NULL
            ) ON COMMIT DROP
            """
        )
    )

    if copy_records:
        await asyncpg_conn.copy_records_to_table(
            "staging_seats",
            records=copy_records,
            columns=["row_num", "zone_code", "row_label", "seat_number"],
        )

    # Single set-based query classifies all invalid rows (unknown zone, in-file dup, DB dup)
    validation_sql = text(
        """
        WITH ranked AS (
            SELECT
                st.row_num,
                st.zone_code,
                st.row_label,
                st.seat_number,
                ez.id AS zone_id,
                ROW_NUMBER() OVER (
                    PARTITION BY st.zone_code, st.row_label, st.seat_number
                    ORDER BY st.row_num
                ) AS dup_rank,
                EXISTS (
                    SELECT 1 FROM seats s
                    WHERE s.event_id = :event_id
                      AND s.zone_code = st.zone_code
                      AND s.row_label = st.row_label
                      AND s.seat_number = st.seat_number
                ) AS exists_in_db
            FROM staging_seats st
            LEFT JOIN event_zones ez
              ON ez.event_id = :event_id AND ez.code = st.zone_code
        )
        SELECT
            row_num,
            zone_code,
            row_label,
            seat_number,
            CASE
                WHEN zone_id IS NULL THEN 'Unknown zone_code for this event'
                WHEN dup_rank > 1 THEN 'Duplicate seat within import file'
                WHEN exists_in_db THEN 'Seat already exists for this event'
            END AS reason
        FROM ranked
        WHERE zone_id IS NULL OR dup_rank > 1 OR exists_in_db
        ORDER BY row_num ASC
        """
    )
    sql_error_rows = (await session.execute(validation_sql, {"event_id": job.event_id})).all()

    all_error_records: list[tuple[str, int, str, str]] = [
        (job.id, row_num, raw_data, reason) for row_num, raw_data, reason in format_errors
    ]
    for r in sql_error_rows:
        raw_str = f"{r.zone_code},{r.row_label},{r.seat_number}"
        all_error_records.append((job.id, int(r.row_num), raw_str, str(r.reason)))

    # Q5.2 check #2: Re-verify creator is still active before mutating seat inventory
    if not await _is_creator_active(session, job.created_by):
        await session.rollback()
        job = await session.scalar(select(ImportJob).where(ImportJob.id == job_id))
        if job is not None:
            job.status = ImportJobStatus.CANCELLED
            job.error_message = "Import cancelled because creator was deactivated mid-flight"
            job.updated_at = datetime.now(timezone.utc)
            await session.commit()
        return job

    inserted_count = 0
    if job.mode == ImportMode.ALL_OR_NOTHING and all_error_records:
        # Reject entire batch, but persist row-level error report for inspection
        final_status = ImportJobStatus.FAILED
        job.error_message = f"Aborted in all_or_nothing mode due to {len(all_error_records)} invalid row(s)"
    else:
        insert_sql = text(
            """
            WITH ranked AS (
                SELECT
                    st.zone_code,
                    st.row_label,
                    st.seat_number,
                    ez.id AS zone_id,
                    ROW_NUMBER() OVER (
                        PARTITION BY st.zone_code, st.row_label, st.seat_number
                        ORDER BY st.row_num
                    ) AS dup_rank
                FROM staging_seats st
                JOIN event_zones ez
                  ON ez.event_id = :event_id AND ez.code = st.zone_code
            )
            INSERT INTO seats (event_id, zone_id, zone_code, row_label, seat_number, status)
            SELECT :event_id, zone_id, zone_code, row_label, seat_number, 'AVAILABLE'
            FROM ranked
            WHERE dup_rank = 1
            ON CONFLICT (event_id, zone_code, row_label, seat_number) DO NOTHING
            """
        )
        res = await session.execute(insert_sql, {"event_id": job.event_id})
        inserted_count = res.rowcount or 0
        final_status = ImportJobStatus.COMPLETED

    if all_error_records:
        await asyncpg_conn.copy_records_to_table(
            "import_job_errors",
            records=all_error_records,
            columns=["job_id", "row_number", "raw_data", "reason"],
        )

    job.status = final_status
    job.processed_rows = total_rows
    job.success_count = inserted_count
    job.error_count = len(all_error_records)
    job.updated_at = datetime.now(timezone.utc)
    await session.commit()

    # Clean up temporary upload file once processed
    if os.path.exists(job.file_path):
        try:
            os.remove(job.file_path)
        except OSError:
            pass

    await emit_log_event(
        request_id=job.request_id or job.id,
        parent_request_id=job.request_id,
        job_id=job.id,
        service_name="worker",
        message=(
            f"Import job {job.id} finished status={job.status} "
            f"success={inserted_count} errors={len(all_error_records)}"
        ),
    )
    return job


async def process_pending_imports_once(session: AsyncSession) -> int:
    """Pick up and process pending import jobs in FIFO order."""
    job_ids = (
        await session.scalars(
            select(ImportJob.id)
            .where(ImportJob.status == ImportJobStatus.PENDING)
            .order_by(ImportJob.created_at.asc())
            .limit(5)
        )
    ).all()
    processed = 0
    for jid in job_ids:
        res = await process_import_job(session, jid)
        if res is not None:
            processed += 1
    return processed
