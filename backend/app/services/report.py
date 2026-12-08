"""Constant-memory streaming Excel report generator for up to 500k+ orders under 512MB RAM."""

import asyncio
from datetime import datetime
import os
import tempfile
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
import xlsxwriter

from app.errors import AppError

# Bound concurrent heavy exports per 512MB replica to prevent CPU/disk/memory contention
_export_semaphore = asyncio.Semaphore(2)
BATCH_SIZE = 5000


def parse_timezone(tz_name: str) -> ZoneInfo:
    """Validate and return a ZoneInfo instance or raise 400 AppError."""
    try:
        return ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, KeyError, ValueError) as exc:
        raise AppError(
            "INVALID_TIMEZONE",
            f"Unsupported timezone: {tz_name}",
            status_code=400,
        ) from exc


def _fmt_dt(dt: datetime | None, tz: ZoneInfo) -> str:
    """Format a timezone-aware datetime in the target timezone."""
    if dt is None:
        return ""
    return dt.astimezone(tz).strftime("%Y-%m-%d %H:%M:%S")


def _init_workbook(
    tmp_path: str,
    tz_name: str,
    tz: ZoneInfo,
    event_row,
    seat_agg,
    order_agg,
    zone_rows,
):
    """Create constant-memory XlsxWriter workbook and populate Summary and Zone Summary sheets."""
    wb = xlsxwriter.Workbook(tmp_path, {"constant_memory": True})
    bold = wb.add_format({"bold": True})

    # Sheet 1: Summary
    ws_sum = wb.add_worksheet("Summary")
    summary_pairs = [
        ("Event ID", int(event_row.id), True),
        ("Title", str(event_row.title), False),
        ("Category", str(event_row.category), False),
        ("Venue", str(event_row.venue), False),
        ("Status", str(event_row.status), False),
        ("Report Timezone", tz_name, False),
        (f"Sale Start ({tz_name})", _fmt_dt(event_row.sale_start_at, tz), False),
        (f"Sale End ({tz_name})", _fmt_dt(event_row.sale_end_at, tz), False),
        ("Total Seats", int(seat_agg.total_seats or 0), True),
        ("Available Seats", int(seat_agg.available_seats or 0), True),
        ("Locked Seats", int(seat_agg.locked_seats or 0), True),
        ("Sold Seats", int(seat_agg.sold_seats or 0), True),
        ("Total Orders", int(order_agg.total_orders or 0), True),
        ("Paid Orders", int(order_agg.paid_orders or 0), True),
        ("Paid Subtotal", int(order_agg.paid_subtotal or 0), True),
        ("Paid Service Fee", int(order_agg.paid_service_fee or 0), True),
        ("Paid Gross Revenue", int(order_agg.paid_total_amount or 0), True),
    ]
    ws_sum.write_string(0, 0, "Metric", bold)
    ws_sum.write_string(0, 1, f"Value (Timezone: {tz_name})", bold)
    for r_idx, (label, val, is_num) in enumerate(summary_pairs, start=1):
        ws_sum.write_string(r_idx, 0, label)
        if is_num:
            ws_sum.write_number(r_idx, 1, int(val))
        else:
            ws_sum.write_string(r_idx, 1, str(val))

    # Sheet 2: Zone Summary
    ws_zone = wb.add_worksheet("Zone Summary")
    zone_headers = [
        "Zone Code",
        "Zone Name",
        "Unit Price",
        "Capacity",
        "Available",
        "Locked",
        "Sold",
        "Paid Tickets",
        "Paid Revenue",
    ]
    for c_idx, h in enumerate(zone_headers):
        ws_zone.write_string(0, c_idx, h, bold)

    for r_idx, z in enumerate(zone_rows, start=1):
        ws_zone.write_string(r_idx, 0, str(z.code))
        ws_zone.write_string(r_idx, 1, str(z.name))
        ws_zone.write_number(r_idx, 2, int(z.price))
        ws_zone.write_number(r_idx, 3, int(z.capacity or 0))
        ws_zone.write_number(r_idx, 4, int(z.available or 0))
        ws_zone.write_number(r_idx, 5, int(z.locked or 0))
        ws_zone.write_number(r_idx, 6, int(z.sold or 0))
        ws_zone.write_number(r_idx, 7, int(z.paid_tickets or 0))
        ws_zone.write_number(r_idx, 8, int(z.paid_revenue or 0))

    # Sheet 3: Order Details (header row)
    ws_orders = wb.add_worksheet("Order Details")
    order_headers = [
        "Order ID",
        "Buyer User ID",
        "Status",
        "Ticket Count",
        "Seats",
        "Subtotal",
        "Service Fee",
        "Total Amount",
        f"Created At ({tz_name})",
        f"Paid At ({tz_name})",
    ]
    for c_idx, h in enumerate(order_headers):
        ws_orders.write_string(0, c_idx, h, bold)

    return wb, ws_orders


def _write_order_chunk(
    ws_orders,
    start_row: int,
    order_rows,
    items_by_order: dict[str, tuple[int, str]],
    tz: ZoneInfo,
) -> int:
    """Write a chunk of orders to Sheet 3 using explicit numeric types for monetary columns."""
    row_idx = start_row
    for o in order_rows:
        oid = str(o.id)
        t_count, seat_labels = items_by_order.get(oid, (0, ""))
        ws_orders.write_string(row_idx, 0, oid)
        ws_orders.write_number(row_idx, 1, int(o.user_id))
        ws_orders.write_string(row_idx, 2, str(o.status))
        ws_orders.write_number(row_idx, 3, int(t_count))
        ws_orders.write_string(row_idx, 4, seat_labels)
        ws_orders.write_number(row_idx, 5, int(o.subtotal))
        ws_orders.write_number(row_idx, 6, int(o.service_fee))
        ws_orders.write_number(row_idx, 7, int(o.total_amount))
        ws_orders.write_string(row_idx, 8, _fmt_dt(o.created_at, tz))
        ws_orders.write_string(row_idx, 9, _fmt_dt(o.paid_at, tz))
        row_idx += 1
    return row_idx


async def generate_event_report_xlsx(
    db: AsyncSession,
    *,
    event_id: int,
    tz_name: str,
) -> str:
    """Generate a consistent 3-sheet Excel file on disk under REPEATABLE READ isolation."""
    tz = parse_timezone(tz_name)

    async with _export_semaphore:
        fd, tmp_path = tempfile.mkstemp(prefix=f"report_ev{event_id}_", suffix=".xlsx")
        os.close(fd)

        try:
            # Ensure cross-sheet snapshot consistency without blocking live bookings
            await db.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))

            event_row = (
                await db.execute(
                    text(
                        "SELECT id, owner_id, title, category, venue, status, "
                        "sale_start_at, sale_end_at FROM events WHERE id = :eid"
                    ),
                    {"eid": event_id},
                )
            ).first()
            if event_row is None:
                raise AppError("EVENT_NOT_FOUND", "Event not found", status_code=404)

            seat_agg = (
                await db.execute(
                    text(
                        """
                        SELECT
                            COUNT(*) AS total_seats,
                            COUNT(*) FILTER (WHERE status = 'AVAILABLE') AS available_seats,
                            COUNT(*) FILTER (WHERE status = 'LOCKED') AS locked_seats,
                            COUNT(*) FILTER (WHERE status = 'SOLD') AS sold_seats
                        FROM seats
                        WHERE event_id = :eid
                        """
                    ),
                    {"eid": event_id},
                )
            ).one()

            order_agg = (
                await db.execute(
                    text(
                        """
                        SELECT
                            COUNT(*) AS total_orders,
                            COUNT(*) FILTER (WHERE status = 'PAID') AS paid_orders,
                            COALESCE(SUM(subtotal) FILTER (WHERE status = 'PAID'), 0) AS paid_subtotal,
                            COALESCE(SUM(service_fee) FILTER (WHERE status = 'PAID'), 0) AS paid_service_fee,
                            COALESCE(SUM(total_amount) FILTER (WHERE status = 'PAID'), 0) AS paid_total_amount
                        FROM orders
                        WHERE event_id = :eid
                        """
                    ),
                    {"eid": event_id},
                )
            ).one()

            zone_rows = (
                await db.execute(
                    text(
                        """
                        WITH seat_counts AS (
                            SELECT
                                zone_id,
                                COUNT(*) AS capacity,
                                COUNT(*) FILTER (WHERE status = 'AVAILABLE') AS available,
                                COUNT(*) FILTER (WHERE status = 'LOCKED') AS locked,
                                COUNT(*) FILTER (WHERE status = 'SOLD') AS sold
                            FROM seats
                            WHERE event_id = :eid
                            GROUP BY zone_id
                        ),
                        paid_items AS (
                            SELECT
                                zone_code,
                                COUNT(*) AS paid_tickets,
                                COALESCE(SUM(price), 0) AS paid_revenue
                            FROM order_items
                            WHERE event_id = :eid AND status = 'PAID'
                            GROUP BY zone_code
                        )
                        SELECT
                            ez.code,
                            ez.name,
                            ez.price,
                            COALESCE(sc.capacity, 0) AS capacity,
                            COALESCE(sc.available, 0) AS available,
                            COALESCE(sc.locked, 0) AS locked,
                            COALESCE(sc.sold, 0) AS sold,
                            COALESCE(pi.paid_tickets, 0) AS paid_tickets,
                            COALESCE(pi.paid_revenue, 0) AS paid_revenue
                        FROM event_zones ez
                        LEFT JOIN seat_counts sc ON sc.zone_id = ez.id
                        LEFT JOIN paid_items pi ON pi.zone_code = ez.code
                        WHERE ez.event_id = :eid
                        ORDER BY ez.id ASC
                        """
                    ),
                    {"eid": event_id},
                )
            ).all()

            wb, ws_orders = await asyncio.to_thread(
                _init_workbook,
                tmp_path,
                tz_name,
                tz,
                event_row,
                seat_agg,
                order_agg,
                zone_rows,
            )

            # Stream Sheet 3 in 5,000-order keyset batches using ix_orders_event_id_id
            last_id = ""
            current_row = 1
            order_batch_sql = text(
                """
                SELECT id, user_id, status, subtotal, service_fee, total_amount, created_at, paid_at
                FROM orders
                WHERE event_id = :eid AND id > :last_id
                ORDER BY id ASC
                LIMIT :lim
                """
            )
            items_batch_sql = text(
                """
                SELECT
                    order_id,
                    COUNT(*) AS cnt,
                    STRING_AGG(zone_code || '-' || row_label || '-' || seat_number, ', ' ORDER BY seat_id) AS labels
                FROM order_items
                WHERE order_id = ANY(:oids)
                GROUP BY order_id
                """
            )

            while True:
                batch = (
                    await db.execute(
                        order_batch_sql,
                        {"eid": event_id, "last_id": last_id, "lim": BATCH_SIZE},
                    )
                ).all()
                if not batch:
                    break

                batch_ids = [str(r.id) for r in batch]
                item_rows = (
                    await db.execute(items_batch_sql, {"oids": batch_ids})
                ).all()
                items_map = {str(ir.order_id): (int(ir.cnt), str(ir.labels or "")) for ir in item_rows}

                current_row = await asyncio.to_thread(
                    _write_order_chunk,
                    ws_orders,
                    current_row,
                    batch,
                    items_map,
                    tz,
                )
                last_id = batch_ids[-1]

            await asyncio.to_thread(wb.close)
            await db.rollback()
            return tmp_path
        except Exception:
            await db.rollback()
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
            raise
