/**
 * Operations & Observability Console Pages:
 * - Overview (#/ops/overview)
 * - Real-Time Monitoring & Alerts (#/ops/monitoring)
 * - Users & Role Directory (#/ops/users)
 * - System Logs / Distributed Request Tracer (#/ops/logs)
 * - Workspace & Session Settings (#/ops/settings)
 */

import { apiRequest, getRecentRequestIds } from '../api.js';
import { getUser, isAdmin, isViewer, logout } from '../auth.js';
import { iconSvg } from '../icons.js';
import { ManagedWebSocket } from '../realtime.js';
import {
  badgeHtml,
  closeModal,
  emptyStateHtml,
  errorStateHtml,
  openModal,
  renderAccessDenied,
  renderOpsShell,
  showSessionExpiredModal,
  showToast,
  skeletonHtml,
  withButtonLoading,
} from '../ui.js';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  formatRelativeTime,
  formatTimeOnly,
  getLocalTimeZone,
  getSaleWindowState,
  getTableDensity,
  normalizeOrder,
  setPreferredTimeZone,
  setTableDensity,
  shortId,
  unwrapList,
} from '../utils.js';

const ACK_STORAGE_KEY = 'ft_ack_alerts_v3';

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
    // Ignore quota errors
  }
}

/** Check recent (<5m) unacknowledged CRITICAL alerts for top-of-console alert strip (Admin only). */
async function fetchAdminAlertStrip() {
  if (!isAdmin()) return '';
  const res = await apiRequest('/api/v1/monitoring/alerts?limit=15', { suppressAuthModal: true });
  if (!res.ok) return '';
  const acked = getAckSet();
  const cutoff = Date.now() - 5 * 60 * 1000;
  const critical = unwrapList(res.data).filter(
    (a) =>
      String(a.severity).toUpperCase() === 'CRITICAL' &&
      !acked.has(a.id) &&
      new Date(a.created_at).getTime() >= cutoff
  );
  if (!critical.length) return '';
  const latest = critical[0];
  return `
    <div class="bg-rose-950/90 border-b border-rose-800 px-4 sm:px-7 py-2 text-xs text-rose-100 flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        ${iconSvg('alert', 'w-3.5 h-3.5 text-rose-400')}
        <span class="font-semibold uppercase tracking-wider text-rose-300">Critical (${critical.length})</span>
        <span class="font-mono text-[11px]">${escapeHtml(latest.alert_type)}</span>
        <span class="text-rose-200/90">&mdash; ${escapeHtml(latest.message)}</span>
      </div>
      <a href="#/ops/monitoring" class="underline font-medium text-rose-200 hover:text-white">Inspect Telemetry &rarr;</a>
    </div>`;
}

function requireAdmin() {
  if (!isAdmin()) {
    renderAccessDenied('Administrator permissions are required to view system observability, user management, and distributed service logs.');
    return false;
  }
  return true;
}

/* ============================================================================
 * 1. OPERATIONS OVERVIEW DASHBOARD (#/ops/overview)
 * ============================================================================ */
export async function renderOpsOverviewPage() {
  let destroyed = false;
  let sparkChart = null;
  const user = getUser();
  const admin = isAdmin(user);
  const viewer = isViewer(user);

  const alertStripHtml = await fetchAdminAlertStrip();
  if (destroyed) return () => {};

  const content = renderOpsShell({
    activeRoute: '#/ops/overview',
    title: 'Overview',
    description: admin
      ? 'Platform-wide operational snapshot across events, orders, seat inventory, and live telemetry.'
      : viewer
      ? 'Read-only catalog overview with direct access to live seat maps and sales exports.'
      : 'Summary of your events, ticket sales, and personal bookings.',
    alertStripHtml,
    actionsHtml: `
      ${!viewer ? `<a href="#/ops/events?new=1" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">${iconSvg('plus', 'w-3.5 h-3.5')} <span>New Event</span></a>` : ''}
      <a href="#/ops/reports" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-200">${iconSvg('reports', 'w-3.5 h-3.5 text-zinc-400')} <span>Export Report</span></a>
    `,
  });

  content.innerHTML = skeletonHtml(4, 'h-24');

  const [evRes, ordRes, monRes, alertRes] = await Promise.all([
    apiRequest('/api/v1/events?limit=100'),
    !viewer ? apiRequest('/api/v1/orders?limit=200', { suppressAuthModal: true }) : Promise.resolve({ ok: false }),
    admin ? apiRequest('/api/v1/monitoring/metrics?seconds=60', { suppressAuthModal: true }) : Promise.resolve({ ok: false }),
    admin ? apiRequest('/api/v1/monitoring/alerts?limit=6', { suppressAuthModal: true }) : Promise.resolve({ ok: false }),
  ]);
  if (destroyed) return () => {};

  const allEvents = evRes.ok ? (evRes.data?.items || []) : [];
  const scopedEvents = admin ? allEvents : viewer ? allEvents.filter((e) => e.status === 'PUBLISHED') : allEvents.filter((e) => e.owner_id === user.id);
  const activeEvents = scopedEvents.filter((e) => getSaleWindowState(e).state === 'open');
  const orders = ordRes.ok ? unwrapList(ordRes.data).map(normalizeOrder) : [];
  const paidOrders = orders.filter((o) => o.status === 'PAID');

  // Probe real seat counts across up to 6 active/scoped events for truthful Available vs Sold inventory
  const seatSamples = await Promise.all(
    scopedEvents.slice(0, 6).map(async (e) => {
      const [availR, soldR] = await Promise.all([
        apiRequest(`/api/v1/events/${e.id}/seats?status=AVAILABLE&limit=500`, { suppressAuthModal: true }),
        apiRequest(`/api/v1/events/${e.id}/seats?status=SOLD&limit=500`, { suppressAuthModal: true }),
      ]);
      return {
        avail: availR.ok ? (availR.data?.items?.length || 0) : 0,
        availCapped: Boolean(availR.ok && availR.data?.next_cursor),
        sold: soldR.ok ? (soldR.data?.items?.length || 0) : 0,
        soldCapped: Boolean(soldR.ok && soldR.data?.next_cursor),
      };
    })
  );
  if (destroyed) return () => {};

  const totalAvailSample = seatSamples.reduce((s, x) => s + x.avail, 0);
  const availPlus = seatSamples.some((x) => x.availCapped) || scopedEvents.length > 6 ? '+' : '';
  const totalSoldSample = seatSamples.reduce((s, x) => s + x.sold, 0);
  const soldPlus = seatSamples.some((x) => x.soldCapped) || scopedEvents.length > 6 ? '+' : '';

  const series = monRes.ok ? (monRes.data?.series || []) : [];
  const latestTick = series[series.length - 1] || null;
  const totalAttempts60s = series.reduce((s, p) => s + (p.booking_attempt_count || 0), 0);
  const totalFails60s = series.reduce((s, p) => s + (p.booking_failure_count || 0), 0);
  const bookingSuccessLabel =
    totalAttempts60s > 0
      ? `${(((totalAttempts60s - totalFails60s) / totalAttempts60s) * 100).toFixed(1)}%`
      : paidOrders.length || orders.length
      ? `${orders.length ? ((paidOrders.length / orders.length) * 100).toFixed(0) : 100}% (paid)`
      : '—';
  const activeConns = latestTick ? latestTick.ws_connections : (monRes.data?.local_ws_connections ?? '—');

  // Build Stripe-style horizontal metric strip (high density, zero oversized cards)
  const metrics = admin
    ? [
        { k: 'Total Events', v: scopedEvents.length, sub: `${activeEvents.length} active on sale` },
        { k: 'Orders (Latest 200)', v: orders.length, sub: `${paidOrders.length} successful payments` },
        { k: 'Booking Success', v: bookingSuccessLabel, sub: totalAttempts60s ? `${totalAttempts60s} attempts (60s)` : 'No attempts in last 60s' },
        { k: 'Seat Inventory (Top 6)', v: `${totalAvailSample}${availPlus} avail`, sub: `${totalSoldSample}${soldPlus} sold` },
        { k: 'Active Connections', v: activeConns, sub: latestTick ? `${latestTick.rps} req/s live` : 'WebSocket subscribers' },
      ]
    : viewer
    ? [
        { k: 'Published Events', v: scopedEvents.length, sub: `${activeEvents.length} on sale now` },
        { k: 'Available Seats (Top 6)', v: `${totalAvailSample}${availPlus}`, sub: 'Live inventory' },
        { k: 'Sold Seats (Top 6)', v: `${totalSoldSample}${soldPlus}`, sub: 'Confirmed tickets' },
      ]
    : [
        { k: 'My Events', v: scopedEvents.length, sub: `${activeEvents.length} active on sale` },
        { k: 'My Orders', v: orders.length, sub: `${paidOrders.length} paid orders` },
        { k: 'Available Seats (My Events)', v: `${totalAvailSample}${availPlus}`, sub: `${totalSoldSample}${soldPlus} sold` },
      ];

  const recentAlerts = alertRes.ok ? unwrapList(alertRes.data) : [];

  content.innerHTML = `
    <div class="space-y-6">
      <!-- Stripe-Style Horizontal Metric Strip -->
      <div class="grid grid-cols-2 lg:grid-cols-${metrics.length} divide-y lg:divide-y-0 lg:divide-x divide-hairline bg-surface border border-hairline rounded-lg tabular-nums">
        ${metrics
          .map(
            (m) => `
          <div class="p-4">
            <div class="text-[11px] font-medium text-zinc-400">${escapeHtml(m.k)}</div>
            <div class="text-xl font-semibold font-mono text-zinc-100 mt-1">${escapeHtml(m.v)}</div>
            <div class="text-[11px] text-zinc-500 mt-0.5">${escapeHtml(m.sub)}</div>
          </div>`
          )
          .join('')}
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <!-- Left 7 Cols: Events Snapshot Table -->
        <div class="lg:col-span-7 bg-surface border border-hairline rounded-lg overflow-hidden">
          <div class="px-4 py-3 border-b border-hairline flex items-center justify-between">
            <h2 class="text-xs font-semibold text-zinc-100">${viewer ? 'Published Events' : admin ? 'Recent Platform Events' : 'My Managed Events'}</h2>
            <a href="${viewer ? '#/events' : '#/ops/events'}" class="text-xs text-indigo-400 hover:text-indigo-300">View all &rarr;</a>
          </div>
          ${scopedEvents.length ? `
            <div class="overflow-x-auto">
              <table class="ops-table w-full text-left text-xs tabular-nums">
                <thead class="bg-canvas/60 border-b border-hairline text-[11px] text-zinc-400">
                  <tr>
                    <th class="px-4 py-2">Event</th>
                    <th class="px-4 py-2">Venue</th>
                    <th class="px-4 py-2">Status</th>
                    <th class="px-4 py-2 text-right">Quick Links</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-hairline">
                  ${scopedEvents
                    .slice(0, 7)
                    .map((ev) => {
                      const sale = getSaleWindowState(ev);
                      return `<tr class="hover:bg-subtle/40">
                        <td class="px-4 py-2.5 font-medium text-zinc-100">
                          <a href="#/events/${ev.id}" class="hover:text-indigo-300">${escapeHtml(ev.title)}</a>
                        </td>
                        <td class="px-4 py-2.5 text-zinc-400 max-w-[140px] truncate">${escapeHtml(ev.venue)}</td>
                        <td class="px-4 py-2.5">${badgeHtml(sale.label, sale.tone, sale.state === 'open')}</td>
                        <td class="px-4 py-2.5 text-right whitespace-nowrap space-x-2 text-[11px]">
                          <a href="#/ops/seats?event_id=${ev.id}" class="text-zinc-300 hover:text-white">Seats</a>
                          <a href="#/ops/reports?event_id=${ev.id}" class="text-indigo-400 hover:text-indigo-300">Report</a>
                        </td>
                      </tr>`;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>` : `<div class="p-6 text-center text-xs text-zinc-500">No events in scope yet.</div>`}
        </div>

        <!-- Right 5 Cols: Live Telemetry Preview (Admin) or Recent Orders (User) or Reports Shortcut (Viewer) -->
        <div class="lg:col-span-5 space-y-4">
          ${admin ? `
            <div class="bg-surface border border-hairline rounded-lg p-4 space-y-3">
              <div class="flex items-center justify-between">
                <span class="text-xs font-semibold text-zinc-100">60-Second Throughput (RPS)</span>
                <a href="#/ops/monitoring" class="text-xs text-indigo-400 hover:text-indigo-300">Open Live Monitor &rarr;</a>
              </div>
              <div class="h-32">
                ${series.length ? `<canvas id="ov-spark"></canvas>` : `<div class="h-full flex items-center justify-center text-xs text-zinc-500">No telemetry buckets in the last 60s</div>`}
              </div>
            </div>

            <div class="bg-surface border border-hairline rounded-lg overflow-hidden">
              <div class="px-4 py-3 border-b border-hairline flex items-center justify-between">
                <span class="text-xs font-semibold text-zinc-100">Latest Anomaly Alerts</span>
                <span class="text-[11px] text-zinc-500 tabular-nums">${recentAlerts.length} recent</span>
              </div>
              ${recentAlerts.length
                ? `<div class="divide-y divide-hairline text-xs">
                    ${recentAlerts
                      .slice(0, 4)
                      .map(
                        (a) => `<div class="px-4 py-2.5 flex items-start justify-between gap-2">
                          <div>
                            <div class="flex items-center gap-1.5">
                              ${badgeHtml(a.severity, String(a.severity).toUpperCase() === 'CRITICAL' ? 'red' : 'amber')}
                              <span class="font-mono text-zinc-200 text-[11px]">${escapeHtml(a.alert_type)}</span>
                            </div>
                            <div class="text-zinc-400 text-[11px] mt-0.5">${escapeHtml(a.message)}</div>
                          </div>
                          <span class="text-[10px] font-mono text-zinc-500 shrink-0 tabular-nums">${escapeHtml(formatRelativeTime(a.created_at))}</span>
                        </div>`
                      )
                      .join('')}
                  </div>`
                : `<div class="p-5 text-center text-xs text-emerald-400">System nominal — zero recent alerts.</div>`}
            </div>`
            : !viewer ? `
            <div class="bg-surface border border-hairline rounded-lg overflow-hidden">
              <div class="px-4 py-3 border-b border-hairline flex items-center justify-between">
                <span class="text-xs font-semibold text-zinc-100">Recent Orders</span>
                <a href="#/ops/orders" class="text-xs text-indigo-400 hover:text-indigo-300">All orders &rarr;</a>
              </div>
              ${orders.length
                ? `<div class="divide-y divide-hairline text-xs tabular-nums">
                    ${orders
                      .slice(0, 5)
                      .map(
                        (o) => `<div class="px-4 py-2.5 flex items-center justify-between">
                          <div>
                            <span class="font-mono text-zinc-200">${escapeHtml(shortId(o.id))}</span>
                            <span class="text-zinc-500 ml-1.5">${o.items.length} seat(s)</span>
                          </div>
                          <div class="flex items-center gap-2">
                            <span class="font-mono text-zinc-200">${formatCurrency(o.total_amount)}</span>
                            ${badgeHtml(o.status, o.status === 'PAID' ? 'green' : o.status === 'PENDING_PAYMENT' ? 'amber' : 'gray')}
                          </div>
                        </div>`
                      )
                      .join('')}
                  </div>`
                : `<div class="p-6 text-center text-xs text-zinc-500">No orders placed yet.</div>`}
            </div>`
            : `
            <div class="bg-surface border border-hairline rounded-lg p-5 space-y-2.5 text-xs">
              <div class="font-semibold text-zinc-100">Read-Only Analytics Access</div>
              <p class="text-zinc-400 leading-relaxed">As a Viewer, you have read-only access to all published events, live seat inventories, and streaming Excel sales reports.</p>
              <a href="#/ops/reports" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-indigo-500 text-white font-medium">Open Sales Reports ${iconSvg('arrowRight', 'w-3.5 h-3.5')}</a>
            </div>`}
        </div>
      </div>
    </div>
  `;

  if (admin && series.length && typeof window.Chart !== 'undefined') {
    const canvas = content.querySelector('#ov-spark');
    if (canvas) {
      sparkChart = new window.Chart(canvas, {
        type: 'line',
        data: {
          labels: series.map((p) => formatTimeOnly(p.ts_second)),
          datasets: [
            {
              label: 'RPS',
              data: series.map((p) => Number(p.rps || 0)),
              borderColor: '#6366F1',
              backgroundColor: 'rgba(99, 102, 241, 0.12)',
              borderWidth: 1.5,
              fill: true,
              pointRadius: 0,
              tension: 0.2,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { display: false },
            y: { beginAtZero: true, ticks: { color: '#71717A', font: { size: 10 }, maxTicksLimit: 4 }, grid: { color: '#222228' } },
          },
        },
      });
    }
  }

  return () => {
    destroyed = true;
    sparkChart?.destroy();
  };
}

/* ============================================================================
 * 2. DATADOG-GRADE REAL-TIME MONITORING & ALERTS (#/ops/monitoring)
 * ============================================================================ */
export async function renderAdminMonitoring() {
  if (!requireAdmin()) return () => {};
  let destroyed = false;
  let paused = false;
  let rangeSeconds = 60;
  let lastTickIso = '';
  let lastReceivedMs = 0;
  let points = [];
  let alerts = [];
  let sevFilter = 'ALL';
  let charts = [];
  let wsClient = null;

  const content = renderOpsShell({
    activeRoute: '#/ops/monitoring',
    title: 'Real-Time Monitoring',
    description: '1-second multi-replica telemetry (additive 19-bucket latency histograms, throughput, seat lock conflicts, and anomaly alerts).',
    breadcrumbs: [{ label: 'Operations', href: '#/ops/overview' }, { label: 'Real-Time Monitoring' }],
    actionsHtml: `
      <div id="mon-range-pills" class="inline-flex p-0.5 rounded-md bg-surface border border-hairline text-xs tabular-nums">
        ${[
          { s: 60, l: '1m' },
          { s: 300, l: '5m' },
          { s: 900, l: '15m' },
          { s: 3600, l: '1h' },
        ]
          .map(
            (r) => `<button type="button" data-sec="${r.s}" class="px-2.5 py-1 rounded ${
              r.s === 60 ? 'bg-subtle text-zinc-100 font-medium border border-stroke/60' : 'text-zinc-400 hover:text-zinc-200'
            }">${r.l}</button>`
          )
          .join('')}
      </div>
      <button type="button" id="btn-pause-live" class="px-3 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-200">Pause Stream</button>
    `,
  });

  content.innerHTML = `
    <div class="space-y-5">
      <!-- Status Strip -->
      <div class="bg-surface border border-hairline rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs tabular-nums">
        <div class="flex flex-wrap items-center gap-5">
          <span class="inline-flex items-center gap-1.5 font-mono">
            <span id="mon-ws-dot" class="w-2 h-2 rounded-full bg-amber-400"></span>
            <span id="mon-ws-text" class="text-zinc-200">Connecting...</span>
          </span>
          <span class="text-zinc-400">Active Replicas: <span id="mon-replicas" class="font-mono text-zinc-100">—</span></span>
          <span class="text-zinc-400">API Node: <span id="mon-node" class="font-mono text-zinc-200">—</span></span>
        </div>
        <div class="text-zinc-400">
          Last updated: <span id="mon-last-ts" class="font-mono text-zinc-200">—</span>
          <span id="mon-age" class="font-mono text-zinc-500 ml-1"></span>
        </div>
      </div>

      <!-- 7 High-Density Telemetry Readouts -->
      <div id="kpi-ribbon" class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5 tabular-nums"></div>

      <!-- Empty State Notice When Zero Metrics Exist -->
      <div id="mon-empty" class="hidden"></div>

      <!-- 4 Synchronized Time-Series Charts -->
      <div id="mon-charts-grid" class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="bg-surface border border-hairline rounded-lg p-4 space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-semibold text-zinc-200">Throughput &amp; Active WebSockets</span>
            <span class="font-mono text-[11px] text-zinc-500">req/s &middot; conns</span>
          </div>
          <div class="h-52"><canvas id="chart-throughput"></canvas></div>
        </div>

        <div class="bg-surface border border-hairline rounded-lg p-4 space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-semibold text-zinc-200">HTTP Latency Percentiles</span>
            <span class="font-mono text-[11px] text-zinc-500">p50 / p95 / p99 (ms)</span>
          </div>
          <div class="h-52"><canvas id="chart-latency"></canvas></div>
        </div>

        <div class="bg-surface border border-hairline rounded-lg p-4 space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-semibold text-zinc-200">Booking Throughput &amp; Seat Lock Conflicts</span>
            <span class="font-mono text-[11px] text-zinc-500">orders/s &middot; conflicts/s</span>
          </div>
          <div class="h-52"><canvas id="chart-bookings"></canvas></div>
        </div>

        <div class="bg-surface border border-hairline rounded-lg p-4 space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-semibold text-zinc-200">HTTP 5xx &amp; Payment Failure Rates</span>
            <span class="font-mono text-[11px] text-zinc-500">percentage (%)</span>
          </div>
          <div class="h-52"><canvas id="chart-errors"></canvas></div>
        </div>
      </div>

      <!-- Anomaly Alerts Section -->
      <section id="alerts-panel" class="bg-surface border border-hairline rounded-lg overflow-hidden">
        <div class="px-4 py-3 border-b border-hairline flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-2.5">
            <h2 class="text-xs font-semibold text-zinc-100">System &amp; Business Anomaly Alerts</h2>
            <span id="alerts-badge-count" class="text-[11px] font-mono text-zinc-500 tabular-nums"></span>
          </div>
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <span class="hidden sm:inline text-[11px] text-zinc-500 mr-2">Rules: 5xx &gt; 5% &middot; p99 &gt; 1000ms &middot; Pay Fail &gt; 50% &middot; Outbox Lag &gt; 5s</span>
            <select id="alert-sev-filter" class="bg-canvas border border-hairline rounded-md px-2.5 py-1 text-xs text-zinc-200">
              <option value="ALL">All Severities</option>
              <option value="CRITICAL">Critical</option>
              <option value="WARNING">Warning</option>
            </select>
          </div>
        </div>
        <div id="alerts-table-body"></div>
      </section>
    </div>
  `;

  apiRequest('/api/v1/health', { skipAuth: true }).then((hRes) => {
    if (!destroyed && hRes.ok) {
      const nodeEl = content.querySelector('#mon-node');
      if (nodeEl) nodeEl.textContent = hRes.data?.replica || hRes.data?.status || 'healthy';
    }
  });

  function kpiAccent(val, warn, crit) {
    if (val >= crit) return 'border-l-2 border-l-rose-500 bg-rose-950/15';
    if (val >= warn) return 'border-l-2 border-l-amber-500 bg-amber-950/15';
    return 'border-l-2 border-l-zinc-700 bg-surface';
  }

  function renderKpiRibbon(p) {
    const ribbon = content.querySelector('#kpi-ribbon');
    if (!ribbon) return;
    if (!p) {
      ribbon.innerHTML = Array.from({ length: 7 })
        .map(
          () => `<div class="p-3 rounded-md border border-hairline bg-surface"><div class="text-[10px] text-zinc-500">No data</div><div class="text-base font-mono text-zinc-500 mt-1">—</div></div>`
        )
        .join('');
      return;
    }

    const errPct = Number((p.error_rate || 0) * 100);
    const payFailPct = Number((p.payment_failure_rate || 0) * 100);
    const attempts = Number(p.booking_attempt_count || 0);
    const conflicts = Number(p.booking_failure_count || 0);
    const bookSuccessPct = attempts > 0 ? ((attempts - conflicts) / attempts) * 100 : 100;

    const repEl = content.querySelector('#mon-replicas');
    if (repEl) repEl.textContent = String(p.replicas ?? '—');

    const items = [
      { label: 'Requests / s', val: `${Number(p.rps || 0)}`, unit: 'req/s', cls: 'border-l-2 border-l-indigo-500 bg-surface' },
      { label: 'p50 / p95', val: `${Number(p.p50_ms || 0).toFixed(0)} / ${Number(p.p95_ms || 0).toFixed(0)}`, unit: 'ms', cls: kpiAccent(p.p95_ms || 0, 300, 1000) },
      { label: 'p99 Latency', val: `${Number(p.p99_ms || 0).toFixed(0)}`, unit: 'ms', cls: kpiAccent(p.p99_ms || 0, 500, 1000) },
      { label: 'HTTP 5xx Rate', val: `${errPct.toFixed(2)}%`, unit: `${p.error_5xx_count || 0} err/s`, cls: kpiAccent(errPct, 1, 5) },
      { label: 'Active WS', val: `${Number(p.ws_connections || 0)}`, unit: 'conns', cls: 'border-l-2 border-l-emerald-500 bg-surface' },
      { label: 'Booking Success', val: attempts > 0 ? `${bookSuccessPct.toFixed(0)}%` : '100%', unit: `${conflicts} conflicts/s`, cls: kpiAccent(conflicts, 5, 25) },
      { label: 'Payment Failures', val: `${Number(p.payment_failure_count || 0)}/s`, unit: `${payFailPct.toFixed(1)}% fail`, cls: kpiAccent(payFailPct, 10, 50) },
    ];

    ribbon.innerHTML = items
      .map(
        (c) => `
      <div class="p-3 rounded-md border border-hairline ${c.cls}">
        <div class="text-[10px] font-medium uppercase tracking-wider text-zinc-400">${escapeHtml(c.label)}</div>
        <div class="text-base font-mono font-semibold text-zinc-100 mt-1">${escapeHtml(c.val)}</div>
        <div class="text-[10px] font-mono text-zinc-500 mt-0.5">${escapeHtml(c.unit)}</div>
      </div>`
      )
      .join('');
  }

  function makeChartOptions(yUnit) {
    return {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: '#A1A1AA', boxWidth: 10, boxHeight: 2, font: { size: 11 } } },
        tooltip: {
          backgroundColor: '#111114',
          borderColor: '#32323A',
          borderWidth: 1,
          titleColor: '#F4F4F5',
          bodyColor: '#D4D4D8',
          titleFont: { family: 'JetBrains Mono', size: 11 },
          bodyFont: { family: 'JetBrains Mono', size: 11 },
        },
      },
      scales: {
        x: { ticks: { color: '#71717A', maxTicksLimit: 7, font: { family: 'JetBrains Mono', size: 10 } }, grid: { color: '#18181C' } },
        y: {
          beginAtZero: true,
          title: { display: true, text: yUnit, color: '#71717A', font: { size: 10 } },
          ticks: { color: '#71717A', maxTicksLimit: 5, font: { family: 'JetBrains Mono', size: 10 } },
          grid: { color: '#222228' },
        },
      },
    };
  }

  function initCharts() {
    if (typeof window.Chart === 'undefined') return;

    const cThroughput = new window.Chart(content.querySelector('#chart-throughput'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          { label: 'RPS (req/s)', data: [], borderColor: '#6366F1', backgroundColor: 'rgba(99,102,241,0.12)', borderWidth: 1.6, fill: true, tension: 0.2, pointRadius: 0 },
          { label: 'Active WS', data: [], borderColor: '#10B981', borderWidth: 1.5, tension: 0.2, pointRadius: 0 },
        ],
      },
      options: makeChartOptions('count'),
    });

    const cLatency = new window.Chart(content.querySelector('#chart-latency'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          { label: 'p50 (ms)', data: [], borderColor: '#71717A', borderWidth: 1.4, tension: 0.2, pointRadius: 0 },
          { label: 'p95 (ms)', data: [], borderColor: '#F59E0B', borderWidth: 1.5, tension: 0.2, pointRadius: 0 },
          { label: 'p99 (ms)', data: [], borderColor: '#EF4444', borderWidth: 1.6, tension: 0.2, pointRadius: 0 },
        ],
      },
      options: makeChartOptions('ms'),
    });

    const cBookings = new window.Chart(content.querySelector('#chart-bookings'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          { label: 'Booking Attempts/s', data: [], borderColor: '#0EA5E9', backgroundColor: 'rgba(14,165,233,0.1)', borderWidth: 1.5, fill: true, tension: 0.2, pointRadius: 0 },
          { label: 'Seat Lock Conflicts/s', data: [], borderColor: '#F59E0B', borderWidth: 1.5, tension: 0.2, pointRadius: 0 },
        ],
      },
      options: makeChartOptions('events/s'),
    });

    const cErrors = new window.Chart(content.querySelector('#chart-errors'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          { label: 'HTTP 5xx Rate (%)', data: [], borderColor: '#EF4444', backgroundColor: 'rgba(239,68,68,0.1)', borderWidth: 1.6, fill: true, tension: 0.2, pointRadius: 0 },
          { label: 'Payment Fail Rate (%)', data: [], borderColor: '#F59E0B', borderWidth: 1.5, tension: 0.2, pointRadius: 0 },
        ],
      },
      options: makeChartOptions('%'),
    });

    charts = [cThroughput, cLatency, cBookings, cErrors];
  }

  function updateCharts() {
    const emptyBox = content.querySelector('#mon-empty');
    const gridBox = content.querySelector('#mon-charts-grid');
    if (!points.length) {
      emptyBox.classList.remove('hidden');
      emptyBox.innerHTML = emptyStateHtml({
        icon: 'monitoring',
        title: 'No telemetry recorded for this window yet',
        description: 'Live 1-second buckets will populate automatically as requests arrive.',
      });
      gridBox.classList.add('hidden');
      return;
    }
    emptyBox.classList.add('hidden');
    gridBox.classList.remove('hidden');

    if (!charts.length || document.visibilityState === 'hidden') return;
    const labels = points.map((p) => formatTimeOnly(p.ts_second));

    const [c1, c2, c3, c4] = charts;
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
    c3.data.datasets[0].data = points.map((p) => Number(p.booking_attempt_count || 0));
    c3.data.datasets[1].data = points.map((p) => Number(p.booking_failure_count || 0));
    c3.update('none');

    c4.data.labels = labels;
    c4.data.datasets[0].data = points.map((p) => Number(((p.error_rate || 0) * 100).toFixed(2)));
    c4.data.datasets[1].data = points.map((p) => Number(((p.payment_failure_rate || 0) * 100).toFixed(2)));
    c4.update('none');
  }

  function renderAlertsList() {
    const acked = getAckSet();
    const filtered = alerts.filter((a) => sevFilter === 'ALL' || String(a.severity).toUpperCase() === sevFilter);
    const countEl = content.querySelector('#alerts-badge-count');
    if (countEl) countEl.textContent = `${filtered.length} shown`;

    const body = content.querySelector('#alerts-table-body');
    if (!filtered.length) {
      body.innerHTML = `<div class="p-6 text-center text-xs text-zinc-500">No anomaly alerts triggered in this filter view.</div>`;
      return;
    }

    body.innerHTML = `
      <div class="divide-y divide-hairline text-xs">
        ${filtered
          .map((a) => {
            const isCrit = String(a.severity).toUpperCase() === 'CRITICAL';
            const isAck = acked.has(a.id);
            return `
              <div class="px-4 py-3 flex flex-wrap items-start justify-between gap-3 ${isAck ? 'opacity-55' : ''}">
                <div class="space-y-1 min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-2 tabular-nums">
                    ${badgeHtml(a.severity, isCrit ? 'red' : 'amber')}
                    <span class="font-mono font-semibold text-zinc-100">${escapeHtml(a.alert_type)}</span>
                    <span class="font-mono text-[11px] text-zinc-500">${escapeHtml(formatDateTime(a.created_at))} (${escapeHtml(formatRelativeTime(a.created_at))})</span>
                  </div>
                  <p class="text-zinc-300">${escapeHtml(a.message)}</p>
                  ${a.details ? `<details class="text-[11px] text-zinc-500"><summary class="cursor-pointer hover:text-zinc-300">Metric payload</summary><pre class="mt-1 p-2 rounded bg-canvas border border-hairline font-mono overflow-x-auto text-zinc-400">${escapeHtml(JSON.stringify(a.details, null, 2))}</pre></details>` : ''}
                </div>
                <div>
                  ${isAck
                    ? `<span class="text-[11px] text-emerald-400 font-medium">Acknowledged</span>`
                    : `<button type="button" data-ack-id="${a.id}" class="px-2.5 py-1 rounded-md bg-subtle hover:bg-zinc-800 border border-stroke text-[11px] text-zinc-200">Acknowledge</button>`}
                </div>
              </div>`;
          })
          .join('')}
      </div>`;

    body.querySelectorAll('button[data-ack-id]').forEach((btn) => {
      btn.onclick = () => {
        const set = getAckSet();
        set.add(Number(btn.dataset.ackId));
        saveAckSet(set);
        renderAlertsList();
      };
    });
  }

  async function loadHistoryAndAlerts() {
    const [mRes, aRes] = await Promise.all([
      apiRequest(`/api/v1/monitoring/metrics?seconds=${rangeSeconds}`),
      apiRequest('/api/v1/monitoring/alerts?limit=50'),
    ]);
    if (destroyed) return;

    if (mRes.ok) {
      points = (mRes.data?.series || []).slice(-Math.min(rangeSeconds, 360));
      if (points.length) {
        const latest = points[points.length - 1];
        lastTickIso = latest.ts_second;
        lastReceivedMs = Date.now();
        renderKpiRibbon(latest);
      } else {
        renderKpiRibbon(null);
      }
      updateCharts();
    }

    if (aRes.ok) {
      alerts = unwrapList(aRes.data);
      renderAlertsList();
    }
  }

  initCharts();
  await loadHistoryAndAlerts();
  if (destroyed) return () => {};

  const freshnessTimer = setInterval(() => {
    const tsEl = content.querySelector('#mon-last-ts');
    const ageEl = content.querySelector('#mon-age');
    if (tsEl) tsEl.textContent = lastTickIso ? formatTimeOnly(lastTickIso) : '—';
    if (ageEl) ageEl.textContent = lastReceivedMs ? `(${Math.max(0, Math.floor((Date.now() - lastReceivedMs) / 1000))}s ago)` : '';
  }, 1000);

  // Range pills
  content.querySelectorAll('#mon-range-pills button[data-sec]').forEach((btn) => {
    btn.onclick = () => {
      rangeSeconds = Number(btn.dataset.sec);
      content.querySelectorAll('#mon-range-pills button[data-sec]').forEach((b) => {
        const active = Number(b.dataset.sec) === rangeSeconds;
        b.className = `px-2.5 py-1 rounded ${active ? 'bg-subtle text-zinc-100 font-medium border border-stroke/60' : 'text-zinc-400 hover:text-zinc-200'}`;
      });
      loadHistoryAndAlerts();
    };
  });

  content.querySelector('#btn-pause-live').onclick = (e) => {
    paused = !paused;
    e.currentTarget.textContent = paused ? 'Resume Stream' : 'Pause Stream';
    e.currentTarget.classList.toggle('border-amber-500', paused);
    e.currentTarget.classList.toggle('text-amber-300', paused);
  };

  content.querySelector('#alert-sev-filter').onchange = (e) => {
    sevFilter = e.target.value;
    renderAlertsList();
  };

  // Live WebSocket stream (exact backend frame: { type: 'metrics_1s', data } & { type: 'alert', data })
  wsClient = new ManagedWebSocket({
    buildUrl: () => '/ws/admin/monitoring',
    onMessage: (msg) => {
      if ((msg.type === 'metrics_1s' || msg.type === 'metrics_tick') && msg.data) {
        lastTickIso = msg.data.ts_second || new Date().toISOString();
        lastReceivedMs = Date.now();
        if (paused) return;

        // Deduplicate or replace matching ts_second bucket
        const idx = points.findIndex((p) => p.ts_second === msg.data.ts_second);
        if (idx >= 0) points[idx] = msg.data;
        else points.push(msg.data);

        const cap = Math.min(rangeSeconds, 360);
        if (points.length > cap) points = points.slice(-cap);
        renderKpiRibbon(msg.data);
        updateCharts();
      } else if (msg.type === 'alert' && msg.data) {
        alerts = [msg.data, ...alerts.filter((a) => a.id !== msg.data.id)].slice(0, 80);
        renderAlertsList();
        showToast(`Alert: ${msg.data.alert_type}`, msg.data.message, msg.data.severity === 'CRITICAL' ? 'err' : 'warn');
      }
    },
    onStatus: (state, detail) => {
      const dot = content.querySelector('#mon-ws-dot');
      const txt = content.querySelector('#mon-ws-text');
      if (!dot || !txt) return;
      txt.textContent = state === 'live' ? 'Live 1s Stream' : detail || state;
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

/** Backwards-compatible alias for #/admin/alerts -> opens Monitoring scrolled to alerts. */
export async function renderAdminAlerts() {
  const cleanup = await renderAdminMonitoring();
  document.getElementById('alerts-panel')?.scrollIntoView({ behavior: 'smooth' });
  return cleanup;
}

/* ============================================================================
 * 3. DISTRIBUTED SYSTEM LOGS / REQUEST TRACER (#/ops/logs)
 * ============================================================================ */
export async function renderAdminTrace(queryParams = new URLSearchParams()) {
  if (!requireAdmin()) return () => {};
  const alertStripHtml = await fetchAdminAlertStrip();
  const initialReqId = queryParams.get('request_id') || '';

  const content = renderOpsShell({
    activeRoute: '#/ops/logs',
    title: 'System Logs & Request Tracer',
    description: 'Trace execution timelines across FastAPI replicas, background workers, and the payment gateway by X-Request-Id.',
    breadcrumbs: [{ label: 'Operations', href: '#/ops/overview' }, { label: 'System Logs' }],
    alertStripHtml,
  });

  const recent = getRecentRequestIds();

  content.innerHTML = `
    <div class="space-y-4">
      <div class="bg-surface border border-hairline rounded-lg p-4 space-y-3">
        <form id="trace-form" class="flex flex-wrap gap-2">
          <div class="relative flex-1 min-w-[240px]">
            <span class="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500">${iconSvg('search', 'w-3.5 h-3.5')}</span>
            <input id="inp-trace-id" type="text" value="${escapeHtml(initialReqId)}" placeholder="Enter X-Request-Id (UUID)..."
              class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md pl-8 pr-3 py-2 font-mono text-xs text-zinc-100" />
          </div>
          <button type="submit" class="px-4 py-2 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">Trace Request</button>
        </form>

        ${recent.length ? `
          <div class="space-y-1.5">
            <div class="text-[11px] text-zinc-500">Recent requests captured in this browser session:</div>
            <div class="flex flex-wrap gap-1.5">
              ${recent
                .slice(0, 8)
                .map(
                  (r) => `
                <button type="button" data-pick-req="${escapeHtml(r.id)}"
                  class="px-2 py-1 rounded bg-canvas hover:bg-subtle border border-hairline text-[11px] font-mono text-zinc-300 tabular-nums transition">
                  ${escapeHtml(r.label)} &middot; ${escapeHtml(shortId(r.id))}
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
      out.innerHTML = emptyStateHtml({
        icon: 'logs',
        title: 'Enter a Request ID to trace',
        description: 'Paste any X-Request-Id from an API response header or click a recent request chip above.',
      });
      return;
    }

    out.innerHTML = skeletonHtml(4, 'h-12');
    const res = await apiRequest(`/api/v1/admin/logs?request_id=${encodeURIComponent(id)}`);
    if (!res.ok) {
      out.innerHTML = errorStateHtml({ message: res.errorMessage });
      return;
    }

    // Exact backend contract: top-level Array of ServiceLogResponse ({ service_name, timestamp, level, method, path, status_code, message, parent_request_id, job_id })
    const items = unwrapList(res.data);
    if (!items.length) {
      out.innerHTML = emptyStateHtml({
        icon: 'logs',
        title: `No persisted logs found yet for ${shortId(id)}`,
        description: 'Service logs stream via Redis Streams and flush to PostgreSQL in 1-second batches. Retry in a moment if the request just completed.',
        actionHtml: `<button type="button" id="btn-retry-trace" class="px-3 py-1.5 rounded-md bg-subtle border border-stroke text-xs text-zinc-200">Retry Lookup</button>`,
      });
      out.querySelector('#btn-retry-trace')?.addEventListener('click', () => runTrace(id));
      return;
    }

    const services = Array.from(new Set(items.map((l) => l.service_name || l.service || 'service')));
    const rootApi = items.find((l) => l.path) || items[0];
    const t0 = new Date(items[0].timestamp || items[0].created_at).getTime();
    let durationLabel = '—';
    for (const l of items) {
      const m = String(l.message || '').match(/duration_ms=([\d.]+)/);
      if (m) {
        durationLabel = `${Number(m[1]).toFixed(1)} ms`;
        break;
      }
    }
    const svcTone = (s) => (s.includes('api') ? 'blue' : s.includes('worker') ? 'amber' : s.includes('payment') ? 'green' : 'gray');

    out.innerHTML = `
      <div class="space-y-4 tabular-nums">
        <!-- Execution Summary Strip -->
        <div class="grid grid-cols-2 sm:grid-cols-4 divide-x divide-hairline bg-surface border border-hairline rounded-lg text-xs">
          <div class="p-3.5"><div class="text-[10px] uppercase text-zinc-500">HTTP Target</div><div class="font-mono text-zinc-100 mt-1 truncate">${escapeHtml(`${rootApi.method || '—'} ${rootApi.path || ''}`)}</div></div>
          <div class="p-3.5"><div class="text-[10px] uppercase text-zinc-500">Status Code</div><div class="font-mono text-zinc-100 mt-1">${escapeHtml(rootApi.status_code ?? '—')}</div></div>
          <div class="p-3.5"><div class="text-[10px] uppercase text-zinc-500">Measured Latency</div><div class="font-mono text-indigo-300 mt-1">${escapeHtml(durationLabel)}</div></div>
          <div class="p-3.5"><div class="text-[10px] uppercase text-zinc-500">Services (${services.length})</div><div class="flex flex-wrap gap-1 mt-1">${services.map((s) => badgeHtml(s, svcTone(s))).join('')}</div></div>
        </div>

        <!-- Chronological Execution Timeline -->
        <div class="bg-surface border border-hairline rounded-lg divide-y divide-hairline">
          ${items
            .map((l) => {
              const svc = l.service_name || l.service || 'service';
              const ts = l.timestamp || l.created_at;
              const offsetMs = Math.max(0, new Date(ts).getTime() - t0);
              const lvl = String(l.level || 'INFO').toUpperCase();
              const lvlTone = lvl === 'ERROR' ? 'red' : lvl === 'WARNING' ? 'amber' : 'gray';
              return `
                <details class="p-3.5 group">
                  <summary class="cursor-pointer list-none flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div class="flex flex-wrap items-center gap-2 min-w-0">
                      <span class="font-mono text-[11px] text-zinc-500 w-16">+${offsetMs}ms</span>
                      ${badgeHtml(svc, svcTone(svc))}
                      ${badgeHtml(lvl, lvlTone)}
                      <span class="font-mono text-zinc-200 truncate max-w-xl">${escapeHtml(l.message || `${l.method || ''} ${l.path || ''}`)}</span>
                    </div>
                    <span class="font-mono text-[11px] text-zinc-500">${escapeHtml(formatTimeOnly(ts))}</span>
                  </summary>
                  <div class="mt-3 p-3 rounded-md bg-canvas border border-hairline font-mono text-[11px] text-zinc-300 space-y-1 overflow-x-auto">
                    <div>timestamp: ${escapeHtml(ts)}</div>
                    <div>event_uid: ${escapeHtml(l.event_uid || '—')}</div>
                    <div>request_id: ${escapeHtml(l.request_id)}</div>
                    ${l.parent_request_id ? `<div>parent_request_id: ${escapeHtml(l.parent_request_id)}</div>` : ''}
                    ${l.job_id ? `<div>job_id: ${escapeHtml(l.job_id)}</div>` : ''}
                    ${l.method || l.path ? `<div>http: ${escapeHtml(l.method || '')} ${escapeHtml(l.path || '')} (${escapeHtml(l.status_code ?? '')})</div>` : ''}
                  </div>
                </details>`;
            })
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

  await runTrace(initialReqId);
  return () => {};
}

/* ============================================================================
 * 4. USER & ROLE DIRECTORY (#/ops/users)
 * ============================================================================ */
export async function renderAdminUsers() {
  if (!requireAdmin()) return () => {};
  const me = getUser();
  const alertStripHtml = await fetchAdminAlertStrip();

  const content = renderOpsShell({
    activeRoute: '#/ops/users',
    title: 'Users & Access Control',
    description: 'Manage account roles and activation status. Modifications bump auth_version and revoke active sessions immediately.',
    breadcrumbs: [{ label: 'Operations', href: '#/ops/overview' }, { label: 'Users' }],
    alertStripHtml,
  });

  content.innerHTML = `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="relative w-64">
          <span class="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500">${iconSvg('search', 'w-3.5 h-3.5')}</span>
          <input id="user-search" type="search" placeholder="Search email or role..."
            class="w-full bg-surface border border-hairline focus:border-indigo-500 focus:outline-none rounded-md pl-8 pr-3 py-1.5 text-xs text-zinc-100" />
        </div>
        <span id="user-count" class="text-xs text-zinc-500 tabular-nums"></span>
      </div>
      <div id="users-table-wrap" class="bg-surface border border-hairline rounded-lg overflow-hidden">
        <div class="p-4">${skeletonHtml(5, 'h-10')}</div>
      </div>
    </div>
  `;

  let users = [];
  let q = '';

  async function loadUsers() {
    const res = await apiRequest('/api/v1/admin/users');
    if (!res.ok) {
      content.querySelector('#users-table-wrap').innerHTML = `<div class="p-4">${errorStateHtml({ message: res.errorMessage })}</div>`;
      return;
    }
    users = unwrapList(res.data);
    renderTable();
  }

  function confirmUserUpdate(targetUser, patch, summaryText) {
    const modal = openModal({
      title: 'Confirm Account Change',
      subtitle: targetUser.email,
      bodyHtml: `
        <div class="space-y-3">
          <p>${escapeHtml(summaryText)}</p>
          <div class="p-3 rounded-md bg-amber-500/10 border border-amber-500/30 text-amber-200 leading-relaxed">
            Applying this change increments <code>auth_version</code>, clears Redis auth cache, and immediately signs <strong>${escapeHtml(targetUser.email)}</strong> out of all HTTP and WebSocket sessions.
          </div>
        </div>`,
      footerHtml: `
        <button type="button" id="btn-cancel-u" class="px-3 py-1.5 rounded-md bg-subtle text-xs text-zinc-300">Cancel</button>
        <button type="button" id="btn-confirm-u" class="px-3.5 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">Apply Change</button>`,
    });
    modal.querySelector('#btn-cancel-u').onclick = () => {
      closeModal();
      renderTable();
    };
    modal.querySelector('#btn-confirm-u').onclick = async (e) => {
      await withButtonLoading(e.currentTarget, 'Applying...', async () => {
        const res = await apiRequest(`/api/v1/admin/users/${targetUser.id}`, { method: 'PATCH', json: patch });
        closeModal();
        if (!res.ok) {
          showToast('Change rejected', res.errorMessage, 'err', res.reqId);
          renderTable();
          return;
        }
        showToast('Account updated', `${targetUser.email} sessions revoked.`, 'ok', res.reqId);
        await loadUsers();
      });
    };
  }

  function renderTable() {
    const filtered = users.filter((u) => !q || `${u.email} ${u.role}`.toLowerCase().includes(q));
    content.querySelector('#user-count').textContent = `${filtered.length} account(s)`;

    content.querySelector('#users-table-wrap').innerHTML = `
      <div class="overflow-x-auto">
        <table class="ops-table w-full text-left text-xs tabular-nums">
          <thead class="bg-canvas/60 border-b border-hairline text-[11px] font-medium text-zinc-400">
            <tr>
              <th class="px-4 py-2.5">ID</th>
              <th class="px-4 py-2.5">Email</th>
              <th class="px-4 py-2.5">Role</th>
              <th class="px-4 py-2.5">Status</th>
              <th class="px-4 py-2.5">Auth Ver</th>
              <th class="px-4 py-2.5">Created</th>
              <th class="px-4 py-2.5 text-right">Access</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-hairline">
            ${filtered
              .map((u) => {
                const isSelf = u.id === me?.id;
                return `
                  <tr class="hover:bg-subtle/40">
                    <td class="px-4 py-2.5 font-mono text-zinc-500">#${u.id}</td>
                    <td class="px-4 py-2.5 font-medium text-zinc-100">
                      ${escapeHtml(u.email)}
                      ${isSelf ? `<span class="ml-1.5 text-[10px] font-mono text-indigo-400">(current)</span>` : ''}
                    </td>
                    <td class="px-4 py-2.5">
                      <select data-role-user="${u.id}" ${isSelf ? 'disabled title="Self-demotion is prohibited"' : ''}
                        class="bg-canvas border border-hairline rounded px-2 py-1 text-xs text-zinc-200 disabled:opacity-45">
                        ${['admin', 'user', 'viewer'].map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r.toUpperCase()}</option>`).join('')}
                      </select>
                    </td>
                    <td class="px-4 py-2.5">${badgeHtml(u.is_active ? 'Active' : 'Suspended', u.is_active ? 'green' : 'red', u.is_active)}</td>
                    <td class="px-4 py-2.5 font-mono text-zinc-400">v${u.auth_version ?? 1}</td>
                    <td class="px-4 py-2.5 font-mono text-[11px] text-zinc-400">${escapeHtml(formatDateTime(u.created_at))}</td>
                    <td class="px-4 py-2.5 text-right">
                      <button type="button" data-toggle-user="${u.id}" ${isSelf ? 'disabled title="Self-deactivation is prohibited"' : ''}
                        class="px-2.5 py-1 rounded text-[11px] font-medium disabled:opacity-35 ${
                          u.is_active ? 'hover:bg-rose-950/60 text-rose-400 border border-rose-900/60' : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                        }">
                        ${u.is_active ? 'Deactivate' : 'Reactivate'}
                      </button>
                    </td>
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`;

    content.querySelectorAll('select[data-role-user]').forEach((sel) => {
      sel.onchange = () => {
        const u = users.find((x) => x.id === Number(sel.dataset.roleUser));
        if (u && sel.value !== u.role) {
          confirmUserUpdate(u, { role: sel.value }, `Change role for ${u.email} from ${u.role.toUpperCase()} to ${sel.value.toUpperCase()}?`);
        }
      };
    });
    content.querySelectorAll('button[data-toggle-user]').forEach((btn) => {
      btn.onclick = () => {
        const u = users.find((x) => x.id === Number(btn.dataset.toggleUser));
        if (u) {
          const next = !u.is_active;
          confirmUserUpdate(u, { is_active: next }, next ? `Reactivate ${u.email}?` : `Deactivate ${u.email} and block future sign-ins?`);
        }
      };
    });
  }

  content.querySelector('#user-search').oninput = (e) => {
    q = e.target.value.trim().toLowerCase();
    renderTable();
  };

  await loadUsers();
  return () => {};
}

/* ============================================================================
 * 5. WORKSPACE & SESSION SETTINGS (#/ops/settings)
 * ============================================================================ */
export async function renderSettingsPage() {
  const user = getUser();
  const content = renderOpsShell({
    activeRoute: '#/ops/settings',
    title: 'Settings',
    description: 'Verified session profile and workspace display preferences.',
    breadcrumbs: [{ label: 'Operations', href: '#/ops/overview' }, { label: 'Settings' }],
  });

  const currentTz = getLocalTimeZone();
  const currentDensity = getTableDensity();
  const tzOptions = ['Asia/Taipei', 'UTC', 'Asia/Tokyo', 'Asia/Singapore', 'America/New_York', 'America/Los_Angeles', 'Europe/London'];
  if (!tzOptions.includes(currentTz)) tzOptions.unshift(currentTz);

  content.innerHTML = `
    <div class="max-w-2xl space-y-6 text-xs">
      <!-- Authenticated Profile -->
      <section class="bg-surface border border-hairline rounded-lg divide-y divide-hairline">
        <div class="px-5 py-3.5">
          <h2 class="text-xs font-semibold text-zinc-100">Authenticated Account</h2>
          <p class="text-[11px] text-zinc-500 mt-0.5">Identity and role enforced by backend token validation (/api/v1/auth/me).</p>
        </div>
        <div class="px-5 py-3.5 grid grid-cols-3 gap-2 items-center">
          <span class="text-zinc-400">Email</span>
          <span class="col-span-2 font-mono text-zinc-100">${escapeHtml(user?.email || '—')}</span>
        </div>
        <div class="px-5 py-3.5 grid grid-cols-3 gap-2 items-center">
          <span class="text-zinc-400">Assigned Role</span>
          <span class="col-span-2">${badgeHtml((user?.role || '').toUpperCase(), user?.role === 'admin' ? 'amber' : user?.role === 'viewer' ? 'green' : 'blue')}</span>
        </div>
        <div class="px-5 py-3.5 grid grid-cols-3 gap-2 items-center">
          <span class="text-zinc-400">Account ID</span>
          <span class="col-span-2 font-mono text-zinc-300 tabular-nums">#${escapeHtml(user?.id ?? '—')}</span>
        </div>
      </section>

      <!-- Workspace Display Preferences -->
      <section class="bg-surface border border-hairline rounded-lg divide-y divide-hairline">
        <div class="px-5 py-3.5">
          <h2 class="text-xs font-semibold text-zinc-100">Workspace Preferences</h2>
          <p class="text-[11px] text-zinc-500 mt-0.5">Saved locally in this browser and applied across timestamps, tables, and Excel report defaults.</p>
        </div>
        <div class="px-5 py-4 grid sm:grid-cols-3 gap-3 items-center">
          <div>
            <div class="font-medium text-zinc-200">Display &amp; Report Timezone</div>
            <div class="text-[11px] text-zinc-500">Used for schedules and report exports</div>
          </div>
          <div class="sm:col-span-2">
            <select id="pref-tz" class="w-full max-w-xs bg-canvas border border-hairline rounded-md px-3 py-1.5 text-xs text-zinc-100">
              ${tzOptions.map((tz) => `<option value="${escapeHtml(tz)}" ${tz === currentTz ? 'selected' : ''}>${escapeHtml(tz)}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="px-5 py-4 grid sm:grid-cols-3 gap-3 items-center">
          <div>
            <div class="font-medium text-zinc-200">Table Row Density</div>
            <div class="text-[11px] text-zinc-500">Adjust spacing in Operations tables</div>
          </div>
          <div class="sm:col-span-2 flex gap-2">
            <button type="button" data-density="comfortable" class="px-3 py-1.5 rounded-md border text-xs ${
              currentDensity === 'comfortable' ? 'bg-subtle border-stroke text-zinc-100 font-medium' : 'bg-canvas border-hairline text-zinc-400'
            }">Comfortable</button>
            <button type="button" data-density="compact" class="px-3 py-1.5 rounded-md border text-xs ${
              currentDensity === 'compact' ? 'bg-subtle border-stroke text-zinc-100 font-medium' : 'bg-canvas border-hairline text-zinc-400'
            }">Compact</button>
          </div>
        </div>
      </section>

      <!-- Session Security -->
      <section class="bg-surface border border-hairline rounded-lg p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="font-semibold text-zinc-100">Active Session</div>
          <p class="text-[11px] text-zinc-500 mt-0.5">Signing out immediately blacklists your current JWT in Redis and closes active WebSockets.</p>
        </div>
        <button type="button" id="btn-settings-logout" class="px-3.5 py-1.5 rounded-md border border-rose-800/80 hover:bg-rose-950/60 text-xs font-medium text-rose-300">
          Sign Out of This Session
        </button>
      </section>
    </div>
  `;

  content.querySelector('#pref-tz').onchange = (e) => {
    setPreferredTimeZone(e.target.value);
    showToast('Timezone updated', `Timestamps will display in ${e.target.value}.`, 'ok');
  };

  content.querySelectorAll('button[data-density]').forEach((btn) => {
    btn.onclick = () => {
      setTableDensity(btn.dataset.density);
      renderSettingsPage();
      showToast('Table density updated', `Switched to ${btn.dataset.density} rows.`, 'ok');
    };
  });

  content.querySelector('#btn-settings-logout').onclick = async () => {
    await logout();
    location.hash = '#/login?signed_out=1';
  };

  return () => {};
}
