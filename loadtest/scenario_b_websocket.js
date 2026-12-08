// Scenario B: 2,000 concurrent WebSocket connections subscribed to the same event.
import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import { Counter, Rate } from 'k6/metrics';

const tokens = new SharedArray('tokens', function () {
  return JSON.parse(open('/scripts/scenario_meta.json')).tokens;
});
const metaInfo = new SharedArray('metaInfo', function () {
  const m = JSON.parse(open('/scripts/scenario_meta.json'));
  return [{ event_id: m.event_id }];
});

const wsConnected = new Counter('ws_connected_ok');
const wsMessages = new Counter('ws_messages_received');
const wsConnectErrorRate = new Rate('ws_connect_error_rate');

export const options = {
  scenarios: {
    subscribers: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: 2000 },
        { duration: '20s', target: 2000 },
        { duration: '5s', target: 0 },
      ],
      gracefulRampDown: '5s',
    },
  },
};

export default function () {
  const eventId = metaInfo[0].event_id;
  const token = tokens[(__VU - 1) % tokens.length];
  const url = `ws://nginx/ws/events/${eventId}?token=${token}`;

  const res = ws.connect(url, {}, function (socket) {
    socket.on('open', function () {
      wsConnected.add(1);
    });

    socket.on('message', function () {
      wsMessages.add(1);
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
