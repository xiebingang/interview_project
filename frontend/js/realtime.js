/** Resilient WebSocket manager: JSON-frame auth only (zero JWT in URL), exponential backoff, rAF batching. */

import { getToken } from './api.js';

export class ManagedWebSocket {
  /**
   * @param {Object} opts
   * @param {() => string} opts.buildUrl - Returns relative WS path (never include JWT in query string).
   * @param {(msg: Object) => void} opts.onMessage - Handler for parsed JSON frames.
   * @param {(state: string, detail?: string) => void} opts.onStatus - Live connection status callback.
   * @param {() => void} opts.onAuthRevoked - Called when server closes with 4001.
   */
  constructor({ buildUrl, onMessage, onStatus, onAuthRevoked }) {
    this.buildUrl = buildUrl;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onAuthRevoked = onAuthRevoked;
    this.ws = null;
    this.closedManually = false;
    this.attempt = 0;
    this.reconnectTimer = null;
  }

  connect() {
    if (this.closedManually) return;
    const token = getToken();
    if (!token) return;

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}${this.buildUrl()}`;
    this.onStatus('connecting', 'Connecting...');

    this.ws = new WebSocket(url);

    this.ws.onopen = () => {
      this.attempt = 0;
      // Authenticate exclusively via initial JSON frame so JWTs never appear in URLs or proxy logs
      this.ws.send(JSON.stringify({ type: 'auth', token }));
      this.onStatus('live', 'Live');
    };

    this.ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        this.onMessage(msg);
      } catch {
        // Ignore malformed non-JSON frames
      }
    };

    this.ws.onclose = (ev) => {
      if (this.closedManually) return;
      if (ev.code === 4001) {
        this.onStatus('revoked', 'Session revoked');
        if (this.onAuthRevoked) this.onAuthRevoked();
        return;
      }
      const isSlow = ev.code === 4000;
      this.scheduleReconnect(isSlow ? 'Re-syncing live seats...' : 'Reconnecting...');
    };

    this.ws.onerror = () => {
      // onclose will trigger exponential backoff reconnect
    };
  }

  scheduleReconnect(label) {
    if (this.closedManually) return;
    const baseMs = Math.min(15000, 1000 * Math.pow(2, this.attempt));
    const jitter = baseMs * (0.8 + Math.random() * 0.4);
    this.attempt += 1;
    this.onStatus('resyncing', `${label} (${(jitter / 1000).toFixed(1)}s)`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), jitter);
  }

  close() {
    this.closedManually = true;
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close(1000);
      this.ws = null;
    }
  }
}

/** Batch rapid WebSocket DOM mutations into a single requestAnimationFrame tick. */
export function createRafBatcher(flushFn) {
  let pending = [];
  let scheduled = false;

  return {
    push(item) {
      pending.push(item);
      if (!scheduled) {
        scheduled = true;
        requestAnimationFrame(() => {
          const batch = pending;
          pending = [];
          scheduled = false;
          flushFn(batch);
        });
      }
    },
    clear() {
      pending = [];
      scheduled = false;
    },
  };
}
