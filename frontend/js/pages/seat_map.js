/** Live stadium seat map, WebSocket rAF batching, and 4-step booking stepper (#/events/:id). */

import { apiRequest } from '../api.js';
import { getUser, isViewer, canManageEvent, canReportEvent } from '../auth.js';
import { ManagedWebSocket, createRafBatcher } from '../realtime.js';
import { renderAppShell, badgeHtml, showToast, withButtonLoading, showSessionExpiredModal } from '../ui.js';
import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  calcServiceFee,
  getSaleWindowState,
} from '../utils.js';

/** Build a stable key for idempotency headers (fallback for older browsers). */
function newIdempotencyKey() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Format remaining milliseconds as MM:SS. */
function formatCountdown(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** Render the interactive Event Detail, Live Seat Map, and 4-Step Booking Flow. */
export async function renderSeatMapPage(eventId) {
  const user = getUser();
  const viewer = isViewer(user);
  let destroyed = false;

  const content = renderAppShell({
    activeRoute: '#/events',
    title: 'Loading Event...',
    breadcrumbs: [
      { label: 'Events', href: '#/events' },
      { label: `Event #${eventId}` },
    ],
  });
  content.innerHTML = `<div class="h-64 rounded-2xl bg-slate-900 border border-slate-800 animate-pulse"></div>`;

  const evRes = await apiRequest(`/api/v1/events/${eventId}`);
  if (destroyed) return () => {};
  if (!evRes.ok) {
    content.innerHTML = `
      <div class="bg-rose-950/50 border border-rose-800 rounded-xl p-6 text-center space-y-3">
        <div class="text-sm text-rose-200">${escapeHtml(evRes.errorMessage)}</div>
        <a href="#/events" class="inline-flex px-4 py-2 rounded-lg bg-slate-800 text-xs text-slate-200">Back to Events</a>
      </div>`;
    return () => {};
  }

  const ev = evRes.data;
  const zones = ev.zones || [];
  const saleState = getSaleWindowState(ev);
  const saleOpen = saleState.state === 'open';
  const canBook = !viewer && saleOpen;

  // Build header actions scoped to actual user permissions
  const headerActions = [
    canManageEvent(ev, user) && ev.status === 'DRAFT'
      ? `<a href="#/manage/events/${ev.id}/import" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Import Seats</a>`
      : '',
    canManageEvent(ev, user)
      ? `<a href="#/manage/events/${ev.id}/edit" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Edit Event</a>`
      : '',
    canReportEvent(ev, user)
      ? `<a href="#/reports?event_id=${ev.id}" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Sales Report</a>`
      : '',
  ].filter(Boolean).join('');

  const pageMount = renderAppShell({
    activeRoute: '#/events',
    title: ev.title,
    description: `${ev.venue} · ${ev.category} · Sale: ${formatDateTime(ev.sale_start_at)} – ${formatDateTime(ev.sale_end_at)}`,
    breadcrumbs: [
      { label: 'Events', href: '#/events' },
      { label: ev.title },
    ],
    actionsHtml: `${badgeHtml(saleState.label, saleState.tone)} ${headerActions}`,
  });

  // Page state
  let activeZone = zones[0]?.zone_code || '';
  let onlyAvailable = false;
  let rowJump = '';
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let lastSeq = 0;
  let nextCursor = null;

  const seatMap = new Map(); // seatId -> seat object
  const selectedIds = new Set();
  const myLockedSeatIds = new Set();
  const myOrderIds = new Set();
  let usedTickets = 0;
  let activeOrder = null; // Currently active PENDING_PAYMENT or just-completed order

  // Booking stepper state: 1=Choose, 2=Review, 3=Locked/Pay, 4=Processing/Result
  let step = 1;
  let pickMode = 'map'; // 'map' | 'best'
  let bestQty = 1;
  let paymentResultMode = 'success'; // 'success' | 'fail' (inside collapsed test options)
  let step4State = 'processing'; // 'processing' | 'paid' | 'failed' | 'expired' | 'cancelled'
  let mobileSheetOpen = false;

  let wsClient = null;
  let ttlInterval = null;
  let pollInterval = null;

  // Render page skeleton
  pageMount.innerHTML = `
    <div id="recovery-banner" class="hidden mb-4"></div>
    <div id="sr-announcer" class="sr-only" aria-live="polite"></div>

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      <!-- Left: Stadium Seat Map (8 cols on desktop) -->
      <div class="lg:col-span-8 bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden">
        <!-- Map Toolbar -->
        <div class="p-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2.5 bg-slate-900/90">
          <div id="zone-tabs" class="flex flex-wrap gap-1.5"></div>
          <div class="flex items-center gap-2 text-xs">
            <span id="ws-pill" class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-800 text-slate-300 border border-slate-700 font-mono text-[11px]">
              <span id="ws-dot" class="w-2 h-2 rounded-full bg-amber-400"></span>
              <span id="ws-label">Connecting...</span>
            </span>
          </div>
        </div>

        <!-- Filter & Zoom Controls -->
        <div class="px-3.5 py-2.5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs bg-slate-950/40">
          <div class="flex flex-wrap items-center gap-3">
            <label class="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
              <input id="chk-avail-only" type="checkbox" class="rounded bg-slate-900 border-slate-700 text-sky-500" />
              <span>Available only</span>
            </label>
            <div class="flex items-center gap-1.5">
              <label for="inp-row-jump" class="text-slate-400">Row:</label>
              <input id="inp-row-jump" type="text" placeholder="e.g. A" maxlength="6"
                class="w-16 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-xs text-slate-100 focus:outline-none focus:border-sky-500" />
            </div>
          </div>
          <div class="flex items-center gap-1">
            <button type="button" id="btn-zoom-out" class="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200" title="Zoom out">−</button>
            <span id="zoom-pct" class="px-2 font-mono text-[11px] text-slate-400">100%</span>
            <button type="button" id="btn-zoom-in" class="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200" title="Zoom in">+</button>
            <button type="button" id="btn-zoom-fit" class="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 ml-1">Reset</button>
          </div>
        </div>

        <!-- 6-State Color-Blind-Safe Legend -->
        <div class="px-3.5 py-2 border-b border-slate-800/70 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-slate-400 bg-slate-950/30">
          <span class="inline-flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-emerald-900/70 border border-emerald-500"></span>Available</span>
          <span class="inline-flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-sky-600 border border-sky-300"></span>Selected</span>
          <span class="inline-flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-amber-600/80 border border-amber-300"></span>Locked by you</span>
          <span class="inline-flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-amber-950 border border-amber-700 seat-pattern-locked"></span>Locked by others</span>
          <span class="inline-flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-slate-800 border border-slate-600 seat-pattern-sold"></span>Sold</span>
          <span class="inline-flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-slate-900 border border-slate-700 opacity-50"></span>Unavailable</span>
        </div>

        <!-- Interactive Pannable Stadium Viewport -->
        <div id="map-viewport" class="relative overflow-hidden bg-slate-950/70 min-h-[380px] max-h-[560px] p-5 cursor-grab active:cursor-grabbing select-none">
          <div id="map-canvas" class="origin-top transition-transform duration-75 space-y-5">
            <!-- Stage Banner -->
            <div class="max-w-md mx-auto py-2 rounded-b-3xl bg-gradient-to-b from-sky-900/50 to-slate-900 border border-sky-700/40 text-center text-[11px] font-semibold tracking-[0.25em] text-sky-300 uppercase">
              Main Stage
            </div>
            <!-- Seat Rows -->
            <div id="seat-rows" class="space-y-2.5 flex flex-col items-center"></div>
          </div>
        </div>

        <!-- Pagination Footer -->
        <div id="seat-footer" class="px-4 py-2.5 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
          <span id="seat-count-label">Loading seats...</span>
          <button type="button" id="btn-load-more-seats" class="hidden px-3 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200">Load More Seats</button>
        </div>
      </div>

      <!-- Right: 4-Step Booking Panel (4 cols on desktop) -->
      <aside id="booking-panel-desktop" class="hidden lg:block lg:col-span-4 bg-slate-900 border border-slate-800 rounded-2xl p-5 sticky top-6 space-y-4"></aside>
    </div>

    <!-- Mobile Sticky Checkout Bar + Expandable Bottom Sheet -->
    <div id="mobile-checkout-bar" class="lg:hidden fixed bottom-14 inset-x-0 z-30 px-3">
      <div class="bg-slate-900/95 backdrop-blur border border-slate-700 rounded-xl p-3 shadow-2xl flex items-center justify-between gap-3">
        <div id="mobile-bar-summary" class="text-xs text-slate-200">Select seats to book</div>
        <button type="button" id="btn-toggle-sheet" class="px-3.5 py-2 rounded-lg bg-sky-600 text-xs font-medium text-white shrink-0">Checkout</button>
      </div>
    </div>
    <div id="mobile-sheet" class="hidden lg:hidden fixed inset-0 z-40">
      <div id="mobile-sheet-backdrop" class="fixed inset-0 bg-black/70"></div>
      <div class="fixed bottom-0 inset-x-0 max-h-[82vh] overflow-y-auto bg-slate-900 border-t border-slate-700 rounded-t-2xl p-5 space-y-4">
        <div class="flex items-center justify-between">
          <span class="font-semibold text-sm text-slate-100">Ticket Checkout</span>
          <button type="button" id="btn-close-sheet" class="text-slate-400 text-lg">&times;</button>
        </div>
        <div id="booking-panel-mobile"></div>
      </div>
    </div>
  `;

  const announce = (msg) => {
    const el = pageMount.querySelector('#sr-announcer');
    if (el) el.textContent = msg;
  };

  /** Compute visual state & Tailwind classes for a single seat. */
  function getSeatVisual(seat) {
    const remainingQuota = Math.max(0, 4 - usedTickets);
    const isSelected = selectedIds.has(seat.id);
    const isMine = myLockedSeatIds.has(seat.id) && seat.status === 'LOCKED';

    if (seat.status === 'SOLD') {
      return {
        state: 'sold',
        disabled: true,
        label: 'Sold',
        cls: 'bg-slate-800 border-slate-600 text-slate-500 seat-pattern-sold cursor-not-allowed',
      };
    }
    if (isMine) {
      return {
        state: 'locked_mine',
        disabled: true,
        label: 'Locked by you',
        cls: 'bg-amber-600/80 border-amber-300 text-white ring-1 ring-amber-400/60 cursor-default',
      };
    }
    if (seat.status === 'LOCKED') {
      return {
        state: 'locked_other',
        disabled: true,
        label: 'Locked by another buyer',
        cls: 'bg-amber-950 border-amber-700 text-amber-400/60 seat-pattern-locked cursor-not-allowed',
      };
    }
    if (isSelected) {
      return {
        state: 'selected',
        disabled: false,
        label: 'Selected',
        cls: 'bg-sky-600 border-sky-300 text-white ring-2 ring-sky-400/70 scale-105',
      };
    }
    if (!canBook || remainingQuota <= 0) {
      return {
        state: 'unavailable',
        disabled: true,
        label: viewer ? 'View only' : !saleOpen ? 'Outside sale window' : 'Quota reached',
        cls: 'bg-slate-900 border-slate-700 text-slate-600 opacity-55 cursor-not-allowed',
      };
    }
    return {
      state: 'available',
      disabled: false,
      label: 'Available',
      cls: 'bg-emerald-950/80 hover:bg-emerald-800/80 border-emerald-500/80 text-emerald-200 cursor-pointer',
    };
  }

  /** Apply zoom and pan CSS transform to the stadium canvas. */
  function applyTransform() {
    const canvas = pageMount.querySelector('#map-canvas');
    if (canvas) canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
    const pct = pageMount.querySelector('#zoom-pct');
    if (pct) pct.textContent = `${Math.round(zoom * 100)}%`;
  }

  /** Render zone selector tabs. */
  function renderZoneTabs() {
    const container = pageMount.querySelector('#zone-tabs');
    if (!container) return;
    container.innerHTML = zones
      .map((z) => {
        const active = z.zone_code === activeZone;
        return `
          <button type="button" data-zone="${escapeHtml(z.zone_code)}"
            class="px-3 py-1.5 rounded-lg text-xs font-medium border transition ${
              active
                ? 'bg-sky-600/20 border-sky-500 text-sky-300'
                : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'
            }">
            Zone ${escapeHtml(z.zone_code)} · ${formatCurrency(z.price)}
          </button>`;
      })
      .join('');

    container.querySelectorAll('button[data-zone]').forEach((btn) => {
      btn.onclick = () => {
        if (btn.dataset.zone === activeZone) return;
        activeZone = btn.dataset.zone;
        renderZoneTabs();
        loadSeats(false);
      };
    });
  }

  /** Render the row-grouped stadium seat grid. */
  function renderSeatGrid() {
    const rowsEl = pageMount.querySelector('#seat-rows');
    const countEl = pageMount.querySelector('#seat-count-label');
    const loadMoreBtn = pageMount.querySelector('#btn-load-more-seats');
    if (!rowsEl) return;

    const seatsInZone = Array.from(seatMap.values()).filter((s) => s.zone_code === activeZone);
    const filtered = seatsInZone.filter((s) => {
      if (onlyAvailable && s.status !== 'AVAILABLE' && !selectedIds.has(s.id)) return false;
      if (rowJump && !s.row_label.toLowerCase().includes(rowJump.toLowerCase())) return false;
      return true;
    });

    const availCount = seatsInZone.filter((s) => s.status === 'AVAILABLE').length;
    if (countEl) {
      countEl.textContent = `Zone ${activeZone}: ${seatsInZone.length} loaded · ${availCount} available`;
    }
    if (loadMoreBtn) {
      loadMoreBtn.classList.toggle('hidden', !nextCursor);
    }

    if (!filtered.length) {
      rowsEl.innerHTML = `
        <div class="py-12 text-center text-xs text-slate-400">
          ${seatsInZone.length === 0 ? 'No seats have been imported for this zone yet.' : 'No seats match your current filter.'}
        </div>`;
      return;
    }

    // Group seats by row_label preserving order
    const byRow = new Map();
    for (const s of filtered) {
      if (!byRow.has(s.row_label)) byRow.set(s.row_label, []);
      byRow.get(s.row_label).push(s);
    }

    rowsEl.innerHTML = Array.from(byRow.entries())
      .map(([rowLabel, seats]) => {
        seats.sort((a, b) => Number(a.seat_number) - Number(b.seat_number) || String(a.seat_number).localeCompare(String(b.seat_number)));
        const btns = seats
          .map((s) => {
            const vis = getSeatVisual(s);
            const price = zones.find((z) => z.zone_code === s.zone_code)?.price ?? 0;
            return `
              <button type="button" data-seat-id="${s.id}" ${vis.disabled ? 'disabled' : ''}
                title="Zone ${escapeHtml(s.zone_code)} Row ${escapeHtml(s.row_label)} Seat ${escapeHtml(s.seat_number)} — ${vis.label} (${formatCurrency(price)})"
                aria-label="Zone ${escapeHtml(s.zone_code)} Row ${escapeHtml(s.row_label)} Seat ${escapeHtml(s.seat_number)}, ${vis.label}, ${formatCurrency(price)}"
                class="w-8 h-8 rounded-md border text-[11px] font-mono font-medium transition flex items-center justify-center ${vis.cls}">
                ${escapeHtml(s.seat_number)}
              </button>`;
          })
          .join('');

        return `
          <div class="flex items-center gap-2.5" data-row-label="${escapeHtml(rowLabel)}">
            <span class="w-7 text-right text-[11px] font-mono text-slate-500 shrink-0">${escapeHtml(rowLabel)}</span>
            <div class="flex flex-wrap gap-1.5 justify-center">${btns}</div>
            <span class="w-7 text-left text-[11px] font-mono text-slate-500 shrink-0">${escapeHtml(rowLabel)}</span>
          </div>`;
      })
      .join('');

    // Wire click & keyboard navigation on seat buttons
    rowsEl.querySelectorAll('button[data-seat-id]').forEach((btn) => {
      btn.onclick = () => toggleSeatSelection(Number(btn.dataset.seatId));
      btn.onkeydown = (e) => {
        if (e.key === 'ArrowRight') btn.nextElementSibling?.focus();
        if (e.key === 'ArrowLeft') btn.previousElementSibling?.focus();
      };
    });
  }

  /** Fast single-seat DOM update (used by rAF batcher for 60 FPS live updates). */
  function patchSeatButton(seatId) {
    const btn = pageMount.querySelector(`button[data-seat-id="${seatId}"]`);
    const seat = seatMap.get(seatId);
    if (!btn || !seat) return;
    const vis = getSeatVisual(seat);
    btn.disabled = vis.disabled;
    btn.className = `w-8 h-8 rounded-md border text-[11px] font-mono font-medium transition flex items-center justify-center ${vis.cls}`;
    const price = zones.find((z) => z.zone_code === seat.zone_code)?.price ?? 0;
    btn.title = `Zone ${seat.zone_code} Row ${seat.row_label} Seat ${seat.seat_number} — ${vis.label} (${formatCurrency(price)})`;
    btn.setAttribute('aria-label', `Zone ${seat.zone_code} Row ${seat.row_label} Seat ${seat.seat_number}, ${vis.label}, ${formatCurrency(price)}`);
  }

  /** Toggle a seat in the user's selection (respecting 4-ticket quota). */
  function toggleSeatSelection(seatId) {
    if (!canBook || step >= 3) return;
    const seat = seatMap.get(seatId);
    if (!seat || seat.status !== 'AVAILABLE') return;

    const remainingQuota = Math.max(0, 4 - usedTickets);
    if (selectedIds.has(seatId)) {
      selectedIds.delete(seatId);
      announce(`Deselected Row ${seat.row_label} Seat ${seat.seat_number}`);
    } else {
      if (selectedIds.size >= remainingQuota) {
        showToast('Quota limit', `You can select at most ${remainingQuota} more ticket(s) for this event (max 4 total).`, 'warn');
        return;
      }
      pickMode = 'map';
      selectedIds.add(seatId);
      announce(`Selected Row ${seat.row_label} Seat ${seat.seat_number}`);
    }
    patchSeatButton(seatId);
    renderBookingPanel();
  }

  /** Load user's existing orders for this event to compute quota & active holds. */
  async function loadUserEventOrders() {
    if (viewer) return;
    const res = await apiRequest(`/api/v1/orders?event_id=${eventId}&limit=50`);
    if (destroyed || !res.ok) return;
    const orders = res.data?.items || [];
    myLockedSeatIds.clear();
    myOrderIds.clear();
    usedTickets = 0;
    let pending = null;

    for (const o of orders) {
      myOrderIds.add(o.id);
      if (o.status === 'PAID' || o.status === 'PENDING_PAYMENT') {
        usedTickets += (o.seats || []).length;
      }
      if (o.status === 'PENDING_PAYMENT') {
        pending = o;
        for (const s of o.seats || []) myLockedSeatIds.add(s.seat_id);
      }
    }

    // Show recovery banner if user has an existing PENDING_PAYMENT hold
    const banner = pageMount.querySelector('#recovery-banner');
    if (banner) {
      if (pending && step < 3) {
        const msLeft = new Date(pending.expires_at).getTime() - Date.now();
        if (msLeft > 0) {
          banner.classList.remove('hidden');
          banner.innerHTML = `
            <div class="bg-amber-950/70 border border-amber-700/80 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div class="text-xs text-amber-100">
                <span class="font-semibold">Active Seat Hold Found:</span>
                Order #${pending.id} (${(pending.seats || []).length} seat(s), ${formatCurrency(pending.total_amount)}) expires in
                <span class="font-mono font-semibold">${formatCountdown(msLeft)}</span>.
              </div>
              <button type="button" id="btn-resume-hold" class="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-semibold">
                Resume Payment
              </button>
            </div>`;
          banner.querySelector('#btn-resume-hold').onclick = () => {
            activeOrder = pending;
            step = 3;
            banner.classList.add('hidden');
            startTtlCountdown();
            renderBookingPanel();
          };
        } else {
          banner.classList.add('hidden');
        }
      } else {
        banner.classList.add('hidden');
      }
    }

    renderSeatGrid();
    renderBookingPanel();
  }

  /** Fetch seats for the active zone (with optional cursor append). */
  async function loadSeats(append = false) {
    const params = new URLSearchParams({ limit: '240' });
    if (activeZone) params.set('zone_code', activeZone);
    if (append && nextCursor) params.set('cursor', nextCursor);

    const res = await apiRequest(`/api/v1/events/${eventId}/seats?${params}`);
    if (destroyed || !res.ok) return;

    if (!append) {
      for (const [id, s] of seatMap.entries()) {
        if (s.zone_code === activeZone) seatMap.delete(id);
      }
    }
    for (const s of res.data.items || []) {
      seatMap.set(s.id, s);
    }
    nextCursor = res.data.next_cursor || null;
    if (res.data.last_seq && res.data.last_seq > lastSeq) {
      lastSeq = res.data.last_seq;
    }
    renderSeatGrid();
  }

  /** Catch up missed seat deltas after a WS reconnect or slow-consumer 4000. */
  async function catchUpSeatEvents() {
    if (!lastSeq) return;
    const res = await apiRequest(`/api/v1/events/${eventId}/seat-events?after_seq=${lastSeq}`);
    if (destroyed || !res.ok) return;
    const items = res.data?.items || [];
    for (const evItem of items) {
      applySeatDelta(evItem);
    }
  }

  /** Apply one seat_status_changed delta in memory and return seatId. */
  function applySeatDelta(msg) {
    if (msg.seq && msg.seq > lastSeq) lastSeq = msg.seq;
    const seat = seatMap.get(msg.seat_id);
    if (seat) {
      seat.status = msg.status;
      if (msg.status !== 'AVAILABLE' && selectedIds.has(seat.id)) {
        selectedIds.delete(seat.id);
        showToast('Seat taken', `Row ${seat.row_label} Seat ${seat.seat_number} is no longer available.`, 'warn');
        renderBookingPanel();
      }
    }
  }

  /** Start the Step 3 live TTL countdown timer. */
  function startTtlCountdown() {
    clearInterval(ttlInterval);
    ttlInterval = setInterval(() => {
      if (destroyed || step !== 3 || !activeOrder) {
        clearInterval(ttlInterval);
        return;
      }
      const msLeft = new Date(activeOrder.expires_at).getTime() - Date.now();
      pageMount.querySelectorAll('[data-ttl-display]').forEach((el) => {
        el.textContent = formatCountdown(msLeft);
        el.classList.toggle('text-rose-400', msLeft < 60000);
      });
      if (msLeft <= 0) {
        clearInterval(ttlInterval);
        step = 4;
        step4State = 'expired';
        renderBookingPanel();
        loadUserEventOrders();
      }
    }, 1000);
  }

  /** Poll GET /api/v1/orders/:id in Step 4 until webhook settles or timeout. */
  function startPaymentPolling(orderId) {
    clearInterval(pollInterval);
    let attempts = 0;
    pollInterval = setInterval(async () => {
      attempts += 1;
      if (destroyed || step !== 4 || step4State !== 'processing') {
        clearInterval(pollInterval);
        return;
      }
      const res = await apiRequest(`/api/v1/orders/${orderId}`);
      if (!res.ok) return;
      const o = res.data;
      if (o.status === 'PAID') {
        clearInterval(pollInterval);
        activeOrder = o;
        step4State = 'paid';
        renderBookingPanel();
        loadUserEventOrders();
        showToast('Booking confirmed!', `Order #${o.id} is paid.`, 'ok', res.reqId);
      } else if (o.status === 'CANCELLED') {
        clearInterval(pollInterval);
        activeOrder = o;
        step4State = o.payment_id ? 'failed' : 'cancelled';
        renderBookingPanel();
        loadUserEventOrders();
      } else if (o.status === 'EXPIRED') {
        clearInterval(pollInterval);
        activeOrder = o;
        step4State = 'expired';
        renderBookingPanel();
        loadUserEventOrders();
      } else if (attempts >= 20) {
        clearInterval(pollInterval);
      }
    }, 750);
  }

  /** Compute booking HTML for the current stepper state (shared by desktop panel & mobile sheet). */
  function buildBookingHtml() {
    if (viewer) {
      return `
        <div class="space-y-3">
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-semibold text-slate-100">Read-Only View</h2>
            ${badgeHtml('VIEWER', 'green')}
          </div>
          <p class="text-xs text-slate-400 leading-relaxed">
            You are signed in with a Viewer account. You can monitor live seat availability in real time and inspect sales reports, but ticket purchasing is disabled.
          </p>
          <a href="#/reports?event_id=${ev.id}" class="block w-full text-center py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">View Sales Report</a>
        </div>`;
    }

    const remainingQuota = Math.max(0, 4 - usedTickets);
    const quotaPct = Math.min(100, (usedTickets / 4) * 100);
    const selectedSeats = Array.from(selectedIds).map((id) => seatMap.get(id)).filter(Boolean);
    const activeZoneObj = zones.find((z) => z.zone_code === activeZone) || zones[0];

    const subtotal = pickMode === 'map'
      ? selectedSeats.reduce((sum, s) => sum + (zones.find((z) => z.zone_code === s.zone_code)?.price || 0), 0)
      : (activeZoneObj?.price || 0) * bestQty;
    const fee = calcServiceFee(subtotal);
    const total = subtotal + fee;

    // Stepper header
    const steps = ['Select', 'Review', 'Pay', 'Done'];
    const stepperHtml = `
      <div class="grid grid-cols-4 gap-1 text-[10px] font-medium">
        ${steps.map((label, idx) => {
          const n = idx + 1;
          const active = n === step;
          const done = n < step;
          return `<div class="text-center py-1 rounded ${
            active ? 'bg-sky-600/20 text-sky-300 border border-sky-700' : done ? 'bg-emerald-950/60 text-emerald-300' : 'bg-slate-950 text-slate-500'
          }">${n}. ${label}</div>`;
        }).join('')}
      </div>`;

    const quotaHtml = `
      <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1.5">
        <div class="flex justify-between text-xs">
          <span class="text-slate-400">Event Ticket Quota</span>
          <span class="font-mono text-slate-200">${usedTickets} of 4 used</span>
        </div>
        <div class="h-1.5 rounded-full bg-slate-800 overflow-hidden">
          <div class="h-full ${usedTickets >= 4 ? 'bg-amber-500' : 'bg-sky-500'}" style="width:${quotaPct}%"></div>
        </div>
      </div>`;

    if (!saleOpen && step < 3) {
      return `
        ${quotaHtml}
        <div class="p-4 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-400 space-y-1">
          <div class="font-semibold text-slate-200">Booking Unavailable</div>
          <p>Status: ${escapeHtml(saleState.label)}. Ticket checkout is only available while an event is Published and inside its sale window.</p>
        </div>`;
    }

    // STEP 1: Choose Seats
    if (step === 1) {
      const maxBest = Math.max(1, remainingQuota);
      const canContinue = remainingQuota > 0 && (pickMode === 'best' ? bestQty >= 1 && bestQty <= remainingQuota : selectedSeats.length > 0);
      return `
        ${stepperHtml}
        ${quotaHtml}
        <div class="grid grid-cols-2 p-1 rounded-lg bg-slate-950 border border-slate-800 text-xs">
          <button type="button" data-pick-mode="map" class="py-1.5 rounded-md font-medium ${pickMode === 'map' ? 'bg-sky-600 text-white' : 'text-slate-400'}">Pick on Map</button>
          <button type="button" data-pick-mode="best" class="py-1.5 rounded-md font-medium ${pickMode === 'best' ? 'bg-sky-600 text-white' : 'text-slate-400'}">Best Available</button>
        </div>
        ${pickMode === 'map' ? `
          <div class="space-y-2">
            <div class="text-xs text-slate-400">Click available seats on the map (up to ${remainingQuota} remaining).</div>
            ${selectedSeats.length ? `
              <div class="flex flex-wrap gap-1.5">
                ${selectedSeats.map((s) => `
                  <span class="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-sky-950 border border-sky-700 text-sky-200 text-xs font-mono">
                    ${escapeHtml(s.zone_code)}-${escapeHtml(s.row_label)}${escapeHtml(s.seat_number)}
                    <button type="button" data-remove-seat="${s.id}" class="text-sky-400 hover:text-white">&times;</button>
                  </span>`).join('')}
              </div>` : `<div class="p-4 rounded-xl border border-dashed border-slate-800 text-center text-xs text-slate-500">No seats selected yet</div>`}
          </div>` : `
          <div class="space-y-3">
            <div class="space-y-1">
              <label class="text-xs text-slate-400">Zone</label>
              <select data-best-zone class="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100">
                ${zones.map((z) => `<option value="${escapeHtml(z.zone_code)}" ${z.zone_code === activeZone ? 'selected' : ''}>Zone ${escapeHtml(z.zone_code)} — ${formatCurrency(z.price)}</option>`).join('')}
              </select>
            </div>
            <div class="space-y-1">
              <label class="text-xs text-slate-400">Quantity (1–${maxBest})</label>
              <div class="grid grid-cols-4 gap-1.5">
                ${[1, 2, 3, 4].map((n) => `
                  <button type="button" data-best-qty="${n}" ${n > remainingQuota ? 'disabled' : ''}
                    class="py-2 rounded-lg border text-xs font-mono ${
                      bestQty === n && n <= remainingQuota ? 'bg-sky-600 border-sky-400 text-white' : 'bg-slate-950 border-slate-800 text-slate-300'
                    } ${n > remainingQuota ? 'opacity-40 cursor-not-allowed' : ''}">${n}</button>`).join('')}
              </div>
            </div>
          </div>`}
        <div class="border-t border-slate-800 pt-3 space-y-1 text-xs">
          <div class="flex justify-between text-slate-400"><span>Subtotal</span><span class="font-mono">${formatCurrency(subtotal)}</span></div>
          <div class="flex justify-between text-slate-400"><span>Service fee (5%)</span><span class="font-mono">${formatCurrency(fee)}</span></div>
          <div class="flex justify-between text-sm font-semibold text-slate-100 pt-1"><span>Estimated Total</span><span class="font-mono">${formatCurrency(total)}</span></div>
        </div>
        <button type="button" data-action="to-review" ${canContinue ? '' : 'disabled'}
          class="w-full py-2.5 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-sm font-medium text-white transition">
          Review Order
        </button>`;
    }

    // STEP 2: Review & Lock
    if (step === 2) {
      return `
        ${stepperHtml}
        <div class="space-y-2 text-xs">
          <div class="font-semibold text-slate-200">Order Summary</div>
          ${pickMode === 'map'
            ? selectedSeats.map((s) => {
                const p = zones.find((z) => z.zone_code === s.zone_code)?.price || 0;
                return `<div class="flex justify-between py-1 border-b border-slate-800/70">
                  <span class="font-mono text-slate-300">Zone ${escapeHtml(s.zone_code)} · Row ${escapeHtml(s.row_label)} Seat ${escapeHtml(s.seat_number)}</span>
                  <span class="font-mono text-slate-200">${formatCurrency(p)}</span>
                </div>`;
              }).join('')
            : `<div class="flex justify-between py-1 border-b border-slate-800/70">
                <span class="text-slate-300">Best Available · Zone ${escapeHtml(activeZone)} &times; ${bestQty}</span>
                <span class="font-mono text-slate-200">${formatCurrency(subtotal)}</span>
              </div>`}
          <div class="flex justify-between text-slate-400 pt-1"><span>Subtotal</span><span class="font-mono">${formatCurrency(subtotal)}</span></div>
          <div class="flex justify-between text-slate-400"><span>Service Fee (5%, rounded)</span><span class="font-mono">${formatCurrency(fee)}</span></div>
          <div class="flex justify-between text-base font-bold text-slate-100 pt-2 border-t border-slate-800"><span>Total</span><span class="font-mono">${formatCurrency(total)}</span></div>
        </div>
        <div class="flex gap-2">
          <button type="button" data-action="back-select" class="px-3 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Back</button>
          <button type="button" data-action="lock-seats" class="flex-1 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-sm font-medium text-white">Confirm &amp; Lock Seats</button>
        </div>`;
    }

    // STEP 3: Locked — Payment + Live TTL
    if (step === 3 && activeOrder) {
      const msLeft = new Date(activeOrder.expires_at).getTime() - Date.now();
      return `
        ${stepperHtml}
        <div class="p-3.5 rounded-xl bg-amber-950/50 border border-amber-700/70 flex items-center justify-between">
          <div>
            <div class="text-xs font-semibold text-amber-200">Seats Locked · Order #${activeOrder.id}</div>
            <div class="text-[11px] text-amber-300/80">Complete payment before hold expires</div>
          </div>
          <div data-ttl-display class="text-lg font-mono font-bold text-amber-300">${formatCountdown(msLeft)}</div>
        </div>
        <div class="space-y-1.5 text-xs">
          ${(activeOrder.seats || []).map((s) => `
            <div class="flex justify-between py-1 border-b border-slate-800/70">
              <span class="font-mono text-slate-300">Zone ${escapeHtml(s.zone_code)} · Row ${escapeHtml(s.row_label)} Seat ${escapeHtml(s.seat_number)}</span>
              <span class="font-mono text-slate-200">${formatCurrency(s.price)}</span>
            </div>`).join('')}
          <div class="flex justify-between text-slate-400 pt-1"><span>Service Fee (5%)</span><span class="font-mono">${formatCurrency(activeOrder.service_fee)}</span></div>
          <div class="flex justify-between text-base font-bold text-slate-100 pt-1"><span>Amount Due</span><span class="font-mono">${formatCurrency(activeOrder.total_amount)}</span></div>
        </div>
        <button type="button" data-action="pay-now" class="w-full py-2.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-sm font-semibold text-white">
          Pay ${formatCurrency(activeOrder.total_amount)} Now
        </button>
        <details class="rounded-lg bg-slate-950 border border-slate-800 p-2.5 text-xs">
          <summary class="cursor-pointer text-slate-400 select-none">Test payment options (Mock Gateway)</summary>
          <div class="mt-2.5 flex gap-3 text-slate-300">
            <label class="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="radio" name="pay-sim-mode" value="success" ${paymentResultMode === 'success' ? 'checked' : ''} /> Simulate Success
            </label>
            <label class="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="radio" name="pay-sim-mode" value="fail" ${paymentResultMode === 'fail' ? 'checked' : ''} /> Simulate Decline
            </label>
          </div>
        </details>
        <button type="button" data-action="cancel-hold" class="w-full py-2 rounded-lg bg-slate-800 hover:bg-rose-950 hover:text-rose-200 text-xs text-slate-300">
          Release Hold &amp; Cancel Order
        </button>`;
    }

    // STEP 4: Processing & Result
    if (step === 4) {
      if (step4State === 'processing') {
        return `
          ${stepperHtml}
          <div class="py-8 text-center space-y-3">
            <div class="w-8 h-8 mx-auto rounded-full border-2 border-sky-400 border-t-transparent animate-spin"></div>
            <div class="text-sm font-medium text-slate-100">Confirming Payment...</div>
            <p class="text-xs text-slate-400">Waiting for HMAC-verified payment webhook callback.</p>
          </div>`;
      }
      if (step4State === 'paid') {
        return `
          ${stepperHtml}
          <div class="p-4 rounded-xl bg-emerald-950/60 border border-emerald-700 text-center space-y-2">
            <div class="text-2xl">🎉</div>
            <div class="text-sm font-semibold text-emerald-200">Tickets Confirmed!</div>
            <div class="text-xs text-emerald-300/80">Order #${activeOrder?.id} · Total ${formatCurrency(activeOrder?.total_amount)}</div>
          </div>
          <div class="flex gap-2">
            <a href="#/orders" class="flex-1 text-center py-2.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white">View My Orders</a>
            <button type="button" data-action="reset-flow" class="px-3 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Book More</button>
          </div>`;
      }
      const isFailed = step4State === 'failed';
      const isExpired = step4State === 'expired';
      return `
        ${stepperHtml}
        <div class="p-4 rounded-xl ${isFailed ? 'bg-rose-950/60 border-rose-700' : 'bg-slate-950 border-slate-700'} border text-center space-y-2">
          <div class="text-sm font-semibold ${isFailed ? 'text-rose-200' : 'text-slate-200'}">
            ${isFailed ? 'Payment Declined' : isExpired ? 'Seat Hold Expired' : 'Order Cancelled'}
          </div>
          <p class="text-xs text-slate-400">
            ${isFailed ? 'The payment gateway declined the charge and your locked seats were released.' : 'Your locked seats have been returned to the available pool.'}
          </p>
        </div>
        <button type="button" data-action="reset-flow" class="w-full py-2.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white">
          Select Seats Again
        </button>`;
    }

    return '';
  }

  /** Render booking panel into both desktop sidebar and mobile bottom sheet, and wire events. */
  function renderBookingPanel() {
    const html = buildBookingHtml();
    const desktop = pageMount.querySelector('#booking-panel-desktop');
    const mobile = pageMount.querySelector('#booking-panel-mobile');
    if (desktop) desktop.innerHTML = html;
    if (mobile) mobile.innerHTML = html;

    // Update mobile bottom bar summary
    const barSummary = pageMount.querySelector('#mobile-bar-summary');
    if (barSummary) {
      if (viewer) barSummary.textContent = 'Viewer mode (read-only)';
      else if (step === 3 && activeOrder) barSummary.textContent = `Order #${activeOrder.id} locked · ${formatCurrency(activeOrder.total_amount)}`;
      else if (selectedIds.size > 0) barSummary.textContent = `${selectedIds.size} seat(s) selected`;
      else barSummary.textContent = `Zone ${activeZone} · ${Math.max(0, 4 - usedTickets)} quota left`;
    }

    // Wire interactive handlers in both containers
    [desktop, mobile].filter(Boolean).forEach((container) => {
      container.querySelectorAll('[data-pick-mode]').forEach((btn) => {
        btn.onclick = () => {
          pickMode = btn.dataset.pickMode;
          renderBookingPanel();
        };
      });
      container.querySelectorAll('[data-remove-seat]').forEach((btn) => {
        btn.onclick = () => toggleSeatSelection(Number(btn.dataset.removeSeat));
      });
      const zoneSel = container.querySelector('[data-best-zone]');
      if (zoneSel) {
        zoneSel.onchange = () => {
          activeZone = zoneSel.value;
          renderZoneTabs();
          loadSeats(false);
          renderBookingPanel();
        };
      }
      container.querySelectorAll('[data-best-qty]').forEach((btn) => {
        btn.onclick = () => {
          bestQty = Number(btn.dataset.bestQty);
          renderBookingPanel();
        };
      });
      container.querySelectorAll('input[name="pay-sim-mode"]').forEach((radio) => {
        radio.onchange = () => {
          paymentResultMode = radio.value;
        };
      });

      container.querySelector('[data-action="to-review"]')?.addEventListener('click', () => {
        step = 2;
        renderBookingPanel();
      });
      container.querySelector('[data-action="back-select"]')?.addEventListener('click', () => {
        step = 1;
        renderBookingPanel();
      });
      container.querySelector('[data-action="lock-seats"]')?.addEventListener('click', async (e) => {
        await withButtonLoading(e.currentTarget, 'Locking seats...', async () => {
          const payload = pickMode === 'map'
            ? { event_id: ev.id, seat_ids: Array.from(selectedIds) }
            : { event_id: ev.id, zone_code: activeZone, quantity: bestQty };
          const res = await apiRequest('/api/v1/orders', {
            method: 'POST',
            headers: { 'Idempotency-Key': newIdempotencyKey() },
            json: payload,
          });
          if (!res.ok) {
            showToast('Could not lock seats', res.errorMessage, 'err', res.reqId);
            if (res.errorCode === 'SEAT_UNAVAILABLE') loadSeats(false);
            return;
          }
          activeOrder = res.data;
          myOrderIds.add(activeOrder.id);
          selectedIds.clear();
          step = 3;
          startTtlCountdown();
          showToast('Seats locked', `Order #${activeOrder.id} held for payment.`, 'ok', res.reqId);
          await loadUserEventOrders();
          renderBookingPanel();
        });
      });

      container.querySelector('[data-action="pay-now"]')?.addEventListener('click', async (e) => {
        if (!activeOrder) return;
        await withButtonLoading(e.currentTarget, 'Submitting payment...', async () => {
          const res = await apiRequest(`/api/v1/orders/${activeOrder.id}/pay`, {
            method: 'POST',
            json: { simulate_result: paymentResultMode, delay_ms: 150 },
          });
          if (!res.ok) {
            showToast('Payment initiation failed', res.errorMessage, 'err', res.reqId);
            return;
          }
          clearInterval(ttlInterval);
          step = 4;
          step4State = 'processing';
          renderBookingPanel();
          startPaymentPolling(activeOrder.id);
        });
      });

      container.querySelector('[data-action="cancel-hold"]')?.addEventListener('click', async (e) => {
        if (!activeOrder) return;
        await withButtonLoading(e.currentTarget, 'Cancelling...', async () => {
          const res = await apiRequest(`/api/v1/orders/${activeOrder.id}/cancel`, { method: 'POST' });
          if (!res.ok) {
            showToast('Cancel failed', res.errorMessage, 'err', res.reqId);
            return;
          }
          clearInterval(ttlInterval);
          step = 4;
          step4State = 'cancelled';
          showToast('Hold released', `Order #${activeOrder.id} cancelled.`, 'info', res.reqId);
          await loadUserEventOrders();
          renderBookingPanel();
        });
      });

      container.querySelector('[data-action="reset-flow"]')?.addEventListener('click', () => {
        clearInterval(ttlInterval);
        clearInterval(pollInterval);
        activeOrder = null;
        step = 1;
        selectedIds.clear();
        renderBookingPanel();
        loadSeats(false);
      });
    });
  }

  // Wire toolbar controls (filter, row jump, zoom, drag-to-pan, load more, mobile sheet)
  pageMount.querySelector('#chk-avail-only').onchange = (e) => {
    onlyAvailable = e.target.checked;
    renderSeatGrid();
  };
  pageMount.querySelector('#inp-row-jump').oninput = (e) => {
    rowJump = e.target.value.trim();
    renderSeatGrid();
  };
  pageMount.querySelector('#btn-zoom-in').onclick = () => {
    zoom = Math.min(2, +(zoom + 0.15).toFixed(2));
    applyTransform();
  };
  pageMount.querySelector('#btn-zoom-out').onclick = () => {
    zoom = Math.max(0.6, +(zoom - 0.15).toFixed(2));
    applyTransform();
  };
  pageMount.querySelector('#btn-zoom-fit').onclick = () => {
    zoom = 1;
    panX = 0;
    panY = 0;
    applyTransform();
  };
  pageMount.querySelector('#btn-load-more-seats').onclick = () => loadSeats(true);

  // Drag-to-pan inside viewport
  const viewport = pageMount.querySelector('#map-viewport');
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  viewport.onmousedown = (e) => {
    if (e.target.closest('button')) return;
    dragging = true;
    dragStartX = e.clientX - panX;
    dragStartY = e.clientY - panY;
  };
  const onMouseMove = (e) => {
    if (!dragging) return;
    panX = e.clientX - dragStartX;
    panY = e.clientY - dragStartY;
    applyTransform();
  };
  const onMouseUp = () => {
    dragging = false;
  };
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);

  // Mobile sheet toggle
  const sheet = pageMount.querySelector('#mobile-sheet');
  pageMount.querySelector('#btn-toggle-sheet').onclick = () => {
    mobileSheetOpen = !mobileSheetOpen;
    sheet.classList.toggle('hidden', !mobileSheetOpen);
  };
  const closeSheet = () => {
    mobileSheetOpen = false;
    sheet.classList.add('hidden');
  };
  pageMount.querySelector('#btn-close-sheet').onclick = closeSheet;
  pageMount.querySelector('#mobile-sheet-backdrop').onclick = closeSheet;

  // Initial data load
  renderZoneTabs();
  renderBookingPanel();
  await Promise.all([loadSeats(false), loadUserEventOrders()]);
  if (destroyed) return () => {};

  // Live WebSocket with rAF batching and targeted order refresh (no GET /orders storm!)
  const batcher = createRafBatcher((messages) => {
    let touchesMyOrder = false;
    for (const msg of messages) {
      if (msg.type === 'seat_status_changed') {
        applySeatDelta(msg);
        patchSeatButton(msg.seat_id);
        if (msg.order_id && myOrderIds.has(msg.order_id)) {
          touchesMyOrder = true;
        }
      }
    }
    const seatsInZone = Array.from(seatMap.values()).filter((s) => s.zone_code === activeZone);
    const availCount = seatsInZone.filter((s) => s.status === 'AVAILABLE').length;
    const countEl = pageMount.querySelector('#seat-count-label');
    if (countEl) countEl.textContent = `Zone ${activeZone}: ${seatsInZone.length} loaded · ${availCount} available`;

    if (touchesMyOrder) {
      loadUserEventOrders();
    }
  });

  wsClient = new ManagedWebSocket({
    buildUrl: () => `/ws/events/${eventId}?since_seq=${lastSeq}`,
    onMessage: (msg) => {
      if (msg.type === 'seat_status_changed') {
        batcher.push(msg);
      }
    },
    onStatus: (state, detail) => {
      const dot = pageMount.querySelector('#ws-dot');
      const label = pageMount.querySelector('#ws-label');
      if (!dot || !label) return;
      label.textContent = detail || state;
      dot.className = `w-2 h-2 rounded-full ${
        state === 'live' ? 'bg-emerald-400' : state === 'revoked' ? 'bg-rose-500' : 'bg-amber-400 animate-pulse'
      }`;
      if (state === 'live' && lastSeq > 0) {
        catchUpSeatEvents();
      }
    },
    onAuthRevoked: () => showSessionExpiredModal(location.hash),
  });
  wsClient.connect();

  // Cleanup function invoked by router before leaving this route
  return () => {
    destroyed = true;
    clearInterval(ttlInterval);
    clearInterval(pollInterval);
    batcher.clear();
    wsClient?.close();
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
  };
}
