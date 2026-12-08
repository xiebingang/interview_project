/** Admin Operations pages: Monitoring, Alerts, Distributed Request Tracer, and User Management. */

import { apiRequest, getRecentRequestIds } from '../api.js';
import { getUser, isAdmin } from '../auth.js';
import { ManagedWebSocket } from '../realtime.js';
import {
  renderAppShell,
  renderAccessDenied,
  badgeHtml,
  showToast,
  openModal,
  closeModal,
  withButtonLoading,
  showSessionExpiredModal,
} from '../ui.js';
import { escapeHtml, formatDateTime, formatRelativeTime } from '../utils.js';

const ACK_STORAGE_KEY = 'ft_ack_alerts';

/** Load locally acknowledged alert IDs from localStorage. */
function getAckSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem(ACK_STORAGE_KEY) || '[]'));
  } catch {
    return new Set();
  }
}

function saveAckSet(set) {
  try {
    localStorage.setItem(ACK_STORAGE_KEY, JSON.stringify(Array.from(set).slice(-200)));
  } catch {
    // Ignore storage quota errors
  }
}

/** Check for recent (<5 min) unacknowledged CRITICAL alerts to display a top banner on Admin pages. */
async function fetchAdminAlertBanner() {
  const res = await apiRequest('/api/v1/monitoring/alerts?limit=15', { suppressAuthModal: true });
  if (!res.ok) return '';
  const acked = getAckSet();
  const fiveMinAgo = Date.now() - 5 * 60 * 1000;
  const critical = (res.data?.items || []).filter(
    (a) =>
      String(a.severity).toUpperCase() === 'CRITICAL' &&
      !acked.has(a.id) &&
      new Date(a.created_at).getTime() >= fiveMinAgo
  );
  if (!critical.length) return '';
  const latest = critical[0];
  return `
    <div class="bg-rose-950/90 border-b border-rose-700 px-4 py-2 text-xs text-rose-100 flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <span class="font-bold uppercase tracking-wider text-rose-300">Critical Alert (${critical.length})</span>
        <span>${escapeHtml(latest.alert_type)}: ${escapeHtml(latest.message)}</span>
      </div>
      <a href="#/admin/alerts" class="underline font-medium text-rose-200 hover:text-white">Inspect Alerts &rarr;</a>
    </div>`;
}

/** Guard helper ensuring only real Admin accounts can mount Admin pages. */
function requireAdmin() {
  if (!isAdmin()) {
    renderAccessDenied('Administrator privileges are required to access operational dashboards.');
    return false;
  }
  return true;
}

/** Determine KPI card border/text tone based on metric thresholds. */
function kpiTone(value, warnAt, critAt) {
  if (value >= critAt) return 'border-rose-700 bg-rose-950/30 text-rose-300';
  if (value >= warnAt) return 'border-amber-700 bg-amber-950/30 text-amber-300';
  return 'border-slate-800 bg-slate-900 text-slate-100';
}

/* ============================================================================
 * 1. ADMIN MONITORING (#/admin/monitoring)
 * ============================================================================ */
export async function renderAdminMonitoring() {
  if (!requireAdmin()) return () => {};
  let destroyed = false;
  let paused = false;
  let rangeSeconds = 60;
  let lastTickAt = 0;
  let points = [];
  let charts = [];
  let wsClient = null;

  const bannerHtml = await fetchAdminAlertBanner();
  if (destroyed) return () => {};

  const content = renderAppShell({
    activeRoute: '#/admin/monitoring',
    title: 'Real-Time System Monitoring',
    description: '1-second system-wide telemetry aggregated across all API replicas and background workers.',
    adminAlertBannerHtml: bannerHtml,
    actionsHtml: `
      <select id="mon-range" class="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200">
        <option value="60">Last 1m</option>
        <option value="300">Last 5m</option>
        <option value="900">Last 15m</option>
        <option value="3600">Last 1h</option>
      </select>
      <button type="button" id="btn-pause-live" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Pause Live</button>
    `,
  });

  content.innerHTML = `
    <div class="space-y-5">
      <!-- Health Strip -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div class="flex flex-wrap items-center gap-4">
          <span id="mon-ws-badge" class="inline-flex items-center gap-1.5 font-mono text-amber-300">
            <span id="mon-ws-dot" class="w-2 h-2 rounded-full bg-amber-400"></span>
            <span id="mon-ws-text">Connecting...</span>
          </span>
          <span class="text-slate-400">Replica: <span id="mon-replica" class="font-mono text-slate-200">—</span></span>
          <span class="text-slate-400">Freshness: <span id="mon-freshness" class="font-mono text-slate-200">—</span></span>
        </div>
        <a href="#/admin/alerts" class="text-sky-400 hover:underline">View Alert History &rarr;</a>
      </div>

      <!-- 7 KPI Cards -->
      <div id="kpi-grid" class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3"></div>

      <!-- 3 Chart.js Panels -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-2">
          <div class="text-xs font-semibold text-slate-200">Throughput (RPS) &amp; Active WebSockets</div>
          <div class="h-52"><canvas id="chart-throughput"></canvas></div>
        </div>
        <div class="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-2">
          <div class="text-xs font-semibold text-slate-200">Latency Percentiles (p50 / p95 / p99 ms)</div>
          <div class="h-52"><canvas id="chart-latency"></canvas></div>
        </div>
        <div class="lg:col-span-2 bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-2">
          <div class="text-xs font-semibold text-slate-200">Error Rate (5xx %) &amp; Payment Failure Rate (%)</div>
          <div class="h-48"><canvas id="chart-errors"></canvas></div>
        </div>
      </div>
    </div>
  `;

  // Fetch health replica info
  apiRequest('/api/v1/health', { skipAuth: true }).then((hRes) => {
    if (!destroyed && hRes.ok) {
      const rep = content.querySelector('#mon-replica');
      if (rep) rep.textContent = hRes.data?.replica || hRes.data?.status || 'healthy';
    }
  });

  function renderKpis(latest) {
    const m = latest || {
      rps: 0,
      p50_ms: 0,
      p95_ms: 0,
      p99_ms: 0,
      error_rate_5xx: 0,
      ws_connections: 0,
      payment_fail_rate: 0,
    };
    const errPct = Number((m.error_rate_5xx || 0) * 100);
    const payFailPct = Number((m.payment_fail_rate || 0) * 100);

    const cards = [
      { label: 'RPS', val: Number(m.rps || 0).toFixed(1), cls: 'border-slate-800 bg-slate-900 text-sky-300' },
      { label: 'p50 Latency', val: `${Number(m.p50_ms || 0).toFixed(0)} ms`, cls: 'border-slate-800 bg-slate-900 text-slate-100' },
      { label: 'p95 Latency', val: `${Number(m.p95_ms || 0).toFixed(0)} ms`, cls: kpiTone(m.p95_ms || 0, 300, 1000) },
      { label: 'p99 Latency', val: `${Number(m.p99_ms || 0).toFixed(0)} ms`, cls: kpiTone(m.p99_ms || 0, 500, 1500) },
      { label: '5xx Error %', val: `${errPct.toFixed(2)}%`, cls: kpiTone(errPct, 1, 5) },
      { label: 'WS Conns', val: String(m.ws_connections || 0), cls: 'border-slate-800 bg-slate-900 text-emerald-300' },
      { label: 'Pay Fail %', val: `${payFailPct.toFixed(1)}%`, cls: kpiTone(payFailPct, 5, 15) },
    ];

    const grid = content.querySelector('#kpi-grid');
    if (!grid) return;
    grid.innerHTML = cards
      .map(
        (c) => `
      <div class="rounded-xl border p-3 ${c.cls}">
        <div class="text-[10px] uppercase tracking-wider text-slate-400">${c.label}</div>
        <div class="text-lg font-mono font-bold mt-1">${c.val}</div>
      </div>`
      )
      .join('');
  }

  function initCharts() {
    if (typeof window.Chart === 'undefined') return;
    const baseOpts = {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: { legend: { labels: { color: '#94a3b8', boxWidth: 10, font: { size: 11 } } } },
      scales: {
        x: { ticks: { color: '#64748b', maxTicksLimit: 8, font: { size: 10 } }, grid: { color: '#1e293b' } },
        y: { beginAtZero: true, ticks: { color: '#64748b', font: { size: 10 } }, grid: { color: '#1e293b' } },
      },
    };

    const c1 = new window.Chart(content.querySelector('#chart-throughput'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          { label: 'RPS', data: [], borderColor: '#38bdf8', backgroundColor: 'rgba(56,189,248,0.12)', fill: true, tension: 0.25, pointRadius: 0 },
          { label: 'WS Conns', data: [], borderColor: '#34d399', tension: 0.25, pointRadius: 0 },
        ],
      },
      options: baseOpts,
    });

    const c2 = new window.Chart(content.querySelector('#chart-latency'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          { label: 'p50 ms', data: [], borderColor: '#94a3b8', tension: 0.25, pointRadius: 0 },
          { label: 'p95 ms', data: [], borderColor: '#fbbf24', tension: 0.25, pointRadius: 0 },
          { label: 'p99 ms', data: [], borderColor: '#fb7185', tension: 0.25, pointRadius: 0 },
        ],
      },
      options: baseOpts,
    });

    const c3 = new window.Chart(content.querySelector('#chart-errors'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          { label: '5xx Error %', data: [], borderColor: '#f43f5e', backgroundColor: 'rgba(244,63,94,0.12)', fill: true, tension: 0.25, pointRadius: 0 },
          { label: 'Payment Fail %', data: [], borderColor: '#f59e0b', tension: 0.25, pointRadius: 0 },
        ],
      },
      options: baseOpts,
    });

    charts = [c1, c2, c3];
  }

  function updateCharts() {
    if (!charts.length || document.visibilityState === 'hidden') return;
    const labels = points.map((p) => {
      const d = new Date(p.ts || p.bucket_ts || Date.now());
      return d.toTimeString().slice(0, 8);
    });

    const [c1, c2, c3] = charts;
    c1.data.labels = labels;
    c1.data.datasets[0].data = points.map((p) => Number(p.rps || 0));
    c1.data.datasets[1].data = points.map((p) => Number(p.ws_connections || 0));
    c1.update('none');

    c2.data.labels = labels;
    c2.data.datasets[0].data = points.map((p) => Number(p.p50_ms || 0));
    c2.data.datasets[1].data = points.map((p) => Number(p.p95_ms || 0));
    c2.data.datasets[2].data = points.map((p) => Number(p.p99_ms || 0));
    c2.update('none');

    c3.data.labels = labels;
    c3.data.datasets[0].data = points.map((p) => Number((p.error_rate_5xx || 0) * 100));
    c3.data.datasets[1].data = points.map((p) => Number((p.payment_fail_rate || 0) * 100));
    c3.update('none');
  }

  async function loadHistory() {
    const res = await apiRequest(`/api/v1/monitoring/metrics?seconds=${rangeSeconds}`);
    if (destroyed || !res.ok) return;
    points = (res.data?.items || []).slice(-Math.min(rangeSeconds, 300));
    if (points.length) {
      lastTickAt = Date.now();
      renderKpis(points[points.length - 1]);
      updateCharts();
    } else {
      renderKpis(null);
    }
  }

  initCharts();
  await loadHistory();
  if (destroyed) return () => {};

  const freshnessTimer = setInterval(() => {
    const el = content.querySelector('#mon-freshness');
    if (el) el.textContent = lastTickAt ? `${Math.max(0, Math.floor((Date.now() - lastTickAt) / 1000))}s ago` : 'Waiting...';
  }, 1000);

  // Wire controls
  document.getElementById('mon-range')?.addEventListener('change', (e) => {
    rangeSeconds = Number(e.target.value);
    loadHistory();
  });
  document.getElementById('btn-pause-live')?.addEventListener('click', (e) => {
    paused = !paused;
    e.currentTarget.textContent = paused ? 'Resume Live' : 'Pause Live';
    e.currentTarget.classList.toggle('bg-amber-600', paused);
  });

  // Live WebSocket stream (JSON-frame auth only)
  wsClient = new ManagedWebSocket({
    buildUrl: () => '/ws/admin/monitoring',
    onMessage: (msg) => {
      if (msg.type === 'metrics_tick' && msg.data) {
        lastTickAt = Date.now();
        if (paused) return;
        points.push(msg.data);
        const cap = Math.min(rangeSeconds, 300);
        if (points.length > cap) points = points.slice(-cap);
        renderKpis(msg.data);
        updateCharts();
      } else if (msg.type === 'alert' && msg.data) {
        showToast(`Alert: ${msg.data.alert_type}`, msg.data.message, msg.data.severity === 'CRITICAL' ? 'err' : 'warn');
      }
    },
    onStatus: (state, detail) => {
      const dot = content.querySelector('#mon-ws-dot');
      const txt = content.querySelector('#mon-ws-text');
      if (!dot || !txt) return;
      txt.textContent = detail || state;
      dot.className = `w-2 h-2 rounded-full ${state === 'live' ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'}`;
    },
    onAuthRevoked: () => showSessionExpiredModal(location.hash),
  });
  wsClient.connect();

  return () => {
    destroyed = true;
    clearInterval(freshnessTimer);
    wsClient?.close();
    charts.forEach((c) => c.destroy());
    charts = [];
  };
}

/* ============================================================================
 * 2. ADMIN ALERTS (#/admin/alerts)
 * ============================================================================ */
export async function renderAdminAlerts() {
  if (!requireAdmin()) return;
  const bannerHtml = await fetchAdminAlertBanner();

  const content = renderAppShell({
    activeRoute: '#/admin/alerts',
    title: 'System Alerts',
    description: 'Automated anomaly alerts emitted by the 1-second telemetry evaluator.',
    adminAlertBannerHtml: bannerHtml,
    actionsHtml: `<button type="button" id="btn-refresh-alerts" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Refresh</button>`,
  });

  content.innerHTML = `
    <div class="space-y-4">
      <!-- Threshold Legend -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div class="flex flex-wrap items-center gap-2">
          <select id="alert-sev" class="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-200">
            <option value="ALL">All Severities</option>
            <option value="CRITICAL">Critical</option>
            <option value="WARNING">Warning</option>
          </select>
          <input id="alert-search" type="search" placeholder="Filter by type or message..."
            class="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100 w-56" />
        </div>
        <div class="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
          <span>${badgeHtml('NORMAL', 'green')} 5xx &lt; 1%, p95 &lt; 300ms</span>
          <span>${badgeHtml('WARNING', 'amber')} Elevated latency/errors</span>
          <span>${badgeHtml('CRITICAL', 'red')} Sustained breach</span>
        </div>
      </div>

      <div id="alerts-list" class="space-y-2.5">
        <div class="p-8 text-center text-xs text-slate-400 bg-slate-900 border border-slate-800 rounded-xl">Loading alerts...</div>
      </div>
    </div>
  `;

  let alerts = [];
  let sevFilter = 'ALL';
  let qFilter = '';

  async function loadAlerts() {
    const res = await apiRequest('/api/v1/monitoring/alerts?limit=50');
    if (!res.ok) {
      content.querySelector('#alerts-list').innerHTML = `<div class="p-6 text-rose-300 text-xs bg-rose-950/40 rounded-xl">${escapeHtml(res.errorMessage)}</div>`;
      return;
    }
    alerts = res.data?.items || [];
    renderList();
  }

  function renderList() {
    const acked = getAckSet();
    const filtered = alerts.filter((a) => {
      if (sevFilter !== 'ALL' && String(a.severity).toUpperCase() !== sevFilter) return false;
      if (qFilter && !`${a.alert_type} ${a.message}`.toLowerCase().includes(qFilter)) return false;
      return true;
    });

    const listEl = content.querySelector('#alerts-list');
    if (!filtered.length) {
      listEl.innerHTML = `
        <div class="p-10 text-center bg-slate-900 border border-slate-800 rounded-xl space-y-1">
          <div class="text-sm text-emerald-300 font-medium">All Clear</div>
          <p class="text-xs text-slate-500">No system alerts match your current filters.</p>
        </div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((a) => {
        const isCrit = String(a.severity).toUpperCase() === 'CRITICAL';
        const isAck = acked.has(a.id);
        return `
          <div class="bg-slate-900 border ${isCrit && !isAck ? 'border-rose-800' : 'border-slate-800'} rounded-xl p-4 flex flex-wrap items-start justify-between gap-3 ${isAck ? 'opacity-65' : ''}">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                ${badgeHtml(a.severity, isCrit ? 'red' : 'amber')}
                <span class="font-mono text-xs font-semibold text-slate-100">${escapeHtml(a.alert_type)}</span>
                <span class="text-[11px] text-slate-500">${escapeHtml(formatDateTime(a.created_at))} (${formatRelativeTime(a.created_at)})</span>
              </div>
              <p class="text-xs text-slate-300">${escapeHtml(a.message)}</p>
            </div>
            <div class="flex items-center gap-2">
              ${isAck
                ? `<span class="text-[11px] text-emerald-400 font-medium">✓ Acknowledged in this browser</span>`
                : `<button type="button" data-ack-id="${a.id}" class="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200">Acknowledge (local)</button>`}
            </div>
          </div>`;
      })
      .join('');

    listEl.querySelectorAll('button[data-ack-id]').forEach((btn) => {
      btn.onclick = () => {
        const set = getAckSet();
        set.add(Number(btn.dataset.ackId));
        saveAckSet(set);
        renderList();
      };
    });
  }

  content.querySelector('#alert-sev').onchange = (e) => {
    sevFilter = e.target.value;
    renderList();
  };
  content.querySelector('#alert-search').oninput = (e) => {
    qFilter = e.target.value.trim().toLowerCase();
    renderList();
  };
  document.getElementById('btn-refresh-alerts')?.addEventListener('click', loadAlerts);

  await loadAlerts();
}

/* ============================================================================
 * 3. DISTRIBUTED REQUEST TRACER (#/admin/trace)
 * ============================================================================ */
export async function renderAdminTrace(queryParams = new URLSearchParams()) {
  if (!requireAdmin()) return;
  const bannerHtml = await fetchAdminAlertBanner();
  const initialReqId = queryParams.get('request_id') || '';

  const content = renderAppShell({
    activeRoute: '#/admin/trace',
    title: 'Distributed Request Tracer',
    description: 'Follow a single request_id across API replicas, background workers, and the payment gateway.',
    adminAlertBannerHtml: bannerHtml,
  });

  const recent = getRecentRequestIds();

  content.innerHTML = `
    <div class="space-y-4">
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
        <form id="trace-form" class="flex flex-wrap gap-2">
          <input id="inp-trace-id" type="text" value="${escapeHtml(initialReqId)}" placeholder="Paste X-Request-Id (UUID)..."
            class="flex-1 min-w-[240px] px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-xs text-slate-100 focus:outline-none focus:border-sky-500" />
          <button type="submit" id="btn-run-trace" class="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white">Trace Request</button>
        </form>
        ${recent.length ? `
          <div class="space-y-1.5">
            <div class="text-[11px] text-slate-500">Recent requests from this session:</div>
            <div class="flex flex-wrap gap-1.5">
              ${recent
                .slice(0, 8)
                .map(
                  (r) => `
                <button type="button" data-pick-req="${escapeHtml(r.id)}"
                  class="px-2 py-1 rounded bg-slate-950 hover:bg-slate-800 border border-slate-800 text-[11px] font-mono text-slate-300">
                  ${escapeHtml(r.label)} · ${escapeHtml(r.id.slice(0, 8))}
                </button>`
                )
                .join('')}
            </div>
          </div>` : ''}
      </div>

      <div id="trace-result"></div>
    </div>
  `;

  async function runTrace(reqId) {
    const id = reqId.trim();
    const out = content.querySelector('#trace-result');
    if (!id) {
      out.innerHTML = `<div class="p-8 text-center text-xs text-slate-500 bg-slate-900 border border-slate-800 rounded-xl">Enter a request_id above or pick a recent request chip.</div>`;
      return;
    }

    out.innerHTML = `<div class="p-8 text-center text-xs text-slate-400 bg-slate-900 border border-slate-800 rounded-xl">Querying distributed logs...</div>`;
    const res = await apiRequest(`/api/v1/admin/logs?request_id=${encodeURIComponent(id)}`);
    if (!res.ok) {
      out.innerHTML = `<div class="p-6 text-rose-300 text-xs bg-rose-950/40 border border-rose-800 rounded-xl">${escapeHtml(res.errorMessage)}</div>`;
      return;
    }

    const items = res.data?.items || [];
    if (!items.length) {
      out.innerHTML = `
        <div class="p-8 text-center bg-slate-900 border border-slate-800 rounded-xl space-y-3">
          <div class="text-sm text-slate-200">No logs persisted yet for <span class="font-mono text-sky-300">${escapeHtml(id)}</span></div>
          <p class="text-xs text-slate-400">Access and service logs are flushed in batches (~1–2 seconds). Retry shortly if this request just occurred.</p>
          <button type="button" id="btn-retry-trace" class="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Retry Query</button>
        </div>`;
      out.querySelector('#btn-retry-trace').onclick = () => runTrace(id);
      return;
    }

    // Derive summary from log entries
    const services = Array.from(new Set(items.map((l) => l.service)));
    const firstApi = items.find((l) => l.service === 'api' && l.path) || items[0];
    let durationLabel = '—';
    for (const l of items) {
      const m = String(l.message || '').match(/duration_ms=([\d.]+)/);
      if (m) {
        durationLabel = `${Number(m[1]).toFixed(1)} ms`;
        break;
      }
    }

    const serviceTone = (svc) => (svc === 'api' ? 'blue' : svc === 'worker' ? 'amber' : svc === 'mock_payment' ? 'green' : 'gray');

    out.innerHTML = `
      <div class="space-y-4">
        <!-- Summary Bar -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          <div><div class="text-slate-500 text-[10px] uppercase">Endpoint</div><div class="font-mono text-slate-100 mt-0.5 truncate">${escapeHtml(`${firstApi.method || ''} ${firstApi.path || '—'}`)}</div></div>
          <div><div class="text-slate-500 text-[10px] uppercase">Status</div><div class="font-mono text-slate-100 mt-0.5">${escapeHtml(firstApi.status_code ?? '—')}</div></div>
          <div><div class="text-slate-500 text-[10px] uppercase">API Duration</div><div class="font-mono text-sky-300 mt-0.5">${escapeHtml(durationLabel)}</div></div>
          <div><div class="text-slate-500 text-[10px] uppercase">Services (${services.length})</div><div class="flex flex-wrap gap-1 mt-1">${services.map((s) => badgeHtml(s, serviceTone(s))).join('')}</div></div>
        </div>

        <!-- Chronological Waterfall -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl divide-y divide-slate-800">
          ${items
            .map(
              (l) => `
            <details class="p-3.5 group">
              <summary class="cursor-pointer list-none flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-mono text-[11px] text-slate-500">${escapeHtml(formatDateTime(l.created_at))}</span>
                  ${badgeHtml(l.service, serviceTone(l.service))}
                  ${badgeHtml(l.level || 'INFO', l.level === 'ERROR' ? 'red' : l.level === 'WARNING' ? 'amber' : 'gray')}
                  <span class="text-slate-200 font-mono">${escapeHtml(l.message || `${l.method || ''} ${l.path || ''}`)}</span>
                </div>
                <span class="text-[11px] text-slate-500 group-open:rotate-90 transition">&#9656;</span>
              </summary>
              <div class="mt-3 p-3 rounded-lg bg-slate-950 border border-slate-800 font-mono text-[11px] text-slate-300 overflow-x-auto space-y-1">
                <div>request_id: ${escapeHtml(l.request_id)}</div>
                ${l.parent_request_id ? `<div>parent_request_id: ${escapeHtml(l.parent_request_id)}</div>` : ''}
                ${l.job_id ? `<div>job_id: ${escapeHtml(l.job_id)}</div>` : ''}
                ${l.extra ? `<pre class="mt-1 text-slate-400">${escapeHtml(JSON.stringify(l.extra, null, 2))}</pre>` : ''}
              </div>
            </details>`
            )
            .join('')}
        </div>
      </div>`;
  }

  content.querySelector('#trace-form').onsubmit = (e) => {
    e.preventDefault();
    runTrace(content.querySelector('#inp-trace-id').value);
  };
  content.querySelectorAll('button[data-pick-req]').forEach((btn) => {
    btn.onclick = () => {
      content.querySelector('#inp-trace-id').value = btn.dataset.pickReq;
      runTrace(btn.dataset.pickReq);
    };
  });

  if (initialReqId) await runTrace(initialReqId);
}

/* ============================================================================
 * 4. ADMIN USER MANAGEMENT (#/admin/users)
 * ============================================================================ */
export async function renderAdminUsers() {
  if (!requireAdmin()) return;
  const me = getUser();
  const bannerHtml = await fetchAdminAlertBanner();

  const content = renderAppShell({
    activeRoute: '#/admin/users',
    title: 'User & Role Management',
    description: 'Manage user roles and account activation status. Changes revoke existing JWT sessions immediately.',
    adminAlertBannerHtml: bannerHtml,
  });

  content.innerHTML = `
    <div class="space-y-4">
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-2">
        <input id="user-search" type="search" placeholder="Search by email or role..."
          class="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100 w-64" />
        <span id="user-count" class="text-xs text-slate-400"></span>
      </div>
      <div id="users-table-wrap" class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
        <div class="p-8 text-center text-xs text-slate-400">Loading users...</div>
      </div>
    </div>
  `;

  let users = [];
  let q = '';

  async function loadUsers() {
    const res = await apiRequest('/api/v1/admin/users');
    if (!res.ok) {
      content.querySelector('#users-table-wrap').innerHTML = `<div class="p-6 text-rose-300 text-xs">${escapeHtml(res.errorMessage)}</div>`;
      return;
    }
    users = res.data?.items || res.data || [];
    renderTable();
  }

  function confirmUserUpdate(targetUser, patch, description) {
    openModal({
      title: 'Confirm Account Change',
      subtitle: targetUser.email,
      bodyHtml: `
        <div class="space-y-2 text-xs text-slate-300">
          <p>${escapeHtml(description)}</p>
          <div class="p-3 rounded-lg bg-amber-950/60 border border-amber-800 text-amber-200">
            This action will immediately sign <strong>${escapeHtml(targetUser.email)}</strong> out of all active browser sessions and WebSockets.
          </div>
        </div>`,
      footerHtml: `
        <button type="button" id="btn-cancel-u" class="px-3 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-300">Cancel</button>
        <button type="button" id="btn-confirm-u" class="px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white">Apply Change</button>`,
    });
    document.getElementById('btn-cancel-u').onclick = () => {
      closeModal();
      renderTable();
    };
    document.getElementById('btn-confirm-u').onclick = async (e) => {
      await withButtonLoading(e.currentTarget, 'Updating...', async () => {
        const res = await apiRequest(`/api/v1/admin/users/${targetUser.id}`, {
          method: 'PATCH',
          json: patch,
        });
        closeModal();
        if (!res.ok) {
          showToast('Update rejected', res.errorMessage, 'err', res.reqId);
          renderTable();
          return;
        }
        showToast('User updated', `${targetUser.email} updated & sessions revoked.`, 'ok', res.reqId);
        await loadUsers();
      });
    };
  }

  function renderTable() {
    const filtered = users.filter((u) => !q || `${u.email} ${u.role}`.toLowerCase().includes(q));
    content.querySelector('#user-count').textContent = `${filtered.length} user(s)`;
    const wrap = content.querySelector('#users-table-wrap');

    wrap.innerHTML = `
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-950/70 border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400">
            <tr>
              <th class="px-4 py-3">ID</th>
              <th class="px-4 py-3">Email</th>
              <th class="px-4 py-3">Role</th>
              <th class="px-4 py-3">Status</th>
              <th class="px-4 py-3">Created</th>
              <th class="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800/80">
            ${filtered
              .map((u) => {
                const isSelf = u.id === me?.id;
                return `
                  <tr class="hover:bg-slate-800/30">
                    <td class="px-4 py-3 font-mono text-slate-400">#${u.id}</td>
                    <td class="px-4 py-3 font-medium text-slate-100">
                      ${escapeHtml(u.email)}
                      ${isSelf ? `<span class="ml-1.5 text-[10px] text-sky-400 font-mono">(you)</span>` : ''}
                    </td>
                    <td class="px-4 py-3">
                      <select data-role-user="${u.id}" ${isSelf ? 'disabled title="You cannot demote your own account"' : ''}
                        class="px-2 py-1 rounded bg-slate-950 border border-slate-700 text-xs text-slate-200 disabled:opacity-50">
                        ${['admin', 'user', 'viewer']
                          .map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r.toUpperCase()}</option>`)
                          .join('')}
                      </select>
                    </td>
                    <td class="px-4 py-3">${badgeHtml(u.is_active ? 'Active' : 'Deactivated', u.is_active ? 'green' : 'red')}</td>
                    <td class="px-4 py-3 text-slate-400">${escapeHtml(formatDateTime(u.created_at))}</td>
                    <td class="px-4 py-3 text-right">
                      <button type="button" data-toggle-user="${u.id}" ${isSelf ? 'disabled title="You cannot deactivate your own account"' : ''}
                        class="px-2.5 py-1 rounded text-[11px] font-medium disabled:opacity-40 ${
                          u.is_active ? 'bg-rose-950 hover:bg-rose-900 text-rose-200' : 'bg-emerald-950 hover:bg-emerald-900 text-emerald-200'
                        }">
                        ${u.is_active ? 'Deactivate' : 'Activate'}
                      </button>
                    </td>
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`;

    wrap.querySelectorAll('select[data-role-user]').forEach((sel) => {
      sel.onchange = () => {
        const u = users.find((x) => x.id === Number(sel.dataset.roleUser));
        if (u && sel.value !== u.role) {
          confirmUserUpdate(u, { role: sel.value }, `Change role from ${u.role.toUpperCase()} to ${sel.value.toUpperCase()}?`);
        }
      };
    });
    wrap.querySelectorAll('button[data-toggle-user]').forEach((btn) => {
      btn.onclick = () => {
        const u = users.find((x) => x.id === Number(btn.dataset.toggleUser));
        if (u) {
          const next = !u.is_active;
          confirmUserUpdate(u, { is_active: next }, next ? 'Re-activate this user account?' : 'Deactivate this user account?');
        }
      };
    });
  }

  content.querySelector('#user-search').oninput = (e) => {
    q = e.target.value.trim().toLowerCase();
    renderTable();
  };

  await loadUsers();
}
