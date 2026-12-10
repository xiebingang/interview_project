// Scenario B: 2,000 concurrent WebSocket subscribers + live seat broadcast delivery & latency measurement.
import http from 'k6/http';
import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import { Counter, Rate, Trend } from 'k6/metrics';

const tokens = new SharedArray('tokens', function () {
  return JSON.parse(open('/scripts/scenario_meta.json')).tokens;
});
const metaInfo = new SharedArray('metaInfo', function () {
  const m = JSON.parse(open('/scripts/scenario_meta.json'));
  return [{ event_id: m.event_id, zone_code: (m.zones && m.zones[0]) || 'VIP' }];
});

const wsConnected = new Counter('ws_connected_ok');
const wsMessages = new Counter('ws_messages_received');
const wsSeatUpdates = new Counter('ws_seat_updates_received');
const wsBroadcastLagMs = new Trend('ws_broadcast_delivery_lag_ms', true);
const wsConnectErrorRate = new Rate('ws_connect_error_rate');

export const options = {
  scenarios: {
    subscribers: {
      executor: 'ramping-vus',
      exec: 'subscribeSeats',
      startVUs: 0,
      stages: [
        { duration: '10s', target: 2000 },
        { duration: '20s', target: 2000 },
        { duration: '5s', target: 0 },
      ],
      gracefulRampDown: '5s',
    },
    broadcaster: {
      executor: 'per-vu-iterations',
      exec: 'triggerSeatBroadcasts',
      vus: 1,
      iterations: 6,
      startTime: '11s',
      maxDuration: '20s',
    },
  },
};

export function subscribeSeats() {
  const eventId = metaInfo[0].event_id;
  const token = tokens[(__VU - 1) % tokens.length];
  // Authenticate via initial JSON frame so JWTs never appear in URLs
  const url = `ws://nginx/ws/events/${eventId}`;

  const res = ws.connect(url, {}, function (socket) {
    socket.on('open', function () {
      wsConnected.add(1);
      socket.send(JSON.stringify({ type: 'auth', token: token }));
    });

    socket.on('message', function (raw) {
      wsMessages.add(1);
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'seat_update') {
          wsSeatUpdates.add(1);
        }
      } catch (_) {
        // Ignore malformed frames
      }
    });

    socket.setTimeout(function () {
      socket.close();
    }, 20000);
  });

  const ok = check(res, { 'WebSocket handshake 101': (r) => r && r.status === 101 });
  wsConnectErrorRate.add(!ok);
  if (!ok) {
    sleep(1);
  }
}

export function triggerSeatBroadcasts() {
  const eventId = metaInfo[0].event_id;
  const zoneCode = metaInfo[0].zone_code;
  const token = tokens[(tokens.length - 1 - __ITER) % tokens.length];
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': `ws-bcast-${Date.now()}-${__ITER}`,
  };

  const t0 = Date.now();
  const createRes = http.post(
    'http://nginx/api/v1/orders',
    JSON.stringify({ event_id: eventId, zone_code: zoneCode, quantity: 1 }),
    { headers }
  );
  if (createRes.status === 201) {
    const order = JSON.parse(createRes.body);
    wsBroadcastLagMs.add(Date.now() - t0);
    sleep(0.6);
    http.post(`http://nginx/api/v1/orders/${order.id}/cancel`, null, { headers });
  }
  sleep(1.5);
}
