// Scenario A: 10,000 seats, 3,000 virtual users continuously booking for 60 seconds.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import { Counter, Rate, Trend } from 'k6/metrics';

// SharedArray loads tokens & metadata ONCE across all 3,000 VUs (prevents 3,000x JS heap cloning)
const tokens = new SharedArray('tokens', function () {
  return JSON.parse(open('/scripts/scenario_meta.json')).tokens;
});
const hotSeats = new SharedArray('hotSeats', function () {
  return JSON.parse(open('/scripts/scenario_meta.json')).hot_seat_ids;
});
const metaInfo = new SharedArray('metaInfo', function () {
  const m = JSON.parse(open('/scripts/scenario_meta.json'));
  return [{ event_id: m.event_id, zones: m.zones }];
});

const ordersCreated = new Counter('orders_created_201');
const businessConflicts = new Counter('business_conflicts_409');
const systemErrorRate = new Rate('system_5xx_or_timeout_rate');
const bookingLatency = new Trend('booking_latency_ms', true);

export const options = {
  // Discard response bodies to keep k6 client RAM low inside 2 GiB Docker VM at 3,000 VUs
  discardResponseBodies: true,
  scenarios: {
    flash_sale: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '5s', target: 3000 },
        { duration: '55s', target: 3000 },
      ],
      gracefulRampDown: '5s',
    },
  },
};

export default function () {
  const info = metaInfo[0];
  const token = tokens[(__VU - 1) % tokens.length];
  const idemKey = `k6-${__VU}-${__ITER}`;
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'Idempotency-Key': idemKey,
  };

  // Mix 80% zone auto-allocation (SKIP LOCKED) and 20% hot specific-seat contention (FOR UPDATE)
  let payload;
  if (__ITER % 5 === 0) {
    const seatId = hotSeats[(__VU + __ITER) % hotSeats.length];
    payload = JSON.stringify({ event_id: info.event_id, seat_ids: [seatId] });
  } else {
    const zone = info.zones[(__VU + __ITER) % info.zones.length];
    payload = JSON.stringify({ event_id: info.event_id, zone_code: zone, quantity: 1 });
  }

  const res = http.post('http://nginx/api/v1/orders', payload, { headers, timeout: '15s' });
  bookingLatency.add(res.timings.duration);

  const isSysErr = res.status === 0 || res.status >= 500;
  systemErrorRate.add(isSysErr);

  if (res.status === 201) {
    ordersCreated.add(1);
  } else if (res.status === 409) {
    businessConflicts.add(1);
  }

  check(res, {
    'status is 201 or expected 409': (r) => r.status === 201 || r.status === 409,
  });

  sleep(1);
}
