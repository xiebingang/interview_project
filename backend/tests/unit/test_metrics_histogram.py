"""Unit tests for additive 19-bucket latency histograms and anomaly alert detection (Q6)."""

import pytest

from app.services.metrics import (
    MetricsCollector,
    bucket_index_for_ms,
    detect_anomalies_for_point,
    empty_histogram,
    quantile_from_buckets,
    sum_histograms,
)

pytestmark = pytest.mark.phase4


def test_additive_histogram_prevents_asymmetric_replica_p99_distortion() -> None:
    """1,000 fast requests on api-1 + 1 slow outlier on api-2 yields true ~10ms system p99, not 800ms."""
    h_api1 = empty_histogram()
    # 1,000 requests in (5ms, 10ms] bucket
    for _ in range(1000):
        h_api1[bucket_index_for_ms(8.0)] += 1

    h_api2 = empty_histogram()
    # 1 slow outlier in (600ms, 1000ms] bucket
    h_api2[bucket_index_for_ms(800.0)] += 1

    # Single-replica p99 on api-2 alone would be > 600ms, but merged system p99 must stay <= 10ms
    assert quantile_from_buckets(h_api2, 0.99) > 600.0
    merged = sum_histograms([h_api1, h_api2])
    system_p99 = quantile_from_buckets(merged, 0.99)
    assert 5.0 < system_p99 <= 10.0


def test_anomaly_detector_catches_silent_http_200_payment_failures_and_outbox_lag() -> None:
    """Detector flags downstream payment failures and outbox lag even when HTTP 5xx is 0%."""
    healthy_http_but_broken_payments = {
        "rps": 50,
        "error_rate": 0.0,
        "p99_ms": 15.0,
        "booking_attempt_count": 20,
        "booking_failure_rate": 0.1,
        "payment_success_count": 1,
        "payment_failure_count": 5,
        "payment_failure_rate": round(5 / 6, 4),
    }
    alerts = detect_anomalies_for_point(
        healthy_http_but_broken_payments, outbox_lag_seconds=8.5
    )
    types = {a["alert_type"] for a in alerts}
    assert "PAYMENT_FAILURE_SPIKE" in types
    assert "OUTBOX_LAG_HIGH" in types
    assert "HIGH_5XX_ERROR_RATE" not in types
