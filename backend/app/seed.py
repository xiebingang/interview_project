"""Idempotent startup seeding for default accounts and rich demo data (non-test environments)."""

from datetime import datetime, timedelta, timezone
import logging
import uuid

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.security import hash_password
from app.config import get_settings
from app.models.event import Event, EventStatus, EventZone
from app.models.monitoring import Alert, Metric1s
from app.models.order import Order, OrderItem, OrderItemStatus, OrderStatus, UserEventQuota
from app.models.seat import Seat, SeatStatus
from app.models.user import User, UserRole
from app.services.booking import calculate_service_fee
from app.services.metrics import bucket_index_for_ms, empty_histogram, quantile_from_buckets

logger = logging.getLogger("app.seed")

# Fixed PostgreSQL advisory lock keys so concurrent replicas never race during seeding
SEED_USERS_LOCK_ID = 918273645
SEED_DEMO_LOCK_ID = 918273646


async def seed_default_users(session: AsyncSession) -> None:
    """Ensure Admin, User, and Viewer test accounts exist."""
    settings = get_settings()
    await session.execute(
        text("SELECT pg_advisory_xact_lock(:lock_id)"),
        {"lock_id": SEED_USERS_LOCK_ID},
    )

    defaults = [
        (settings.seed_admin_email, settings.seed_admin_password, UserRole.ADMIN),
        (settings.seed_user_email, settings.seed_user_password, UserRole.USER),
        (settings.seed_viewer_email, settings.seed_viewer_password, UserRole.VIEWER),
    ]

    for email, password, role in defaults:
        existing = await session.scalar(select(User).where(User.email == email))
        if existing is None:
            session.add(
                User(
                    email=email,
                    password_hash=hash_password(password),
                    role=role,
                    is_active=True,
                )
            )
            logger.info("Seeded default %s account: %s", role, email)

    await session.commit()


async def seed_demo_data(session: AsyncSession) -> None:
    """Populate realistic demo events, seats, orders, and baseline metrics on a fresh DB."""
    settings = get_settings()
    await session.execute(
        text("SELECT pg_advisory_xact_lock(:lock_id)"),
        {"lock_id": SEED_DEMO_LOCK_ID},
    )

    existing_events = await session.scalar(select(func.count(Event.id)))
    if existing_events and existing_events > 0:
        await session.commit()
        return

    admin = await session.scalar(select(User).where(User.email == settings.seed_admin_email))
    regular_user = await session.scalar(select(User).where(User.email == settings.seed_user_email))
    if admin is None or regular_user is None:
        await session.commit()
        return

    # Dedicated demo fan buyer so default user@example.com keeps full 4-ticket quota on demo events
    fan = await session.scalar(select(User).where(User.email == "fan@example.com"))
    if fan is None:
        fan = User(
            email="fan@example.com",
            password_hash=hash_password("Fan1234!"),
            role=UserRole.USER,
            is_active=True,
        )
        session.add(fan)
        await session.flush()

    now = datetime.now(timezone.utc)
    open_start = now - timedelta(hours=2)
    open_end = now + timedelta(days=30)

    # Event 1: Flagship Published Concert (120 seats with mixed AVAILABLE / LOCKED / SOLD states)
    ev1 = Event(
        owner_id=regular_user.id,
        title="2026 Taipei Dome World Tour",
        description="Flagship stadium concert with live WebSocket seat map & instant booking.",
        category="music",
        venue="Taipei Dome",
        sale_start_at=open_start,
        sale_end_at=open_end,
        status=EventStatus.PUBLISHED,
        version=1,
    )
    ev1.zones = [
        EventZone(code="VIP", name="VIP Front Stage", price=5800),
        EventZone(code="A", name="Section A", price=3800),
        EventZone(code="B", name="Section B", price=1800),
    ]
    session.add(ev1)

    # Event 2: Admin-owned Tech Summit (great for testing cross-owner RBAC on edit/report)
    ev2 = Event(
        owner_id=admin.id,
        title="AI Systems Summit 2026",
        description="High-scale distributed systems & AI engineering conference.",
        category="tech",
        venue="Taipei Nangang Exhibition Center",
        sale_start_at=open_start,
        sale_end_at=open_end,
        status=EventStatus.PUBLISHED,
        version=1,
    )
    ev2.zones = [
        EventZone(code="PRO", name="Pro Pass", price=3200),
        EventZone(code="STD", name="Standard Pass", price=1800),
    ]
    session.add(ev2)

    # Event 3: Indie Live House
    ev3 = Event(
        owner_id=regular_user.id,
        title="Indie Night Live House",
        description="Intimate live music showcase.",
        category="music",
        venue="Legacy Taipei",
        sale_start_at=open_start,
        sale_end_at=open_end,
        status=EventStatus.PUBLISHED,
        version=1,
    )
    ev3.zones = [
        EventZone(code="FLOOR", name="Floor Standing", price=1200),
        EventZone(code="BALCONY", name="Balcony", price=1800),
    ]
    session.add(ev3)

    # Event 4: Draft Festival (0 seats, ready for 1-click CSV/JSON import & Publish)
    ev4 = Event(
        owner_id=regular_user.id,
        title="Summer Music Festival (Draft — Ready for Seat Import)",
        description="Draft event ready to test CSV/JSON bulk seat upload and Publish.",
        category="festival",
        venue="Dajia Riverside Park",
        sale_start_at=open_start,
        sale_end_at=open_end,
        status=EventStatus.DRAFT,
        version=1,
    )
    ev4.zones = [
        EventZone(code="VIP", name="VIP Lounge", price=4500),
        EventZone(code="A", name="Zone A", price=2200),
        EventZone(code="B", name="Zone B", price=1500),
    ]
    session.add(ev4)
    await session.flush()

    # Populate seats for Events 1, 2, 3
    ev1_seats_by_zone: dict[str, list[Seat]] = {"VIP": [], "A": [], "B": []}
    for z in ev1.zones:
        for row_lbl in ("A", "B", "C", "D"):
            for num in range(1, 11):
                s = Seat(
                    event_id=ev1.id,
                    zone_id=z.id,
                    zone_code=z.code,
                    row_label=row_lbl,
                    seat_number=str(num),
                    status=SeatStatus.AVAILABLE,
                )
                session.add(s)
                ev1_seats_by_zone[z.code].append(s)

    for z in ev2.zones:
        for row_lbl in ("A", "B", "C"):
            for num in range(1, 11):
                session.add(
                    Seat(
                        event_id=ev2.id,
                        zone_id=z.id,
                        zone_code=z.code,
                        row_label=row_lbl,
                        seat_number=str(num),
                        status=SeatStatus.AVAILABLE,
                    )
                )

    for z in ev3.zones:
        for row_lbl in ("A", "B"):
            for num in range(1, 11):
                session.add(
                    Seat(
                        event_id=ev3.id,
                        zone_id=z.id,
                        zone_code=z.code,
                        row_label=row_lbl,
                        seat_number=str(num),
                        status=SeatStatus.AVAILABLE,
                    )
                )

    await session.flush()

    # Seed realistic PAID & LOCKED orders on Event 1 (consistent with quotas & pricing invariants)
    def _create_seeded_order(
        buyer_id: int,
        target_seats: list[Seat],
        unit_price: int,
        paid: bool,
    ) -> Order:
        oid = str(uuid.uuid4())
        sub = unit_price * len(target_seats)
        fee = calculate_service_fee(sub)
        exp = now + timedelta(hours=2)
        order = Order(
            id=oid,
            user_id=buyer_id,
            event_id=ev1.id,
            subtotal=sub,
            service_fee=fee,
            total_amount=sub + fee,
            status=OrderStatus.PAID if paid else OrderStatus.PENDING_PAYMENT,
            expires_at=exp,
            paid_at=now - timedelta(minutes=12) if paid else None,
            payment_id=f"pay_seed_{oid[:8]}" if paid else None,
            created_at=now - timedelta(minutes=15),
            updated_at=now - timedelta(minutes=12),
        )
        for s in target_seats:
            s.status = SeatStatus.SOLD if paid else SeatStatus.LOCKED
            s.locked_by_order_id = oid
            s.lock_expires_at = None if paid else exp
            order.items.append(
                OrderItem(
                    event_id=ev1.id,
                    seat_id=s.id,
                    zone_code=s.zone_code,
                    row_label=s.row_label,
                    seat_number=s.seat_number,
                    price=unit_price,
                    status=OrderItemStatus.PAID if paid else OrderItemStatus.LOCKED,
                )
            )
        return order

    # 4 SOLD VIP seats (Admin) + 2 SOLD Zone A seats (Fan) + 2 LOCKED Zone B seats (Fan)
    session.add(_create_seeded_order(admin.id, ev1_seats_by_zone["VIP"][:4], 5800, paid=True))
    session.add(_create_seeded_order(fan.id, ev1_seats_by_zone["A"][:2], 3800, paid=True))
    session.add(_create_seeded_order(fan.id, ev1_seats_by_zone["B"][:2], 1800, paid=False))

    session.add(UserEventQuota(user_id=admin.id, event_id=ev1.id, active_count=4))
    session.add(UserEventQuota(user_id=fan.id, event_id=ev1.id, active_count=4))

    # Seed 15 recent baseline metrics_1s points so Admin Monitor charts render immediately
    base_ts = now.replace(microsecond=0) - timedelta(seconds=16)
    for sec_idx in range(15):
        ts = base_ts + timedelta(seconds=sec_idx)
        for replica, rps_val, lat_ms in (("api-1", 12 + (sec_idx % 5), 14.0), ("api-2", 10 + (sec_idx % 4), 18.0)):
            hist = empty_histogram()
            hist[bucket_index_for_ms(lat_ms)] = rps_val
            session.add(
                Metric1s(
                    ts_second=ts,
                    replica_id=replica,
                    request_count=rps_val,
                    error_5xx_count=0,
                    booking_attempt_count=2,
                    booking_failure_count=0,
                    payment_success_count=1,
                    payment_failure_count=0,
                    ws_connections=3,
                    latency_buckets=hist,
                    p50_ms=quantile_from_buckets(hist, 0.50),
                    p95_ms=quantile_from_buckets(hist, 0.95),
                    p99_ms=quantile_from_buckets(hist, 0.99),
                    created_at=ts,
                )
            )

    session.add(
        Alert(
            alert_type="SYSTEM_READY",
            severity="WARNING",
            message="Demo environment initialized with 4 events, 220 seats, and live telemetry.",
            details={"events_seeded": 4, "seats_seeded": 220},
            created_at=now,
        )
    )

    await session.commit()
    logger.info("Seeded 4 demo events (220 seats), sample orders, and baseline telemetry.")
