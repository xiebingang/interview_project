"""Unit tests for 5% service fee calculation with ROUND_HALF_UP."""

import pytest

from app.services.booking import calculate_service_fee

pytestmark = pytest.mark.phase3


@pytest.mark.parametrize(
    ("subtotal", "expected_fee"),
    [
        (0, 0),
        (100, 5),
        (1000, 50),
        # 10 * 0.05 = 0.5 -> rounds half-up to 1
        (10, 1),
        # 30 * 0.05 = 1.5 -> rounds half-up to 2 (banker's rounding would give 2; 50*0.05=2.5 -> 3)
        (50, 3),
        # 199 * 0.05 = 9.95 -> 10
        (199, 10),
        # 101 * 0.05 = 5.05 -> 5
        (101, 5),
        (5800, 290),
    ],
)
def test_service_fee_rounding(subtotal: int, expected_fee: int) -> None:
    """5% service fee rounds half-up to nearest integer currency unit."""
    assert calculate_service_fee(subtotal) == expected_fee
