/**
 * Interactive Stadium Seat Selection & Transparent Checkout (#/events/:id/book)
 * plus Operations Seat Inventory & Live Zone Inspector (#/ops/seats).
 */

import { apiRequest } from '../api.js';
import { getUser, isAdmin, isViewer, canManageEvent } from '../auth.js';
import { iconSvg } from '../icons.js';
import { ManagedWebSocket, createRafBatcher } from '../realtime.js';
import {
  badgeHtml,
  emptyStateHtml,
  errorStateHtml,
  renderOpsShell,
  renderStorefrontShell,
  showSessionExpiredModal,
  showToast,
  skeletonHtml,
  withButtonLoading,
} from '../ui.js';
import {
  calcServiceFee,
  escapeHtml,
  formatCurrency,
  formatDateTime,
  getSaleWindowState,
  normalizeOrder,
  shortId,
  unwrapList,
} from '../utils.js';

/** Generate a fresh UUID Idempotency-Key per booking attempt. */
function newIdempotencyKey() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Format remaining milliseconds into tabular MM:SS. */
function formatCountdown(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/* ============================================================================
 * 1. CUSTOMER STOREFRONT: INTERACTIVE SEAT SELECTION (#/events/:id/book)
 * ============================================================================ */
export async function renderSeatMapPage(eventId) {
  const user = getUser();
  const viewer = isViewer(user);
  let destroyed = false;

  const content = renderStorefrontShell({ activeRoute: '#/events' });
  content.innerHTML = skeletonHtml(5, 'h-20');

  const evRes = await apiRequest(`/api/v1/events/${eventId}`);
  if (destroyed) return () => {};
  if (!evRes.ok) {
    content.innerHTML = errorStateHtml({ title: 'Event not found', message: evRes.errorMessage });
    return () => {};
  }

  const ev = evRes.data;
  const zones = ev.zones || []; // ZoneResponse: { id, code, name, price }
  const zonePriceByCode = new Map(zones.map((z) => [z.code, z.price]));
  const saleState = getSaleWindowState(ev);
  const saleOpen = saleState.state === 'open';
  const canBook = !viewer && saleOpen;

  // Interactive map & checkout state
  let activeZone = zones[0]?.code || '';
  let onlyAvailable = false;
  let rowFilter = '';
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let lastSeq = 0;
  let nextCursor = null;

  const seatMap = new Map(); // seatId (number) -> SeatResponse
  const selectedIds = new Set();
  const myLockedSeatIds = new Set();
  const myOrderIds = new Set(); // UUID strings
  let usedTickets = 0;
  let activeOrder = null; // Normalized OrderResponse
  let conflictNotice = '';

  // Checkout flow state: 1=Select, 2=Review, 3=Reserved/Pay, 4=Processing/Result
  let step = 1;
  let pickMode = 'map'; // 'map' | 'best'
  let bestQty = 1;
  let paymentResultMode = 'success';
  let step4State = 'processing'; // 'processing' | 'paid' | 'failed' | 'expired' | 'cancelled'
  let mobileSheetOpen = false;

  let wsClient = null;
  let ttlInterval = null;
  let pollInterval = null;

  content.innerHTML = `
    <div class="space-y-4 pb-16 lg:pb-0">
      <!-- Compact Header & Live Sync Indicator -->
      <div class="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-hairline">
        <div class="space-y-0.5">
          <div class="flex items-center gap-1.5 text-xs text-zinc-400">
            <a href="#/events/${ev.id}" class="hover:text-zinc-100 inline-flex items-center gap-1">${iconSvg('arrowLeft', 'w-3.5 h-3.5')} Event Details</a>
            <span>/</span>
            <span class="text-zinc-300">Seat Selection</span>
          </div>
          <h1 class="text-lg font-semibold tracking-tight text-zinc-100">${escapeHtml(ev.title)} <span class="text-zinc-500 font-normal text-sm">&middot; ${escapeHtml(ev.venue)}</span></h1>
        </div>
        <div class="flex items-center gap-2">
          ${badgeHtml(saleState.label, saleState.tone, saleOpen)}
          <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-surface border border-hairline font-mono text-[11px] text-zinc-300 tabular-nums">
            <span id="ws-dot" class="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
            <span id="ws-label">Connecting</span>
          </span>
        </div>
      </div>

      <!-- Active Hold Recovery / Seat Conflict Notices -->
      <div id="recovery-banner" class="hidden"></div>
      <div id="conflict-banner" class="hidden"></div>
      <div id="sr-announcer" class="sr-only" aria-live="polite"></div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <!-- Left 8 Cols: Stadium Canvas -->
        <div class="lg:col-span-8 bg-surface border border-hairline rounded-lg overflow-hidden">
          <!-- Zone Selector Tabs -->
          <div class="p-3 border-b border-hairline flex flex-wrap items-center justify-between gap-2 bg-canvas/40">
            <div id="zone-tabs" class="flex flex-wrap gap-1.5"></div>
          </div>

          <!-- Filter & Viewport Zoom Toolbar -->
          <div class="px-3.5 py-2 border-b border-hairline flex flex-wrap items-center justify-between gap-2 text-xs">
            <div class="flex flex-wrap items-center gap-3">
              <label class="inline-flex items-center gap-1.5 text-zinc-300 cursor-pointer select-none">
                <input id="chk-avail-only" type="checkbox" class="rounded bg-canvas border-stroke text-indigo-500" />
                <span>Available only</span>
              </label>
              <div class="flex items-center gap-1.5">
                <label for="inp-row-jump" class="text-zinc-500">Row</label>
                <input id="inp-row-jump" type="text" placeholder="All" maxlength="6"
                  class="w-14 px-2 py-0.5 rounded bg-canvas border border-hairline text-xs text-zinc-100 font-mono focus:outline-none focus:border-indigo-500" />
              </div>
            </div>
            <div class="flex items-center gap-1 tabular-nums">
              <button type="button" id="btn-zoom-out" class="px-2 py-0.5 rounded bg-subtle hover:bg-zinc-800 border border-hairline text-zinc-300" title="Zoom out">&minus;</button>
              <span id="zoom-pct" class="px-1.5 font-mono text-[11px] text-zinc-400">100%</span>
              <button type="button" id="btn-zoom-in" class="px-2 py-0.5 rounded bg-subtle hover:bg-zinc-800 border border-hairline text-zinc-300" title="Zoom in">+</button>
              <button type="button" id="btn-zoom-fit" class="px-2 py-0.5 rounded bg-subtle hover:bg-zinc-800 border border-hairline text-zinc-300 ml-1">Reset</button>
            </div>
          </div>

          <!-- Clean Seat Legend -->
          <div class="px-3.5 py-2 border-b border-hairline flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-400 bg-canvas/30">
            <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 rounded-sm bg-emerald-500/15 border border-emerald-500/70"></span>Available</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 rounded-sm bg-indigo-500 border border-indigo-300"></span>Selected</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 rounded-sm bg-amber-500/80 border border-amber-300"></span>Your Hold</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 rounded-sm bg-amber-950/60 border border-amber-700/60 seat-pattern-locked"></span>Reserved</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 rounded-sm bg-zinc-800 border border-zinc-700 seat-pattern-sold"></span>Sold</span>
          </div>

          <!-- Pannable Seat Map Viewport -->
          <div id="map-viewport" class="relative overflow-hidden bg-canvas min-h-[400px] max-h-[580px] p-6 cursor-grab active:cursor-grabbing select-none">
            <div id="map-canvas" class="origin-top transition-transform duration-75 space-y-6">
              <div class="max-w-sm mx-auto py-1.5 rounded-b-2xl bg-subtle border-x border-b border-stroke text-center text-[10px] font-semibold tracking-[0.22em] text-zinc-400 uppercase">
                Stage
              </div>
              <div id="seat-rows" class="space-y-2 flex flex-col items-center"></div>
            </div>
          </div>

          <!-- Footer Summary & Cursor Pagination -->
          <div class="px-4 py-2.5 border-t border-hairline flex items-center justify-between text-xs text-zinc-400 bg-surface tabular-nums">
            <span id="seat-count-label">Loading seats...</span>
            <button type="button" id="btn-load-more-seats" class="hidden px-3 py-1 rounded-md bg-subtle hover:bg-zinc-800 border border-stroke text-zinc-200">
              Load More Seats
            </button>
          </div>
        </div>

        <!-- Right 4 Cols: Checkout Rail (Desktop) -->
        <aside id="booking-panel-desktop" class="hidden lg:block lg:col-span-4 bg-surface border border-hairline rounded-lg p-5 sticky top-20 space-y-4"></aside>
      </div>
    </div>

    <!-- Mobile Sticky Checkout Bar & Drawer -->
    <div class="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-surface/95 backdrop-blur border-t border-hairline px-4 py-3 flex items-center justify-between gap-3">
      <div id="mobile-bar-summary" class="text-xs text-zinc-200 tabular-nums">Select seats to continue</div>
      <button type="button" id="btn-toggle-sheet" class="px-4 py-2 rounded-md bg-indigo-500 text-xs font-medium text-white shrink-0">Checkout</button>
    </div>
    <div id="mobile-sheet" class="hidden lg:hidden fixed inset-0 z-40">
      <div id="mobile-sheet-backdrop" class="fixed inset-0 bg-black/70"></div>
      <div class="fixed bottom-0 inset-x-0 max-h-[84vh] overflow-y-auto bg-surface border-t border-stroke rounded-t-xl p-5 space-y-4">
        <div class="flex items-center justify-between border-b border-hairline pb-3">
          <span class="font-semibold text-sm text-zinc-100">Checkout Summary</span>
          <button type="button" id="btn-close-sheet" class="p-1 text-zinc-400">${iconSvg('close', 'w-4 h-4')}</button>
        </div>
        <div id="booking-panel-mobile"></div>
      </div>
    </div>
  `;

  const announce = (msg) => {
    const el = content.querySelector('#sr-announcer');
    if (el) el.textContent = msg;
  };

  function showConflictBanner(text) {
    conflictNotice = text;
    const el = content.querySelector('#conflict-banner');
    if (!el) return;
    if (!text) {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    el.innerHTML = `
      <div class="px-3.5 py-2.5 rounded-md bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between gap-3">
        <span>${escapeHtml(text)}</span>
        <button type="button" id="btn-dismiss-conflict" class="text-amber-300 hover:text-white">&times;</button>
      </div>`;
    el.querySelector('#btn-dismiss-conflict').onclick = () => showConflictBanner('');
  }

  /** Compute visual classes for a single SeatResponse. */
  function getSeatVisual(seat) {
    const remainingQuota = Math.max(0, 4 - usedTickets);
    const isSelected = selectedIds.has(seat.id);
    const isMine = myLockedSeatIds.has(seat.id) && seat.status === 'LOCKED';

    if (seat.status === 'SOLD') {
      return {
        disabled: true,
        label: 'Sold',
        cls: 'bg-zinc-900 border-zinc-700/80 text-zinc-600 seat-pattern-sold cursor-not-allowed',
      };
    }
    if (isMine) {
      return {
        disabled: true,
        label: 'Your active reservation',
        cls: 'bg-amber-500/85 border-amber-300 text-zinc-950 font-semibold cursor-default',
      };
    }
    if (seat.status === 'LOCKED') {
      return {
        disabled: true,
        label: 'Temporarily reserved',
        cls: 'bg-amber-950/40 border-amber-700/60 text-amber-500/60 seat-pattern-locked cursor-not-allowed',
      };
    }
    if (isSelected) {
      return {
        disabled: false,
        label: 'Selected',
        cls: 'bg-indigo-500 border-indigo-300 text-white ring-2 ring-indigo-500/40 font-semibold',
      };
    }
    if (!canBook || remainingQuota <= 0) {
      return {
        disabled: true,
        label: viewer ? 'Read-only' : !saleOpen ? 'Sale closed' : '4-ticket limit reached',
        cls: 'bg-zinc-900/60 border-zinc-800 text-zinc-600 cursor-not-allowed',
      };
    }
    return {
      disabled: false,
      label: 'Available',
      cls: 'bg-emerald-500/10 hover:bg-emerald-500/25 border-emerald-500/60 text-emerald-200 cursor-pointer',
    };
  }

  function applyTransform() {
    const canvas = content.querySelector('#map-canvas');
    if (canvas) canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
    const pct = content.querySelector('#zoom-pct');
    if (pct) pct.textContent = `${Math.round(zoom * 100)}%`;
  }

  function renderZoneTabs() {
    const container = content.querySelector('#zone-tabs');
    if (!container) return;
    container.innerHTML = zones
      .map((z) => {
        const active = z.code === activeZone;
        return `
          <button type="button" data-zone="${escapeHtml(z.code)}"
            class="px-3 py-1.5 rounded-md text-xs font-medium border transition tabular-nums ${
              active
                ? 'bg-indigo-500/15 border-indigo-500/60 text-indigo-200'
                : 'bg-canvas border-hairline text-zinc-400 hover:text-zinc-200 hover:border-stroke'
            }">
            ${escapeHtml(z.code)} &middot; ${escapeHtml(z.name)} &middot; ${formatCurrency(z.price)}
          </button>`;
      })
      .join('');

    container.querySelectorAll('button[data-zone]').forEach((btn) => {
      btn.onclick = () => {
        if (btn.dataset.zone === activeZone) return;
        activeZone = btn.dataset.zone;
        renderZoneTabs();
        loadSeats(false);
        renderBookingPanel();
      };
    });
  }

  function updateZoneFooterCount() {
    const seatsInZone = Array.from(seatMap.values()).filter((s) => s.zone_code === activeZone);
    const availCount = seatsInZone.filter((s) => s.status === 'AVAILABLE').length;
    const countEl = content.querySelector('#seat-count-label');
    if (countEl) {
      countEl.textContent = `Zone ${activeZone}: ${availCount} available of ${seatsInZone.length} loaded`;
    }
  }

  function renderSeatGrid() {
    const rowsEl = content.querySelector('#seat-rows');
    const loadMoreBtn = content.querySelector('#btn-load-more-seats');
    if (!rowsEl) return;

    const seatsInZone = Array.from(seatMap.values()).filter((s) => s.zone_code === activeZone);
    const filtered = seatsInZone.filter((s) => {
      if (onlyAvailable && s.status !== 'AVAILABLE' && !selectedIds.has(s.id)) return false;
      if (rowFilter && !s.row_label.toLowerCase().includes(rowFilter.toLowerCase())) return false;
      return true;
    });

    updateZoneFooterCount();
    loadMoreBtn?.classList.toggle('hidden', !nextCursor);

    if (!filtered.length) {
      rowsEl.innerHTML = `<div class="py-12 text-center text-xs text-zinc-500">${
        seatsInZone.length === 0 ? 'No seats have been imported into this zone yet.' : 'No seats match your current filter.'
      }</div>`;
      return;
    }

    const byRow = new Map();
    for (const s of filtered) {
      if (!byRow.has(s.row_label)) byRow.set(s.row_label, []);
      byRow.get(s.row_label).push(s);
    }

    const price = zonePriceByCode.get(activeZone) || 0;
    rowsEl.innerHTML = Array.from(byRow.entries())
      .map(([rowLabel, seats]) => {
        seats.sort((a, b) => Number(a.seat_number) - Number(b.seat_number) || String(a.seat_number).localeCompare(String(b.seat_number)));
        const btns = seats
          .map((s) => {
            const vis = getSeatVisual(s);
            return `
              <button type="button" data-seat-id="${s.id}" ${vis.disabled ? 'disabled' : ''}
                title="Zone ${escapeHtml(s.zone_code)} Row ${escapeHtml(s.row_label)} Seat ${escapeHtml(s.seat_number)} — ${vis.label} (${formatCurrency(price)})"
                aria-label="Zone ${escapeHtml(s.zone_code)} Row ${escapeHtml(s.row_label)} Seat ${escapeHtml(s.seat_number)}, ${vis.label}, ${formatCurrency(price)}"
                class="w-7 h-7 rounded border text-[11px] font-mono tabular-nums transition flex items-center justify-center ${vis.cls}">
                ${escapeHtml(s.seat_number)}
              </button>`;
          })
          .join('');
        return `
          <div class="flex items-center gap-2.5">
            <span class="w-7 text-right text-[11px] font-mono text-zinc-500 shrink-0">${escapeHtml(rowLabel)}</span>
            <div class="flex flex-wrap gap-1 justify-center">${btns}</div>
            <span class="w-7 text-left text-[11px] font-mono text-zinc-500 shrink-0">${escapeHtml(rowLabel)}</span>
          </div>`;
      })
      .join('');

    rowsEl.querySelectorAll('button[data-seat-id]').forEach((btn) => {
      btn.onclick = () => toggleSeatSelection(Number(btn.dataset.seatId));
      btn.onkeydown = (e) => {
        if (e.key === 'ArrowRight') btn.nextElementSibling?.focus();
        if (e.key === 'ArrowLeft') btn.previousElementSibling?.focus();
      };
    });
  }

  function patchSeatButton(seatId, highlightDelta = false) {
    const btn = content.querySelector(`button[data-seat-id="${seatId}"]`);
    const seat = seatMap.get(seatId);
    if (!btn || !seat) return;
    const vis = getSeatVisual(seat);
    const price = zonePriceByCode.get(seat.zone_code) || 0;
    btn.disabled = vis.disabled;
    btn.className = `w-7 h-7 rounded border text-[11px] font-mono tabular-nums transition flex items-center justify-center ${vis.cls} ${
      highlightDelta ? 'seat-delta-flash' : ''
    }`;
    btn.title = `Zone ${seat.zone_code} Row ${seat.row_label} Seat ${seat.seat_number} — ${vis.label} (${formatCurrency(price)})`;
    btn.setAttribute('aria-label', `Zone ${seat.zone_code} Row ${seat.row_label} Seat ${seat.seat_number}, ${vis.label}, ${formatCurrency(price)}`);
  }

  function toggleSeatSelection(seatId) {
    if (!canBook || step >= 3) return;
    const seat = seatMap.get(seatId);
    if (!seat || seat.status !== 'AVAILABLE') return;

    const remainingQuota = Math.max(0, 4 - usedTickets);
    if (selectedIds.has(seatId)) {
      selectedIds.delete(seatId);
      announce(`Removed Row ${seat.row_label} Seat ${seat.seat_number}`);
    } else {
      if (selectedIds.size >= remainingQuota) {
        showToast('Ticket limit reached', `You can purchase up to ${remainingQuota} additional ticket(s) for this event (maximum 4 per user).`, 'warn');
        return;
      }
      pickMode = 'map';
      selectedIds.add(seatId);
      announce(`Selected Row ${seat.row_label} Seat ${seat.seat_number}`);
    }
    patchSeatButton(seatId);
    renderBookingPanel();
  }

  /** Fetch user's existing orders for this event (top-level Array of OrderResponse with items[]). */
  async function loadUserEventOrders() {
    if (viewer) return;
    const res = await apiRequest(`/api/v1/orders?event_id=${eventId}&limit=50`);
    if (destroyed || !res.ok) return;
    const orders = unwrapList(res.data).map(normalizeOrder);

    myLockedSeatIds.clear();
    myOrderIds.clear();
    usedTickets = 0;
    let pending = null;

    for (const o of orders) {
      myOrderIds.add(o.id);
      if (o.status === 'PAID' || o.status === 'PENDING_PAYMENT') {
        usedTickets += o.items.length;
      }
      if (o.status === 'PENDING_PAYMENT') {
        pending = o;
        for (const it of o.items) myLockedSeatIds.add(it.seat_id);
      }
    }

    const banner = content.querySelector('#recovery-banner');
    if (banner) {
      if (pending && step < 3) {
        const msLeft = new Date(pending.expires_at).getTime() - Date.now();
        if (msLeft > 0) {
          banner.classList.remove('hidden');
          banner.innerHTML = `
            <div class="px-4 py-2.5 rounded-md bg-amber-500/10 border border-amber-500/30 flex flex-wrap items-center justify-between gap-3 text-xs tabular-nums">
              <div class="text-amber-200">
                <span class="font-semibold">Active Seat Hold:</span>
                Order <span class="font-mono">${escapeHtml(shortId(pending.id))}</span> (${pending.items.length} ticket(s), ${formatCurrency(pending.total_amount)}) expires in
                <span class="font-mono font-semibold">${formatCountdown(msLeft)}</span>.
              </div>
              <button type="button" id="btn-resume-hold" class="px-3 py-1 rounded bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold">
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

  async function loadSeats(append = false) {
    const params = new URLSearchParams({ limit: '240' });
    if (activeZone) params.set('zone_code', activeZone);
    if (append && nextCursor) params.set('cursor', String(nextCursor));

    const res = await apiRequest(`/api/v1/events/${eventId}/seats?${params}`);
    if (destroyed || !res.ok) return;

    if (!append) {
      for (const [id, s] of seatMap.entries()) {
        if (s.zone_code === activeZone) seatMap.delete(id);
      }
    }
    for (const s of res.data?.items || []) {
      seatMap.set(s.id, s);
    }
    nextCursor = res.data?.next_cursor || null;
    if (res.data?.last_seq && res.data.last_seq > lastSeq) {
      lastSeq = res.data.last_seq;
    }
    renderSeatGrid();
  }

  let catchingUp = false;

  /** Apply a backend SeatEvent ({ seq, order_id, status, seat_ids: number[] }) with contiguous gap detection. */
  function applySeatUpdateEvent(evt, { isCatchUp = false } = {}) {
    if (typeof evt.seq === 'number') {
      if (evt.seq <= lastSeq) return;
      if (!isCatchUp && lastSeq > 0 && evt.seq > lastSeq + 1) {
        const gapFrom = lastSeq;
        const gapSize = evt.seq - lastSeq - 1;
        if (gapSize > 500) {
          lastSeq = evt.seq;
          loadSeats(false);
        } else {
          catchUpSeatEvents(gapFrom);
        }
      }
      if (evt.seq > lastSeq) lastSeq = evt.seq;
    }

    const ids = Array.isArray(evt.seat_ids) ? evt.seat_ids : evt.seat_id ? [evt.seat_id] : [];
    const displaced = [];

    for (const sid of ids) {
      const seat = seatMap.get(Number(sid));
      if (seat) {
        seat.status = evt.status;
        if (evt.status !== 'AVAILABLE' && selectedIds.has(seat.id)) {
          selectedIds.delete(seat.id);
          displaced.push(`${seat.zone_code} ${seat.row_label}-${seat.seat_number}`);
        }
        patchSeatButton(seat.id, true);
      }
    }

    if (displaced.length) {
      showConflictBanner(`Seat(s) ${displaced.join(', ')} were just reserved by another buyer. Please select alternative seats.`);
      renderBookingPanel();
    }
  }

  /** Replay missed seat_events deltas after a detected sequence jump or reconnect. */
  async function catchUpSeatEvents(fromSeq = lastSeq) {
    if (catchingUp || fromSeq < 0) return;
    catchingUp = true;
    try {
      const res = await apiRequest(`/api/v1/events/${eventId}/seat-events?after_seq=${fromSeq}&limit=500`);
      if (destroyed || !res.ok) return;
      const deltas = unwrapList(res.data);
      if (deltas.length >= 500) {
        await loadSeats(false);
        return;
      }
      for (const delta of deltas) {
        const ids = Array.isArray(delta.seat_ids) ? delta.seat_ids : [];
        for (const sid of ids) {
          const seat = seatMap.get(Number(sid));
          if (seat) {
            seat.status = delta.status;
            patchSeatButton(seat.id, true);
          }
        }
        if (typeof delta.seq === 'number' && delta.seq > lastSeq) {
          lastSeq = delta.seq;
        }
      }
      updateZoneFooterCount();
    } finally {
      catchingUp = false;
    }
  }

  function startTtlCountdown() {
    clearInterval(ttlInterval);
    ttlInterval = setInterval(() => {
      if (destroyed || step !== 3 || !activeOrder) {
        clearInterval(ttlInterval);
        return;
      }
      const msLeft = new Date(activeOrder.expires_at).getTime() - Date.now();
      content.querySelectorAll('[data-ttl-display]').forEach((el) => {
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

  function startPaymentPolling(orderId) {
    clearInterval(pollInterval);
    let attempts = 0;
    pollInterval = setInterval(async () => {
      attempts += 1;
      if (destroyed || step !== 4 || step4State !== 'processing') {
        clearInterval(pollInterval);
        return;
      }
      const res = await apiRequest(`/api/v1/orders/${encodeURIComponent(orderId)}`);
      if (!res.ok) return;
      const o = normalizeOrder(res.data);
      if (o.status === 'PAID') {
        clearInterval(pollInterval);
        activeOrder = o;
        step4State = 'paid';
        renderBookingPanel();
        loadUserEventOrders();
        showToast('Order confirmed', `${o.items.length} ticket(s) paid.`, 'ok', res.reqId);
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
      } else if (attempts >= 22) {
        clearInterval(pollInterval);
      }
    }, 700);
  }

  function buildBookingHtml() {
    if (viewer) {
      return `
        <div class="space-y-3">
          <div class="flex items-center justify-between">
            <span class="text-xs font-semibold text-zinc-100">Read-Only Inspector</span>
            ${badgeHtml('VIEWER', 'green')}
          </div>
          <p class="text-xs text-zinc-400 leading-relaxed">
            Viewer accounts can monitor live seat transitions in real time and export sales reports, without purchasing tickets.
          </p>
          <a href="#/ops/reports?event_id=${ev.id}" class="block w-full text-center py-2 rounded-md bg-subtle hover:bg-zinc-800 border border-stroke text-xs text-zinc-200">
            Open Sales Report
          </a>
        </div>`;
    }

    const remainingQuota = Math.max(0, 4 - usedTickets);
    const quotaPct = Math.min(100, (usedTickets / 4) * 100);
    const selectedSeats = Array.from(selectedIds).map((id) => seatMap.get(id)).filter(Boolean);
    const activeZoneObj = zones.find((z) => z.code === activeZone) || zones[0];

    const subtotal =
      pickMode === 'map'
        ? selectedSeats.reduce((sum, s) => sum + (zonePriceByCode.get(s.zone_code) || 0), 0)
        : (activeZoneObj?.price || 0) * bestQty;
    const fee = calcServiceFee(subtotal);
    const total = subtotal + fee;

    const steps = ['1. Select', '2. Review', '3. Pay', '4. Receipt'];
    const stepperHtml = `
      <div class="grid grid-cols-4 gap-1 text-[10px] font-medium">
        ${steps
          .map((label, idx) => {
            const n = idx + 1;
            const active = n === step;
            const done = n < step;
            return `<div class="text-center py-1 rounded ${
              active
                ? 'bg-indigo-500/15 text-indigo-300 border border-indigo-500/40'
                : done
                ? 'bg-emerald-500/10 text-emerald-400'
                : 'bg-canvas text-zinc-500 border border-hairline'
            }">${label}</div>`;
          })
          .join('')}
      </div>`;

    const quotaHtml = `
      <div class="space-y-1.5 tabular-nums">
        <div class="flex justify-between text-[11px]">
          <span class="text-zinc-400">Account Event Limit</span>
          <span class="font-mono text-zinc-200">${usedTickets} / 4 tickets</span>
        </div>
        <div class="h-1 rounded-full bg-subtle overflow-hidden">
          <div class="h-full ${usedTickets >= 4 ? 'bg-amber-500' : 'bg-indigo-500'}" style="width:${quotaPct}%"></div>
        </div>
      </div>`;

    if (!saleOpen && step < 3) {
      return `
        ${quotaHtml}
        <div class="p-3.5 rounded-md bg-canvas border border-hairline text-xs text-zinc-400 space-y-1">
          <div class="font-medium text-zinc-200">Checkout Closed</div>
          <p>Current status: ${escapeHtml(saleState.label)}. Orders can only be placed while an event is Published and within its sale schedule.</p>
        </div>`;
    }

    // STEP 1: Select Seats or Auto-Assign
    if (step === 1) {
      const canContinue =
        remainingQuota > 0 && (pickMode === 'best' ? bestQty >= 1 && bestQty <= remainingQuota : selectedSeats.length > 0);
      return `
        ${stepperHtml}
        ${quotaHtml}
        <div class="grid grid-cols-2 p-0.5 rounded-md bg-canvas border border-hairline text-xs">
          <button type="button" data-pick-mode="map" class="py-1.5 rounded font-medium ${pickMode === 'map' ? 'bg-subtle text-zinc-100 border border-stroke/60' : 'text-zinc-400'}">Pick on Map</button>
          <button type="button" data-pick-mode="best" class="py-1.5 rounded font-medium ${pickMode === 'best' ? 'bg-subtle text-zinc-100 border border-stroke/60' : 'text-zinc-400'}">Auto-Assign</button>
        </div>

        ${pickMode === 'map'
          ? `<div class="space-y-2">
              <div class="text-[11px] text-zinc-400">Click up to ${remainingQuota} available seat(s) on the map.</div>
              ${selectedSeats.length
                ? `<div class="divide-y divide-hairline border-y border-hairline tabular-nums">
                    ${selectedSeats
                      .map((s) => {
                        const p = zonePriceByCode.get(s.zone_code) || 0;
                        return `<div class="py-2 flex items-center justify-between text-xs">
                          <span class="font-mono text-zinc-200">${escapeHtml(s.zone_code)} &middot; Row ${escapeHtml(s.row_label)} &middot; Seat ${escapeHtml(s.seat_number)}</span>
                          <div class="flex items-center gap-2">
                            <span class="font-mono text-zinc-300">${formatCurrency(p)}</span>
                            <button type="button" data-remove-seat="${s.id}" class="text-zinc-500 hover:text-rose-400">&times;</button>
                          </div>
                        </div>`;
                      })
                      .join('')}
                  </div>`
                : `<div class="py-6 rounded-md border border-dashed border-hairline text-center text-xs text-zinc-500">No seats selected</div>`}
            </div>`
          : `<div class="space-y-3">
              <div class="space-y-1">
                <label class="text-[11px] text-zinc-400">Zone</label>
                <select data-best-zone class="w-full px-2.5 py-1.5 rounded-md bg-canvas border border-hairline text-xs text-zinc-100">
                  ${zones.map((z) => `<option value="${escapeHtml(z.code)}" ${z.code === activeZone ? 'selected' : ''}>${escapeHtml(z.code)} — ${escapeHtml(z.name)} (${formatCurrency(z.price)})</option>`).join('')}
                </select>
              </div>
              <div class="space-y-1">
                <label class="text-[11px] text-zinc-400">Ticket Quantity</label>
                <div class="grid grid-cols-4 gap-1.5 tabular-nums">
                  ${[1, 2, 3, 4]
                    .map(
                      (n) => `<button type="button" data-best-qty="${n}" ${n > remainingQuota ? 'disabled' : ''}
                        class="py-1.5 rounded-md border text-xs font-mono ${
                          bestQty === n && n <= remainingQuota
                            ? 'bg-indigo-500 border-indigo-400 text-white'
                            : 'bg-canvas border-hairline text-zinc-300'
                        } ${n > remainingQuota ? 'opacity-35 cursor-not-allowed' : ''}">${n}</button>`
                    )
                    .join('')}
                </div>
              </div>
            </div>`}

        <div class="pt-3 border-t border-hairline space-y-1 text-xs tabular-nums">
          <div class="flex justify-between text-zinc-400"><span>Tickets Subtotal</span><span class="font-mono">${formatCurrency(subtotal)}</span></div>
          <div class="flex justify-between text-zinc-400"><span>Service Fee (5%)</span><span class="font-mono">${formatCurrency(fee)}</span></div>
          <div class="flex justify-between text-sm font-semibold text-zinc-100 pt-1.5"><span>Total Payable</span><span class="font-mono">${formatCurrency(total)}</span></div>
        </div>

        <button type="button" data-action="to-review" ${canContinue ? '' : 'disabled'}
          class="w-full py-2 rounded-md bg-indigo-500 hover:bg-indigo-400 disabled:opacity-35 text-xs font-medium text-white transition">
          Continue to Review
        </button>`;
    }

    // STEP 2: Review & Reserve
    if (step === 2) {
      return `
        ${stepperHtml}
        <div class="space-y-2 text-xs tabular-nums">
          <div class="font-medium text-zinc-200">Review Selection</div>
          <div class="divide-y divide-hairline border-y border-hairline">
            ${pickMode === 'map'
              ? selectedSeats
                  .map((s) => {
                    const p = zonePriceByCode.get(s.zone_code) || 0;
                    return `<div class="py-2 flex justify-between">
                      <span class="font-mono text-zinc-300">${escapeHtml(s.zone_code)} &middot; Row ${escapeHtml(s.row_label)} Seat ${escapeHtml(s.seat_number)}</span>
                      <span class="font-mono text-zinc-100">${formatCurrency(p)}</span>
                    </div>`;
                  })
                  .join('')
              : `<div class="py-2 flex justify-between">
                  <span class="text-zinc-300">Auto-Assign &middot; Zone ${escapeHtml(activeZone)} &times; ${bestQty}</span>
                  <span class="font-mono text-zinc-100">${formatCurrency(subtotal)}</span>
                </div>`}
          </div>
          <div class="flex justify-between text-zinc-400 pt-1"><span>Subtotal</span><span class="font-mono">${formatCurrency(subtotal)}</span></div>
          <div class="flex justify-between text-zinc-400"><span>5% Service Fee</span><span class="font-mono">${formatCurrency(fee)}</span></div>
          <div class="flex justify-between text-sm font-semibold text-zinc-100 pt-2 border-t border-hairline"><span>Total Payable</span><span class="font-mono">${formatCurrency(total)}</span></div>
        </div>
        <div class="flex gap-2">
          <button type="button" data-action="back-select" class="px-3 py-2 rounded-md bg-subtle border border-stroke text-xs text-zinc-300">Back</button>
          <button type="button" data-action="lock-seats" class="flex-1 py-2 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">
            Reserve Seats &amp; Proceed
          </button>
        </div>`;
    }

    // STEP 3: Active Hold — Payment + Countdown
    if (step === 3 && activeOrder) {
      const msLeft = new Date(activeOrder.expires_at).getTime() - Date.now();
      return `
        ${stepperHtml}
        <div class="p-3 rounded-md bg-amber-500/10 border border-amber-500/30 flex items-center justify-between tabular-nums">
          <div>
            <div class="text-xs font-semibold text-amber-200">Seats Reserved</div>
            <div class="text-[11px] text-amber-300/80 font-mono">Order ${escapeHtml(shortId(activeOrder.id))}</div>
          </div>
          <div data-ttl-display class="text-base font-mono font-semibold text-amber-300">${formatCountdown(msLeft)}</div>
        </div>

        <div class="space-y-1.5 text-xs tabular-nums">
          <div class="divide-y divide-hairline border-y border-hairline">
            ${activeOrder.items
              .map(
                (s) => `<div class="py-1.5 flex justify-between">
                  <span class="font-mono text-zinc-300">${escapeHtml(s.zone_code)} &middot; Row ${escapeHtml(s.row_label)} Seat ${escapeHtml(s.seat_number)}</span>
                  <span class="font-mono text-zinc-100">${formatCurrency(s.price)}</span>
                </div>`
              )
              .join('')}
          </div>
          <div class="flex justify-between text-zinc-400 pt-1"><span>Subtotal</span><span class="font-mono">${formatCurrency(activeOrder.subtotal)}</span></div>
          <div class="flex justify-between text-zinc-400"><span>5% Service Fee</span><span class="font-mono">${formatCurrency(activeOrder.service_fee)}</span></div>
          <div class="flex justify-between text-sm font-semibold text-zinc-100 pt-1.5"><span>Final Payable</span><span class="font-mono">${formatCurrency(activeOrder.total_amount)}</span></div>
        </div>

        <button type="button" data-action="pay-now" class="w-full py-2.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-semibold text-white">
          Pay ${formatCurrency(activeOrder.total_amount)}
        </button>

        <details class="rounded-md bg-canvas border border-hairline p-2.5 text-[11px]">
          <summary class="cursor-pointer text-zinc-400 select-none">Gateway Simulation Options</summary>
          <div class="mt-2 flex gap-3 text-zinc-300">
            <label class="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="radio" name="pay-sim-mode" value="success" ${paymentResultMode === 'success' ? 'checked' : ''} /> Success Callback
            </label>
            <label class="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="radio" name="pay-sim-mode" value="fail" ${paymentResultMode === 'fail' ? 'checked' : ''} /> Decline Callback
            </label>
          </div>
        </details>

        <button type="button" data-action="cancel-hold" class="w-full py-1.5 rounded-md bg-subtle hover:bg-rose-950/50 border border-hairline text-xs text-zinc-400 hover:text-rose-300">
          Cancel Reservation
        </button>`;
    }

    // STEP 4: Webhook Processing & Final Receipt
    if (step === 4) {
      if (step4State === 'processing') {
        return `
          ${stepperHtml}
          <div class="py-8 text-center space-y-2.5">
            <div class="w-6 h-6 mx-auto rounded-full border-2 border-indigo-400 border-t-transparent animate-spin"></div>
            <div class="text-xs font-medium text-zinc-100">Awaiting Payment Confirmation</div>
            <p class="text-[11px] text-zinc-500">Verifying asynchronous gateway webhook signature...</p>
          </div>`;
      }
      if (step4State === 'paid' && activeOrder) {
        return `
          ${stepperHtml}
          <div class="p-4 rounded-md bg-emerald-500/10 border border-emerald-500/30 space-y-2 tabular-nums">
            <div class="flex items-center justify-between">
              <span class="text-xs font-semibold text-emerald-300">Payment Confirmed</span>
              ${badgeHtml('PAID', 'green')}
            </div>
            <div class="text-xs text-zinc-300 font-mono">Order ${escapeHtml(shortId(activeOrder.id))}</div>
            <div class="text-xs text-zinc-400">Seats: <span class="font-mono text-zinc-100">${escapeHtml(activeOrder.items.map((i) => `${i.zone_code} ${i.row_label}-${i.seat_number}`).join(', '))}</span></div>
            <div class="text-sm font-semibold text-zinc-100 pt-1 border-t border-emerald-500/20">Paid ${formatCurrency(activeOrder.total_amount)}</div>
          </div>
          <div class="flex gap-2">
            <a href="#/my-orders" class="flex-1 text-center py-2 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">View My Tickets</a>
            <button type="button" data-action="reset-flow" class="px-3 py-2 rounded-md bg-subtle border border-stroke text-xs text-zinc-200">Done</button>
          </div>`;
      }
      const isFailed = step4State === 'failed';
      const isExpired = step4State === 'expired';
      return `
        ${stepperHtml}
        <div class="p-4 rounded-md ${isFailed ? 'bg-rose-500/10 border-rose-500/30' : 'bg-canvas border-hairline'} border space-y-1.5">
          <div class="text-xs font-semibold ${isFailed ? 'text-rose-300' : 'text-zinc-200'}">
            ${isFailed ? 'Payment Declined' : isExpired ? 'Reservation Expired' : 'Reservation Cancelled'}
          </div>
          <p class="text-xs text-zinc-400 leading-relaxed">
            Your held seats and ticket quota have been released back to the available pool.
          </p>
        </div>
        <button type="button" data-action="reset-flow" class="w-full py-2 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">
          Select Seats Again
        </button>`;
    }

    return '';
  }

  function renderBookingPanel() {
    const html = buildBookingHtml();
    const desktop = content.querySelector('#booking-panel-desktop');
    const mobile = content.querySelector('#booking-panel-mobile');
    if (desktop) desktop.innerHTML = html;
    if (mobile) mobile.innerHTML = html;

    const barSummary = content.querySelector('#mobile-bar-summary');
    if (barSummary) {
      if (viewer) barSummary.textContent = 'Read-only mode';
      else if (step === 3 && activeOrder) barSummary.textContent = `Reserved · ${formatCurrency(activeOrder.total_amount)}`;
      else if (selectedIds.size > 0) barSummary.textContent = `${selectedIds.size} seat(s) selected`;
      else barSummary.textContent = `Zone ${activeZone} · ${Math.max(0, 4 - usedTickets)} quota available`;
    }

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
        await withButtonLoading(e.currentTarget, 'Reserving...', async () => {
          const payload =
            pickMode === 'map'
              ? { event_id: ev.id, seat_ids: Array.from(selectedIds) }
              : { event_id: ev.id, zone_code: activeZone, quantity: bestQty };
          const res = await apiRequest('/api/v1/orders', {
            method: 'POST',
            headers: { 'Idempotency-Key': newIdempotencyKey() },
            json: payload,
          });
          if (!res.ok) {
            if (res.errorCode === 'SEAT_UNAVAILABLE') {
              showConflictBanner(res.errorMessage);
              selectedIds.clear();
              step = 1;
              await loadSeats(false);
              renderBookingPanel();
              return;
            }
            showToast('Reservation failed', res.errorMessage, 'err', res.reqId);
            return;
          }
          showConflictBanner('');
          activeOrder = normalizeOrder(res.data);
          myOrderIds.add(activeOrder.id);
          selectedIds.clear();
          step = 3;
          startTtlCountdown();
          showToast('Seats reserved', `${activeOrder.items.length} seat(s) held for checkout.`, 'ok', res.reqId);
          await Promise.all([loadSeats(false), loadUserEventOrders()]);
          renderBookingPanel();
        });
      });

      container.querySelector('[data-action="pay-now"]')?.addEventListener('click', async (e) => {
        if (!activeOrder) return;
        await withButtonLoading(e.currentTarget, 'Processing...', async () => {
          const res = await apiRequest(`/api/v1/orders/${encodeURIComponent(activeOrder.id)}/pay`, {
            method: 'POST',
            json: { simulate_result: paymentResultMode, delay_ms: 120 },
          });
          if (!res.ok) {
            showToast('Payment error', res.errorMessage, 'err', res.reqId);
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
        await withButtonLoading(e.currentTarget, 'Releasing...', async () => {
          const res = await apiRequest(`/api/v1/orders/${encodeURIComponent(activeOrder.id)}/cancel`, { method: 'POST' });
          if (!res.ok) {
            showToast('Cancel failed', res.errorMessage, 'err', res.reqId);
            return;
          }
          clearInterval(ttlInterval);
          step = 4;
          step4State = 'cancelled';
          showToast('Reservation cancelled', 'Seats returned to available inventory.', 'info', res.reqId);
          await Promise.all([loadSeats(false), loadUserEventOrders()]);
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

  // Wire toolbar controls
  content.querySelector('#chk-avail-only').onchange = (e) => {
    onlyAvailable = e.target.checked;
    renderSeatGrid();
  };
  content.querySelector('#inp-row-jump').oninput = (e) => {
    rowFilter = e.target.value.trim();
    renderSeatGrid();
  };
  content.querySelector('#btn-zoom-in').onclick = () => {
    zoom = Math.min(2, +(zoom + 0.15).toFixed(2));
    applyTransform();
  };
  content.querySelector('#btn-zoom-out').onclick = () => {
    zoom = Math.max(0.6, +(zoom - 0.15).toFixed(2));
    applyTransform();
  };
  content.querySelector('#btn-zoom-fit').onclick = () => {
    zoom = 1;
    panX = 0;
    panY = 0;
    applyTransform();
  };
  content.querySelector('#btn-load-more-seats').onclick = () => loadSeats(true);

  // Drag-to-pan
  const viewport = content.querySelector('#map-viewport');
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

  // Mobile sheet controls
  const sheet = content.querySelector('#mobile-sheet');
  content.querySelector('#btn-toggle-sheet').onclick = () => {
    mobileSheetOpen = !mobileSheetOpen;
    sheet.classList.toggle('hidden', !mobileSheetOpen);
  };
  const closeSheet = () => {
    mobileSheetOpen = false;
    sheet.classList.add('hidden');
  };
  content.querySelector('#btn-close-sheet').onclick = closeSheet;
  content.querySelector('#mobile-sheet-backdrop').onclick = closeSheet;

  renderZoneTabs();
  renderBookingPanel();
  await Promise.all([loadSeats(false), loadUserEventOrders()]);
  if (destroyed) return () => {};

  // Live WebSocket stream using exact backend frame contract: { type: 'seat_update', seq, order_id, status, seat_ids }
  const batcher = createRafBatcher((frames) => {
    let touchesMyOrder = false;
    for (const msg of frames) {
      applySeatUpdateEvent(msg);
      if (msg.order_id && myOrderIds.has(String(msg.order_id))) {
        touchesMyOrder = true;
      }
    }
    updateZoneFooterCount();
    const label = content.querySelector('#ws-label');
    if (label && lastSeq > 0) label.textContent = `Live · seq #${lastSeq}`;
    if (touchesMyOrder) {
      loadUserEventOrders();
    }
  });

  wsClient = new ManagedWebSocket({
    buildUrl: () => `/ws/events/${eventId}?since_seq=${lastSeq}`,
    onMessage: (msg) => {
      if (msg.type === 'hello' && typeof msg.current_seq === 'number') {
        if (lastSeq === 0) {
          lastSeq = msg.current_seq;
        } else if (msg.current_seq - lastSeq > 500) {
          // Missed window exceeds WS 500-delta replay cap -> reload full seat snapshot
          lastSeq = msg.current_seq;
          loadSeats(false);
        }
        const label = content.querySelector('#ws-label');
        if (label) label.textContent = `Live · seq #${lastSeq}`;
      } else if (msg.type === 'seat_update' || msg.type === 'seat_status_changed') {
        batcher.push(msg);
      }
    },
    onStatus: (state, detail) => {
      const dot = content.querySelector('#ws-dot');
      const label = content.querySelector('#ws-label');
      if (!dot || !label) return;
      label.textContent = state === 'live' ? `Live · seq #${lastSeq}` : detail || state;
      dot.className = `w-1.5 h-1.5 rounded-full ${
        state === 'live' ? 'bg-emerald-400' : state === 'revoked' ? 'bg-rose-500' : 'bg-amber-400 animate-pulse'
      }`;
    },
    onAuthRevoked: () => showSessionExpiredModal(location.hash),
  });
  wsClient.connect();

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

/* ============================================================================
 * 2. OPERATIONS CONSOLE: SEAT MANAGEMENT & INVENTORY INSPECTOR (#/ops/seats)
 * ============================================================================ */
export async function renderOpsSeatsPage(queryParams = new URLSearchParams()) {
  let destroyed = false;
  let wsClient = null;
  const user = getUser();

  const content = renderOpsShell({
    activeRoute: '#/ops/seats',
    title: 'Seat Management',
    description: 'Inspect real-time seat inventory across pricing zones, filter seat states, and launch bulk imports.',
    breadcrumbs: [{ label: 'Operations', href: '#/ops/overview' }, { label: 'Seat Management' }],
  });

  content.innerHTML = skeletonHtml(4, 'h-16');

  const evRes = await apiRequest('/api/v1/events?limit=100');
  if (destroyed) return () => {};
  let events = evRes.ok ? (evRes.data?.items || []) : [];
  if (!isAdmin(user) && !isViewer(user)) {
    events = events.filter((e) => e.owner_id === user.id);
  } else if (isViewer(user)) {
    events = events.filter((e) => e.status === 'PUBLISHED');
  }

  if (!events.length) {
    content.innerHTML = emptyStateHtml({
      icon: 'seats',
      title: 'No events available for seat inspection',
      description: isViewer(user) ? 'No published events exist yet.' : 'Create a draft event first, then import seats.',
      actionHtml: !isViewer(user) ? `<a href="#/ops/events?new=1" class="px-3 py-1.5 rounded-md bg-indigo-500 text-xs text-white">Create Event</a>` : '',
    });
    return () => {};
  }

  let selectedEventId = Number(queryParams.get('event_id') || events[0].id);
  if (!events.some((e) => e.id === selectedEventId)) selectedEventId = events[0].id;
  let activeZone = '';
  let statusFilter = '';
  let seats = [];
  let nextCursor = null;
  let lastSeq = 0;

  content.innerHTML = `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <select id="ops-seat-ev" class="bg-surface border border-hairline rounded-md px-3 py-1.5 text-xs text-zinc-100">
            ${events.map((e) => `<option value="${e.id}" ${e.id === selectedEventId ? 'selected' : ''}>#${e.id} ${escapeHtml(e.title)} (${e.status})</option>`).join('')}
          </select>
          <select id="ops-seat-zone" class="bg-surface border border-hairline rounded-md px-2.5 py-1.5 text-xs text-zinc-200"></select>
          <select id="ops-seat-status" class="bg-surface border border-hairline rounded-md px-2.5 py-1.5 text-xs text-zinc-200">
            <option value="">All Seat States</option>
            <option value="AVAILABLE">Available</option>
            <option value="LOCKED">Locked (Held)</option>
            <option value="SOLD">Sold</option>
          </select>
        </div>
        <div class="flex items-center gap-2" id="ops-seat-actions"></div>
      </div>

      <!-- Metric Strip -->
      <div id="ops-seat-strip" class="grid grid-cols-2 sm:grid-cols-4 divide-x divide-hairline bg-surface border border-hairline rounded-lg tabular-nums"></div>

      <!-- Dense Seat Inventory Table -->
      <div id="ops-seat-table" class="bg-surface border border-hairline rounded-lg overflow-hidden"></div>
      <div class="flex justify-center">
        <button type="button" id="btn-ops-seat-more" class="hidden px-3.5 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-300">Load More Seats</button>
      </div>
    </div>
  `;

  function bindWs(evId) {
    wsClient?.close();
    wsClient = new ManagedWebSocket({
      buildUrl: () => `/ws/events/${evId}?since_seq=${lastSeq}`,
      onMessage: (msg) => {
        if (msg.type === 'seat_update' && Array.isArray(msg.seat_ids)) {
          if (msg.seq > lastSeq) lastSeq = msg.seq;
          let changed = false;
          for (const sid of msg.seat_ids) {
            const row = seats.find((s) => s.id === Number(sid));
            if (row) {
              row.status = msg.status;
              changed = true;
            }
          }
          if (changed) renderView();
        }
      },
      onStatus: () => {},
      onAuthRevoked: () => showSessionExpiredModal(location.hash),
    });
    wsClient.connect();
  }

  async function loadEventSeats(reset = true) {
    const ev = events.find((e) => e.id === selectedEventId);
    if (!ev) return;

    const zoneSel = content.querySelector('#ops-seat-zone');
    if (reset) {
      zoneSel.innerHTML =
        `<option value="">All Zones</option>` +
        ev.zones.map((z) => `<option value="${escapeHtml(z.code)}" ${z.code === activeZone ? 'selected' : ''}>Zone ${escapeHtml(z.code)} (${formatCurrency(z.price)})</option>`).join('');

      const actBox = content.querySelector('#ops-seat-actions');
      actBox.innerHTML = `
        <a href="#/events/${ev.id}/book" class="px-2.5 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-300">Open Visual Map</a>
        ${canManageEvent(ev, user) && ev.status === 'DRAFT'
          ? `<a href="#/ops/imports?event_id=${ev.id}" class="px-3 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">Import Seats</a>`
          : ''}`;
    }

    const params = new URLSearchParams({ limit: '250' });
    if (activeZone) params.set('zone_code', activeZone);
    if (statusFilter) params.set('status', statusFilter);
    if (!reset && nextCursor) params.set('cursor', String(nextCursor));

    const res = await apiRequest(`/api/v1/events/${selectedEventId}/seats?${params}`);
    if (destroyed || !res.ok) return;
    seats = reset ? (res.data?.items || []) : [...seats, ...(res.data?.items || [])];
    nextCursor = res.data?.next_cursor || null;
    lastSeq = Math.max(lastSeq, res.data?.last_seq || 0);
    content.querySelector('#btn-ops-seat-more').classList.toggle('hidden', !nextCursor);
    renderView();
    if (reset) bindWs(selectedEventId);
  }

  function renderView() {
    const ev = events.find((e) => e.id === selectedEventId);
    const priceMap = new Map((ev?.zones || []).map((z) => [z.code, z.price]));
    const avail = seats.filter((s) => s.status === 'AVAILABLE').length;
    const locked = seats.filter((s) => s.status === 'LOCKED').length;
    const sold = seats.filter((s) => s.status === 'SOLD').length;

    content.querySelector('#ops-seat-strip').innerHTML = [
      { k: 'Loaded Seats', v: seats.length + (nextCursor ? '+' : '') },
      { k: 'Available', v: avail, cls: 'text-emerald-400' },
      { k: 'Reserved (Locked)', v: locked, cls: 'text-amber-400' },
      { k: 'Sold', v: sold, cls: 'text-indigo-300' },
    ]
      .map(
        (m) => `<div class="p-3.5">
          <div class="text-[11px] text-zinc-500">${m.k}</div>
          <div class="text-lg font-mono font-semibold mt-0.5 ${m.cls || 'text-zinc-100'}">${m.v}</div>
        </div>`
      )
      .join('');

    const tableWrap = content.querySelector('#ops-seat-table');
    if (!seats.length) {
      tableWrap.innerHTML = `<div class="p-6">${emptyStateHtml({
        icon: 'seats',
        title: 'No seats loaded',
        description: ev?.status === 'DRAFT' ? 'Import a CSV or JSON seat file to populate this event.' : 'No seats match your current filter.',
      })}</div>`;
      return;
    }

    tableWrap.innerHTML = `
      <div class="overflow-x-auto max-h-[480px]">
        <table class="ops-table w-full text-left text-xs tabular-nums">
          <thead class="bg-canvas/80 border-b border-hairline text-[11px] text-zinc-400 sticky top-0">
            <tr>
              <th class="px-4 py-2.5">Seat ID</th>
              <th class="px-4 py-2.5">Zone</th>
              <th class="px-4 py-2.5">Row</th>
              <th class="px-4 py-2.5">Seat #</th>
              <th class="px-4 py-2.5">Price</th>
              <th class="px-4 py-2.5">Live Status</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-hairline font-mono">
            ${seats
              .map((s) => {
                const tone = s.status === 'AVAILABLE' ? 'green' : s.status === 'LOCKED' ? 'amber' : 'gray';
                return `<tr class="hover:bg-subtle/40">
                  <td class="px-4 py-2 text-zinc-500">#${s.id}</td>
                  <td class="px-4 py-2 text-zinc-200">${escapeHtml(s.zone_code)}</td>
                  <td class="px-4 py-2 text-zinc-300">${escapeHtml(s.row_label)}</td>
                  <td class="px-4 py-2 text-zinc-300">${escapeHtml(s.seat_number)}</td>
                  <td class="px-4 py-2 text-zinc-300">${formatCurrency(priceMap.get(s.zone_code) || 0)}</td>
                  <td class="px-4 py-2 font-sans">${badgeHtml(s.status, tone, s.status === 'AVAILABLE')}</td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`;
  }

  content.querySelector('#ops-seat-ev').onchange = (e) => {
    selectedEventId = Number(e.target.value);
    activeZone = '';
    lastSeq = 0;
    loadEventSeats(true);
  };
  content.querySelector('#ops-seat-zone').onchange = (e) => {
    activeZone = e.target.value;
    loadEventSeats(true);
  };
  content.querySelector('#ops-seat-status').onchange = (e) => {
    statusFilter = e.target.value;
    loadEventSeats(true);
  };
  content.querySelector('#btn-ops-seat-more').onclick = () => loadEventSeats(false);

  await loadEventSeats(true);

  return () => {
    destroyed = true;
    wsClient?.close();
  };
}
