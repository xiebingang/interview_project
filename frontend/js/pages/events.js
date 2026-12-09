/**
 * Customer Event Discovery (#/events), Event Detail (#/events/:id),
 * and Operations Event Management (#/ops/events) with Slide-Over Editor & 409 Conflict Diff.
 */

import { apiRequest } from '../api.js';
import { canCreateEvents, canManageEvent, canReportEvent, getUser, isAdmin, isViewer } from '../auth.js';
import { iconSvg } from '../icons.js';
import {
  badgeHtml,
  closeDrawer,
  closeModal,
  emptyStateHtml,
  errorStateHtml,
  openDrawer,
  openModal,
  renderAccessDenied,
  renderOpsShell,
  renderStorefrontShell,
  showToast,
  skeletonHtml,
  withButtonLoading,
} from '../ui.js';
import {
  escapeHtml,
  formatCalendarBadge,
  formatCurrency,
  formatDateTime,
  formatRelativeTime,
  getLocalTimeZone,
  getSaleWindowState,
  normalizeOrder,
  toDateTimeLocalValue,
  unwrapList,
} from '../utils.js';

/** Format remaining milliseconds into Dd HH:MM:SS for upcoming event countdowns. */
function formatSaleCountdown(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return d > 0 ? `${d}d ${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/** Check real seat availability for an event (returns { hasSeats, hasAvailable }). */
async function probeEventAvailability(eventId) {
  const [anyRes, availRes] = await Promise.all([
    apiRequest(`/api/v1/events/${eventId}/seats?limit=1`, { suppressAuthModal: true }),
    apiRequest(`/api/v1/events/${eventId}/seats?status=AVAILABLE&limit=1`, { suppressAuthModal: true }),
  ]);
  const hasSeats = anyRes.ok && (anyRes.data?.items?.length || 0) > 0;
  const hasAvailable = availRes.ok && (availRes.data?.items?.length || 0) > 0;
  return { hasSeats, hasAvailable, isSoldOut: hasSeats && !hasAvailable };
}

/* ============================================================================
 * 1. CUSTOMER STOREFRONT: EVENT DISCOVERY (#/events)
 * ============================================================================ */
export async function renderBrowseEvents() {
  let destroyed = false;
  const user = getUser();
  const content = renderStorefrontShell({ activeRoute: '#/events' });

  let nextCursor = null;
  let allItems = [];
  const availabilityCache = new Map(); // eventId -> { hasSeats, hasAvailable, isSoldOut }
  let selectedCategory = '';
  let saleFilter = 'all'; // 'all' | 'open' | 'upcoming' | 'sold_out' | 'ended'
  let sortBy = 'sale_start_at';
  let sortOrder = 'asc';
  let searchQuery = '';

  content.innerHTML = `
    <div class="space-y-6">
      <!-- Editorial Header -->
      <div class="flex flex-wrap items-end justify-between gap-4 pb-5 border-b border-hairline">
        <div>
          <h1 class="text-2xl font-semibold tracking-tight text-zinc-100">Live Events</h1>
          <p class="text-xs text-zinc-400 mt-1">Discover concerts, conferences, and festivals with real-time seat selection.</p>
        </div>
        ${canCreateEvents(user) ? `
          <a href="#/ops/events?new=1" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-200 transition">
            ${iconSvg('plus', 'w-3.5 h-3.5 text-indigo-400')}
            <span>Create Event</span>
          </a>` : ''}
      </div>

      <!-- Search, Filter & Sort Toolbar -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
          <div class="relative flex-1 max-w-xs">
            <span class="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500">${iconSvg('search', 'w-3.5 h-3.5')}</span>
            <input id="ev-search" type="search" placeholder="Search events or venues..."
              class="w-full bg-surface border border-hairline focus:border-indigo-500 focus:outline-none rounded-md pl-8 pr-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500" />
          </div>
          <div id="cat-pills" class="flex flex-wrap items-center gap-1 text-xs">
            ${[
              { val: '', label: 'All' },
              { val: 'music', label: 'Music' },
              { val: 'tech', label: 'Tech' },
              { val: 'festival', label: 'Festival' },
            ]
              .map(
                (c) => `<button type="button" data-cat="${c.val}" class="px-2.5 py-1.5 rounded-md border text-xs transition ${
                  c.val === '' ? 'bg-subtle border-stroke text-zinc-100 font-medium' : 'bg-transparent border-transparent text-zinc-400 hover:text-zinc-200'
                }">${c.label}</button>`
              )
              .join('')}
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2 text-xs">
          <select id="ev-sale-filter" class="bg-surface border border-hairline rounded-md px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-indigo-500">
            <option value="all">Status: All Published</option>
            <option value="open">On Sale Now</option>
            <option value="upcoming">Upcoming</option>
            <option value="sold_out">Sold Out</option>
            <option value="ended">Ended</option>
          </select>
          <select id="ev-sort" class="bg-surface border border-hairline rounded-md px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-indigo-500">
            <option value="sale_start_at:asc">Sort: Soonest Sale</option>
            <option value="created_at:desc">Sort: Recently Added</option>
            <option value="sale_start_at:desc">Sort: Latest Sale</option>
          </select>
        </div>
      </div>

      <!-- Event List -->
      <div id="discover-list"></div>

      <div class="flex justify-center pt-2">
        <button type="button" id="btn-discover-more" class="hidden px-4 py-2 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs font-medium text-zinc-200">
          Load More Events
        </button>
      </div>
    </div>
  `;

  const listEl = content.querySelector('#discover-list');
  const moreBtn = content.querySelector('#btn-discover-more');

  function renderList() {
    const visible = allItems.filter((ev) => {
      const probe = availabilityCache.get(ev.id);
      const sale = getSaleWindowState(ev, Boolean(probe?.isSoldOut));
      if (saleFilter !== 'all' && sale.state !== saleFilter) return false;
      return true;
    });

    if (!visible.length) {
      listEl.innerHTML = emptyStateHtml({
        icon: 'ticket',
        title: 'No matching events',
        description: 'Try clearing your search query or switching the availability filter.',
        actionHtml: `<button type="button" id="btn-reset-discovery" class="px-3 py-1.5 rounded-md bg-subtle hover:bg-zinc-800 border border-stroke text-xs text-zinc-200">Reset Filters</button>`,
      });
      listEl.querySelector('#btn-reset-discovery')?.addEventListener('click', () => {
        searchQuery = '';
        selectedCategory = '';
        saleFilter = 'all';
        content.querySelector('#ev-search').value = '';
        content.querySelector('#ev-sale-filter').value = 'all';
        syncCatPills();
        fetchEvents(true);
      });
      return;
    }

    listEl.innerHTML = `
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        ${visible
          .map((ev) => {
            const probe = availabilityCache.get(ev.id);
            const sale = getSaleWindowState(ev, Boolean(probe?.isSoldOut));
            const cal = formatCalendarBadge(ev.sale_start_at);
            const prices = (ev.zones || []).map((z) => z.price);
            const minPrice = prices.length ? Math.min(...prices) : 0;
            const maxPrice = prices.length ? Math.max(...prices) : 0;
            const priceText = prices.length
              ? minPrice === maxPrice
                ? formatCurrency(minPrice)
                : `From ${formatCurrency(minPrice)}`
              : 'Pricing TBD';

            const primaryLabel =
              sale.state === 'open' && !isViewer(user)
                ? 'Get Tickets'
                : 'View Details';
            const primaryHref =
              sale.state === 'open' && !isViewer(user)
                ? `#/events/${ev.id}`
                : `#/events/${ev.id}`;

            return `
              <article class="group bg-surface border border-hairline hover:border-stroke rounded-lg p-5 flex flex-col justify-between gap-5 transition">
                <div class="space-y-3.5">
                  <div class="flex items-start justify-between gap-3">
                    <div class="flex items-center gap-2.5">
                      <div class="w-11 py-1 rounded-md bg-canvas border border-hairline text-center tabular-nums">
                        <div class="text-[9px] font-semibold tracking-wider text-indigo-400">${escapeHtml(cal.month)}</div>
                        <div class="text-sm font-semibold text-zinc-100 leading-tight">${escapeHtml(cal.day)}</div>
                      </div>
                      <div>
                        <span class="text-[11px] font-medium uppercase tracking-wider text-zinc-400">${escapeHtml(ev.category)}</span>
                        <div class="text-xs text-zinc-400 flex items-center gap-1 mt-0.5">
                          ${iconSvg('mapPin', 'w-3 h-3 text-zinc-500')}
                          <span class="truncate max-w-[175px]">${escapeHtml(ev.venue)}</span>
                        </div>
                      </div>
                    </div>
                    ${badgeHtml(sale.label, sale.tone, sale.state === 'open')}
                  </div>

                  <div>
                    <a href="#/events/${ev.id}" class="text-base font-semibold text-zinc-100 group-hover:text-indigo-300 transition leading-snug line-clamp-1">
                      ${escapeHtml(ev.title)}
                    </a>
                    <p class="text-xs text-zinc-400 mt-1 line-clamp-2 leading-relaxed">
                      ${escapeHtml(ev.description || 'Live event with reserved seating.')}
                    </p>
                  </div>
                </div>

                <div class="pt-3.5 border-t border-hairline flex items-center justify-between gap-3">
                  <div class="tabular-nums">
                    <div class="text-[10px] uppercase tracking-wider text-zinc-500">Tickets</div>
                    <div class="text-sm font-semibold text-zinc-100">${escapeHtml(priceText)}</div>
                  </div>
                  <a href="${primaryHref}" class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-medium transition ${
                    sale.state === 'open' && !isViewer(user)
                      ? 'bg-indigo-500 hover:bg-indigo-400 text-white'
                      : 'bg-subtle hover:bg-zinc-800 border border-stroke text-zinc-200'
                  }">
                    <span>${primaryLabel}</span>
                    ${iconSvg('arrowRight', 'w-3.5 h-3.5')}
                  </a>
                </div>
              </article>`;
          })
          .join('')}
      </div>`;
  }

  async function fetchEvents(reset = true) {
    if (reset) {
      nextCursor = null;
      allItems = [];
      listEl.innerHTML = skeletonHtml(6, 'h-28');
    }
    // Customer storefront shows PUBLISHED events cleanly (drafts belong in Organizer/Ops Events)
    const params = new URLSearchParams({
      limit: '12',
      status: 'PUBLISHED',
      sort_by: sortBy,
      sort_order: sortOrder,
    });
    if (searchQuery) params.set('q', searchQuery);
    if (selectedCategory) params.set('category', selectedCategory);
    if (nextCursor) params.set('cursor', nextCursor);

    const res = await apiRequest(`/api/v1/events?${params}`);
    if (destroyed) return;
    if (!res.ok) {
      listEl.innerHTML = errorStateHtml({ title: 'Could not load events', message: res.errorMessage, retryId: 'btn-retry-ev' });
      listEl.querySelector('#btn-retry-ev')?.addEventListener('click', () => fetchEvents(true));
      return;
    }

    const batch = res.data?.items || [];
    allItems = reset ? batch : [...allItems, ...batch];
    nextCursor = res.data?.next_cursor || null;
    moreBtn.classList.toggle('hidden', !nextCursor);

    // Probe real seat inventory in parallel for newly loaded events to badge Sold Out accurately
    await Promise.all(
      batch
        .filter((ev) => !availabilityCache.has(ev.id))
        .map(async (ev) => {
          const info = await probeEventAvailability(ev.id);
          availabilityCache.set(ev.id, info);
        })
    );
    if (!destroyed) renderList();
  }

  function syncCatPills() {
    content.querySelectorAll('#cat-pills button').forEach((b) => {
      const active = b.dataset.cat === selectedCategory;
      b.className = `px-2.5 py-1.5 rounded-md border text-xs transition ${
        active ? 'bg-subtle border-stroke text-zinc-100 font-medium' : 'bg-transparent border-transparent text-zinc-400 hover:text-zinc-200'
      }`;
    });
  }

  content.querySelectorAll('#cat-pills button').forEach((btn) => {
    btn.onclick = () => {
      selectedCategory = btn.dataset.cat;
      syncCatPills();
      fetchEvents(true);
    };
  });

  let searchTimer = null;
  content.querySelector('#ev-search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchQuery = e.target.value.trim();
      fetchEvents(true);
    }, 260);
  });

  content.querySelector('#ev-sale-filter').onchange = (e) => {
    saleFilter = e.target.value;
    renderList();
  };

  content.querySelector('#ev-sort').onchange = (e) => {
    const [sb, so] = e.target.value.split(':');
    sortBy = sb;
    sortOrder = so;
    fetchEvents(true);
  };

  moreBtn.onclick = () => fetchEvents(false);
  await fetchEvents(true);

  return () => {
    destroyed = true;
    clearTimeout(searchTimer);
  };
}

/* ============================================================================
 * 2. CUSTOMER STOREFRONT: DEDICATED EVENT DETAIL PAGE (#/events/:id)
 * ============================================================================ */
export async function renderEventDetailPage(eventId) {
  let destroyed = false;
  let countdownTimer = null;
  const user = getUser();
  const viewer = isViewer(user);
  const content = renderStorefrontShell({ activeRoute: '#/events' });
  content.innerHTML = skeletonHtml(4, 'h-24');

  const evRes = await apiRequest(`/api/v1/events/${eventId}`);
  if (destroyed) return () => {};
  if (!evRes.ok) {
    content.innerHTML = errorStateHtml({ title: 'Event unavailable', message: evRes.errorMessage });
    return () => {};
  }

  const ev = evRes.data;
  const zones = ev.zones || [];

  // Probe per-zone live availability counts + user's active orders in parallel
  const [zoneAvailEntries, ordersRes] = await Promise.all([
    Promise.all(
      zones.map(async (z) => {
        const [allZ, availZ] = await Promise.all([
          apiRequest(`/api/v1/events/${eventId}/seats?zone_code=${encodeURIComponent(z.code)}&limit=500`, { suppressAuthModal: true }),
          apiRequest(`/api/v1/events/${eventId}/seats?zone_code=${encodeURIComponent(z.code)}&status=AVAILABLE&limit=500`, { suppressAuthModal: true }),
        ]);
        const totalLoaded = allZ.ok ? (allZ.data?.items?.length || 0) : 0;
        const totalPlus = allZ.ok && allZ.data?.next_cursor ? '+' : '';
        const availLoaded = availZ.ok ? (availZ.data?.items?.length || 0) : 0;
        const availPlus = availZ.ok && availZ.data?.next_cursor ? '+' : '';
        return [z.code, { totalLoaded, totalPlus, availLoaded, availPlus }];
      })
    ),
    !viewer ? apiRequest(`/api/v1/orders?event_id=${eventId}&limit=50`, { suppressAuthModal: true }) : Promise.resolve({ ok: false }),
  ]);

  if (destroyed) return () => {};
  const zoneStats = new Map(zoneAvailEntries);
  const totalSeatsAny = Array.from(zoneStats.values()).reduce((s, x) => s + x.totalLoaded, 0);
  const totalAvailAny = Array.from(zoneStats.values()).reduce((s, x) => s + x.availLoaded, 0);
  const isSoldOut = totalSeatsAny > 0 && totalAvailAny === 0;
  const sale = getSaleWindowState(ev, isSoldOut);

  const userOrders = ordersRes.ok ? unwrapList(ordersRes.data).map(normalizeOrder) : [];
  const pendingOrder = userOrders.find(
    (o) => o.status === 'PENDING_PAYMENT' && new Date(o.expires_at).getTime() > Date.now()
  );

  const tz = getLocalTimeZone();

  content.innerHTML = `
    <div class="space-y-6">
      <!-- Breadcrumb & Organizer Shortcut -->
      <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
        <div class="flex items-center gap-1.5">
          <a href="#/events" class="hover:text-zinc-100 inline-flex items-center gap-1">${iconSvg('arrowLeft', 'w-3.5 h-3.5')} Events</a>
          <span>/</span>
          <span class="text-zinc-200 truncate max-w-xs">${escapeHtml(ev.title)}</span>
        </div>
        <div class="flex items-center gap-2">
          ${canManageEvent(ev, user) ? `<a href="#/ops/events?edit=${ev.id}" class="px-2.5 py-1 rounded-md bg-surface hover:bg-subtle border border-hairline text-zinc-300">Manage Event</a>` : ''}
          ${canReportEvent(ev, user) ? `<a href="#/ops/reports?event_id=${ev.id}" class="px-2.5 py-1 rounded-md bg-surface hover:bg-subtle border border-hairline text-zinc-300">Sales Report</a>` : ''}
        </div>
      </div>

      ${pendingOrder ? `
        <div class="px-4 py-3 rounded-lg bg-amber-500/10 border border-amber-500/30 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div class="text-amber-200">
            <span class="font-semibold">Active Seat Reservation:</span>
            You have ${pendingOrder.items.length} reserved ticket(s) (${formatCurrency(pendingOrder.total_amount)}) awaiting payment.
          </div>
          <a href="#/events/${ev.id}/book" class="px-3 py-1.5 rounded-md bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold">
            Resume Checkout
          </a>
        </div>` : ''}

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        <!-- Left 7 Cols: Event Overview & Details -->
        <div class="lg:col-span-7 space-y-6">
          <div class="space-y-3 pb-6 border-b border-hairline">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-xs font-medium uppercase tracking-wider text-indigo-400">${escapeHtml(ev.category)}</span>
              <span class="text-zinc-600">&middot;</span>
              ${badgeHtml(sale.label, sale.tone, sale.state === 'open')}
            </div>
            <h1 class="text-2xl sm:text-3xl font-semibold tracking-tight text-zinc-100 leading-tight">${escapeHtml(ev.title)}</h1>
            <p class="text-sm text-zinc-300 leading-relaxed whitespace-pre-line">${escapeHtml(ev.description || 'Official ticketed event with real-time seat selection.')}</p>
          </div>

          <!-- Venue & Sale Schedule -->
          <div class="grid sm:grid-cols-2 gap-4">
            <div class="p-4 rounded-lg bg-surface border border-hairline space-y-1">
              <div class="text-[11px] font-medium uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
                ${iconSvg('mapPin', 'w-3.5 h-3.5')} Venue
              </div>
              <div class="text-sm font-medium text-zinc-100 pt-0.5">${escapeHtml(ev.venue)}</div>
            </div>
            <div class="p-4 rounded-lg bg-surface border border-hairline space-y-1 tabular-nums">
              <div class="text-[11px] font-medium uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
                ${iconSvg('clock', 'w-3.5 h-3.5')} Sale Schedule (${escapeHtml(tz)})
              </div>
              <div class="text-xs text-zinc-200 pt-0.5">Opens: <span class="font-mono">${escapeHtml(formatDateTime(ev.sale_start_at, tz))}</span></div>
              <div class="text-xs text-zinc-400">Closes: <span class="font-mono">${escapeHtml(formatDateTime(ev.sale_end_at, tz))}</span></div>
            </div>
          </div>

          <!-- Purchase Policy -->
          <div class="space-y-2 pt-2">
            <h2 class="text-xs font-semibold uppercase tracking-wider text-zinc-400">Booking Rules &amp; Fees</h2>
            <ul class="text-xs text-zinc-400 space-y-1.5 list-disc list-inside leading-relaxed">
              <li>Select exact seats on the interactive stadium map or auto-assign best available seats by zone.</li>
              <li>Purchase limit: <span class="text-zinc-200 font-medium">1 to 4 tickets per order</span>, maximum <span class="text-zinc-200 font-medium">4 tickets per account</span> for this event.</li>
              <li>A transparent <span class="text-zinc-200 font-medium">5% service fee</span> (rounded to the nearest dollar) applies at checkout.</li>
              <li>Reserved seats are held exclusively during checkout until payment completes or the hold timer expires.</li>
            </ul>
          </div>
        </div>

        <!-- Right 5 Cols: Ticket Zones & Booking Entry CTA -->
        <aside class="lg:col-span-5 bg-surface border border-hairline rounded-lg p-5 space-y-5 lg:sticky lg:top-20">
          <div class="flex items-center justify-between border-b border-hairline pb-3.5">
            <div>
              <h2 class="text-sm font-semibold text-zinc-100">Ticket Zones &amp; Pricing</h2>
              <p class="text-[11px] text-zinc-400 mt-0.5">Live seat availability across sections</p>
            </div>
            ${sale.state === 'upcoming' ? `
              <div class="text-right tabular-nums">
                <div class="text-[10px] uppercase tracking-wider text-zinc-500">Opens In</div>
                <div id="detail-countdown" class="text-xs font-mono font-semibold text-indigo-300">--:--:--</div>
              </div>` : ''}
          </div>

          <div class="divide-y divide-hairline">
            ${zones
              .map((z) => {
                const st = zoneStats.get(z.code) || { totalLoaded: 0, availLoaded: 0, availPlus: '' };
                const availBadge =
                  st.totalLoaded === 0
                    ? badgeHtml('No seats loaded', 'gray')
                    : st.availLoaded === 0
                    ? badgeHtml('Sold Out', 'red')
                    : badgeHtml(`${st.availLoaded}${st.availPlus} available`, 'green');
                return `
                  <div class="py-3 flex items-center justify-between gap-3">
                    <div>
                      <div class="text-xs font-semibold text-zinc-100">Zone ${escapeHtml(z.code)} &mdash; ${escapeHtml(z.name)}</div>
                      <div class="mt-1">${availBadge}</div>
                    </div>
                    <div class="text-right tabular-nums">
                      <div class="text-sm font-mono font-semibold text-zinc-100">${formatCurrency(z.price)}</div>
                      <div class="text-[10px] text-zinc-500">+ 5% fee</div>
                    </div>
                  </div>`;
              })
              .join('')}
          </div>

          <div class="pt-1 space-y-2">
            <a href="#/events/${ev.id}/book" class="w-full py-2.5 px-4 rounded-md font-medium text-xs flex items-center justify-center gap-2 transition ${
              sale.state === 'open' && !viewer
                ? 'bg-indigo-500 hover:bg-indigo-400 text-white'
                : 'bg-subtle hover:bg-zinc-800 border border-stroke text-zinc-200'
            }">
              <span>${
                viewer
                  ? 'Inspect Live Seat Map (Read-Only)'
                  : pendingOrder
                  ? 'Resume Reserved Seats'
                  : sale.state === 'open'
                  ? 'Select Seats & Book'
                  : 'Preview Interactive Seat Map'
              }</span>
              ${iconSvg('arrowRight', 'w-3.5 h-3.5')}
            </a>
            ${viewer ? `<p class="text-[11px] text-zinc-500 text-center">Signed in as Viewer (read-only mode).</p>` : ''}
          </div>
        </aside>
      </div>
    </div>
  `;

  if (sale.state === 'upcoming') {
    const startMs = new Date(ev.sale_start_at).getTime();
    const tick = () => {
      const el = content.querySelector('#detail-countdown');
      if (!el) return;
      const diff = startMs - Date.now();
      el.textContent = formatSaleCountdown(diff);
    };
    tick();
    countdownTimer = setInterval(tick, 1000);
  }

  return () => {
    destroyed = true;
    clearInterval(countdownTimer);
  };
}

/* ============================================================================
 * 3. OPERATIONS CONSOLE: EVENT MANAGEMENT (#/ops/events)
 * ============================================================================ */
export async function renderManageEvents(queryParams = new URLSearchParams()) {
  const user = getUser();
  if (!canCreateEvents(user)) {
    renderAccessDenied('Only User and Admin accounts can create or manage events.');
    return () => {};
  }

  let destroyed = false;
  let nextCursor = null;
  let items = [];
  let statusFilter = '';
  let sortBy = 'created_at';
  let sortOrder = 'desc';
  let q = '';

  const content = renderOpsShell({
    activeRoute: '#/ops/events',
    title: 'Events',
    description: isAdmin(user)
      ? 'Manage event catalog, pricing zones, publishing state, and seat imports across all organizers.'
      : 'Manage events you created, configure pricing zones, import seats, and publish to the storefront.',
    breadcrumbs: [{ label: 'Operations', href: '#/ops/overview' }, { label: 'Events' }],
    actionsHtml: `
      <button type="button" id="btn-new-event" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white transition">
        ${iconSvg('plus', 'w-3.5 h-3.5')}
        <span>New Event</span>
      </button>`,
  });

  content.innerHTML = `
    <div class="space-y-4">
      <!-- Filter Bar -->
      <div class="flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
          <div class="relative w-64">
            <span class="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500">${iconSvg('search', 'w-3.5 h-3.5')}</span>
            <input id="m-search" type="search" placeholder="Filter by title..."
              class="w-full bg-surface border border-hairline focus:border-indigo-500 focus:outline-none rounded-md pl-8 pr-3 py-1.5 text-xs text-zinc-100" />
          </div>
          <select id="m-status" class="bg-surface border border-hairline rounded-md px-2.5 py-1.5 text-xs text-zinc-200">
            <option value="">All Statuses</option>
            <option value="DRAFT">Draft</option>
            <option value="PUBLISHED">Published</option>
          </select>
          <select id="m-sort" class="bg-surface border border-hairline rounded-md px-2.5 py-1.5 text-xs text-zinc-200">
            <option value="created_at:desc">Created: Newest</option>
            <option value="created_at:asc">Created: Oldest</option>
            <option value="sale_start_at:asc">Sale Start: Earliest</option>
            <option value="sale_start_at:desc">Sale Start: Latest</option>
          </select>
        </div>
        <button type="button" id="m-refresh" class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-300">
          ${iconSvg('refresh', 'w-3.5 h-3.5')} <span>Refresh</span>
        </button>
      </div>

      <!-- High-Density Events Table -->
      <div id="ops-events-wrap" class="bg-surface border border-hairline rounded-lg overflow-hidden"></div>

      <div class="flex justify-center">
        <button type="button" id="btn-m-more" class="hidden px-3.5 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-300">
          Load Next Page
        </button>
      </div>
    </div>
  `;

  const wrap = content.querySelector('#ops-events-wrap');
  const moreBtn = content.querySelector('#btn-m-more');

  async function fetchManagedEvents(reset = true) {
    if (reset) {
      nextCursor = null;
      items = [];
      wrap.innerHTML = `<div class="p-4">${skeletonHtml(5, 'h-10')}</div>`;
    }
    const params = new URLSearchParams({ limit: '25', sort_by: sortBy, sort_order: sortOrder });
    if (q) params.set('q', q);
    if (statusFilter) params.set('status', statusFilter);
    if (nextCursor) params.set('cursor', nextCursor);

    const res = await apiRequest(`/api/v1/events?${params}`);
    if (destroyed) return;
    if (!res.ok) {
      wrap.innerHTML = `<div class="p-4">${errorStateHtml({ message: res.errorMessage })}</div>`;
      return;
    }

    let batch = res.data?.items || [];
    // Scope regular User's view to events they own (Admin sees all)
    if (!isAdmin(user)) {
      batch = batch.filter((ev) => ev.owner_id === user.id);
    }
    items = reset ? batch : [...items, ...batch];
    nextCursor = res.data?.next_cursor || null;
    moreBtn.classList.toggle('hidden', !nextCursor);
    renderTable();
  }

  function renderTable() {
    if (!items.length) {
      wrap.innerHTML = `<div class="p-6">${emptyStateHtml({
        icon: 'events',
        title: 'No events found',
        description: isAdmin(user)
          ? 'No events match your active filters.'
          : 'You have not created any events yet. Create a draft event to configure zones and import seats.',
        actionHtml: `<button type="button" id="btn-empty-create" class="px-3 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">Create First Event</button>`,
      })}</div>`;
      wrap.querySelector('#btn-empty-create')?.addEventListener('click', () => openEventEditorDrawer(null));
      return;
    }

    wrap.innerHTML = `
      <div class="overflow-x-auto">
        <table class="ops-table w-full text-left text-xs">
          <thead class="bg-canvas/60 border-b border-hairline text-[11px] font-medium text-zinc-400">
            <tr>
              <th class="px-4 py-2.5">Event</th>
              <th class="px-4 py-2.5">Venue</th>
              <th class="px-4 py-2.5">Sale Window</th>
              <th class="px-4 py-2.5">Zones</th>
              <th class="px-4 py-2.5">Status</th>
              <th class="px-4 py-2.5">Updated</th>
              <th class="px-4 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-hairline">
            ${items
              .map((ev) => {
                const sale = getSaleWindowState(ev);
                const editable = canManageEvent(ev, user);
                const zoneSummary = (ev.zones || []).map((z) => `${z.code} (${formatCurrency(z.price)})`).join(', ');
                return `
                  <tr class="hover:bg-subtle/40 transition">
                    <td class="px-4 py-3">
                      <div class="font-medium text-zinc-100">
                        <a href="#/events/${ev.id}" class="hover:text-indigo-300">${escapeHtml(ev.title)}</a>
                      </div>
                      <div class="text-[11px] text-zinc-500 font-mono tabular-nums">#${ev.id} &middot; ${escapeHtml(ev.category)} &middot; v${ev.version}</div>
                    </td>
                    <td class="px-4 py-3 text-zinc-300 max-w-[160px] truncate">${escapeHtml(ev.venue)}</td>
                    <td class="px-4 py-3 font-mono text-[11px] text-zinc-400 tabular-nums whitespace-nowrap">
                      <div>${escapeHtml(formatDateTime(ev.sale_start_at))}</div>
                      <div class="text-zinc-500">to ${escapeHtml(formatDateTime(ev.sale_end_at))}</div>
                    </td>
                    <td class="px-4 py-3 text-zinc-300 max-w-[180px] truncate tabular-nums" title="${escapeHtml(zoneSummary)}">
                      ${escapeHtml(zoneSummary || '—')}
                    </td>
                    <td class="px-4 py-3 whitespace-nowrap">${badgeHtml(sale.label, sale.tone, sale.state === 'open')}</td>
                    <td class="px-4 py-3 text-zinc-500 whitespace-nowrap tabular-nums">${escapeHtml(formatRelativeTime(ev.updated_at))}</td>
                    <td class="px-4 py-3 text-right whitespace-nowrap space-x-1">
                      <a href="#/ops/seats?event_id=${ev.id}" class="inline-block px-2 py-1 rounded hover:bg-subtle text-zinc-300">Seats</a>
                      ${editable && ev.status === 'DRAFT'
                        ? `<a href="#/ops/imports?event_id=${ev.id}" class="inline-block px-2 py-1 rounded hover:bg-subtle text-indigo-300">Import</a>
                           <button type="button" data-pub-id="${ev.id}" class="px-2 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 font-medium">Publish</button>`
                        : ''}
                      ${editable
                        ? `<button type="button" data-edit-id="${ev.id}" class="px-2 py-1 rounded hover:bg-subtle text-zinc-300">Edit</button>
                           <button type="button" data-del-id="${ev.id}" class="px-2 py-1 rounded hover:bg-rose-950/60 text-rose-400">Delete</button>`
                        : ''}
                    </td>
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`;

    wrap.querySelectorAll('button[data-edit-id]').forEach((b) => {
      b.onclick = () => {
        const ev = items.find((x) => x.id === Number(b.dataset.editId));
        if (ev) openEventEditorDrawer(ev);
      };
    });
    wrap.querySelectorAll('button[data-pub-id]').forEach((b) => {
      b.onclick = () => {
        const ev = items.find((x) => x.id === Number(b.dataset.pubId));
        if (ev) openPublishDialog(ev);
      };
    });
    wrap.querySelectorAll('button[data-del-id]').forEach((b) => {
      b.onclick = () => {
        const ev = items.find((x) => x.id === Number(b.dataset.delId));
        if (ev) openDeleteDialog(ev);
      };
    });
  }

  /** Pre-flight Publish Confirmation Dialog (notes one-way irreversible state transition). */
  async function openPublishDialog(ev) {
    const probe = await probeEventAvailability(ev.id);
    const modal = openModal({
      title: 'Publish Event',
      subtitle: ev.title,
      bodyHtml: `
        <div class="space-y-3">
          <div class="p-3 rounded-md bg-canvas border border-hairline space-y-2 tabular-nums">
            <div class="flex justify-between"><span>Pricing zones (${ev.zones.length})</span><span class="text-emerald-400 font-medium">Configured</span></div>
            <div class="flex justify-between"><span>Imported seats</span><span class="${probe.hasSeats ? 'text-emerald-400' : 'text-amber-400'} font-medium">${probe.hasSeats ? 'Seats ready' : '0 seats imported'}</span></div>
            <div class="flex justify-between"><span>Sale opens</span><span class="font-mono text-zinc-200">${escapeHtml(formatDateTime(ev.sale_start_at))}</span></div>
          </div>
          <p class="text-amber-300/90 leading-relaxed">
            Publishing is permanent (there is no unpublish endpoint once live) and locks further bulk seat imports for this event.
          </p>
        </div>`,
      footerHtml: `
        <button type="button" id="pub-cancel" class="px-3 py-1.5 rounded-md bg-subtle text-xs text-zinc-300">Cancel</button>
        <button type="button" id="pub-confirm" class="px-3.5 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white">Publish Event</button>`,
    });
    modal.querySelector('#pub-cancel').onclick = closeModal;
    modal.querySelector('#pub-confirm').onclick = async (e) => {
      await withButtonLoading(e.currentTarget, 'Publishing...', async () => {
        const res = await apiRequest(`/api/v1/events/${ev.id}/publish`, { method: 'POST' });
        closeModal();
        if (!res.ok) {
          showToast('Publish failed', res.errorMessage, 'err', res.reqId);
          return;
        }
        showToast('Event published', `${ev.title} is now live.`, 'ok', res.reqId);
        await fetchManagedEvents(true);
      });
    };
  }

  /** Destructive Delete Confirmation Dialog. */
  function openDeleteDialog(ev) {
    const modal = openModal({
      title: 'Delete Event',
      subtitle: `#${ev.id} ${ev.title}`,
      bodyHtml: `
        <div class="space-y-2.5">
          <p class="leading-relaxed">Permanently delete <strong>${escapeHtml(ev.title)}</strong> and all unbooked seats? Events with existing orders are protected and cannot be deleted.</p>
        </div>`,
      footerHtml: `
        <button type="button" id="del-cancel" class="px-3 py-1.5 rounded-md bg-subtle text-xs text-zinc-300">Cancel</button>
        <button type="button" id="del-confirm" class="px-3.5 py-1.5 rounded-md bg-rose-600 hover:bg-rose-500 text-xs font-medium text-white">Delete Permanently</button>`,
    });
    modal.querySelector('#del-cancel').onclick = closeModal;
    modal.querySelector('#del-confirm').onclick = async (e) => {
      await withButtonLoading(e.currentTarget, 'Deleting...', async () => {
        const res = await apiRequest(`/api/v1/events/${ev.id}`, { method: 'DELETE' });
        closeModal();
        if (!res.ok) {
          showToast('Cannot delete event', res.errorMessage, 'err', res.reqId);
          return;
        }
        showToast('Event deleted', ev.title, 'ok', res.reqId);
        await fetchManagedEvents(true);
      });
    };
  }

  /** Slide-Over Drawer for Creating or Editing an Event (plus 409 Optimistic-Lock Conflict Modal). */
  function openEventEditorDrawer(existingEv = null) {
    const isEdit = Boolean(existingEv);
    const now = Date.now();
    let zonesDraft = isEdit
      ? existingEv.zones.map((z) => ({ code: z.code, name: z.name, price: z.price }))
      : [
          { code: 'VIP', name: 'VIP Front Arena', price: 3800 },
          { code: 'A', name: 'Reserved Floor A', price: 2400 },
        ];

    const drawer = openDrawer({
      title: isEdit ? `Edit Event #${existingEv.id}` : 'Create Event',
      subtitle: isEdit
        ? `Optimistic lock version v${existingEv.version} · Zones are fixed after creation`
        : 'New events start as Draft so you can import seats before publishing.',
      widthClass: 'max-w-xl',
      bodyHtml: `
        <form id="ev-drawer-form" class="space-y-4" novalidate>
          <div id="ev-form-err" class="hidden p-2.5 rounded-md bg-rose-500/10 border border-rose-500/30 text-rose-300"></div>

          <div class="space-y-1">
            <label class="block font-medium text-zinc-300">Event Title</label>
            <input id="f-title" type="text" required maxlength="255" value="${escapeHtml(existingEv?.title || '')}" placeholder="e.g. 2026 Taipei Arena Symphony"
              class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-3 py-2 text-xs text-zinc-100" />
          </div>

          <div class="grid grid-cols-2 gap-3">
            <div class="space-y-1">
              <label class="block font-medium text-zinc-300">Category</label>
              <input id="f-category" type="text" required maxlength="64" value="${escapeHtml(existingEv?.category || 'music')}" placeholder="music / tech / festival"
                class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-3 py-2 text-xs text-zinc-100" />
            </div>
            <div class="space-y-1">
              <label class="block font-medium text-zinc-300">Venue</label>
              <input id="f-venue" type="text" required maxlength="255" value="${escapeHtml(existingEv?.venue || '')}" placeholder="Taipei Dome"
                class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-3 py-2 text-xs text-zinc-100" />
            </div>
          </div>

          <div class="space-y-1">
            <label class="block font-medium text-zinc-300">Description</label>
            <textarea id="f-desc" rows="3" placeholder="Event details, schedule notes, and entry information..."
              class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-3 py-2 text-xs text-zinc-100">${escapeHtml(existingEv?.description || '')}</textarea>
          </div>

          <div class="grid grid-cols-2 gap-3">
            <div class="space-y-1">
              <label class="block font-medium text-zinc-300">Sale Opens (Local Time)</label>
              <input id="f-start" type="datetime-local" required
                value="${toDateTimeLocalValue(existingEv?.sale_start_at || new Date(now - 60000).toISOString())}"
                class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-3 py-2 text-xs text-zinc-100" />
            </div>
            <div class="space-y-1">
              <label class="block font-medium text-zinc-300">Sale Closes (Local Time)</label>
              <input id="f-end" type="datetime-local" required
                value="${toDateTimeLocalValue(existingEv?.sale_end_at || new Date(now + 7 * 86400000).toISOString())}"
                class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-3 py-2 text-xs text-zinc-100" />
            </div>
          </div>

          <!-- Pricing Zones -->
          <div class="space-y-2 pt-2 border-t border-hairline">
            <div class="flex items-center justify-between">
              <label class="font-medium text-zinc-300">Pricing Zones</label>
              ${!isEdit ? `<button type="button" id="btn-add-zone" class="text-indigo-400 hover:text-indigo-300 font-medium">+ Add Zone</button>` : `<span class="text-[11px] text-zinc-500">Locked after creation</span>`}
            </div>
            <div id="zones-editor" class="space-y-2"></div>
          </div>
        </form>`,
      footerHtml: `
        <button type="button" id="ev-cancel-btn" class="px-3 py-1.5 rounded-md bg-subtle text-xs text-zinc-300">Cancel</button>
        <button type="button" id="ev-save-btn" class="px-4 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">
          ${isEdit ? 'Save Changes' : 'Create Draft Event'}
        </button>`,
    });

    function renderZonesRows() {
      const box = drawer.querySelector('#zones-editor');
      box.innerHTML = zonesDraft
        .map(
          (z, idx) => `
          <div class="grid grid-cols-12 gap-2 items-center">
            <input data-z-code="${idx}" ${isEdit ? 'disabled' : ''} placeholder="Code (VIP)" value="${escapeHtml(z.code)}"
              class="col-span-3 bg-canvas border border-hairline rounded-md px-2.5 py-1.5 font-mono text-xs text-zinc-100 disabled:opacity-50" />
            <input data-z-name="${idx}" ${isEdit ? 'disabled' : ''} placeholder="Section Name" value="${escapeHtml(z.name)}"
              class="col-span-5 bg-canvas border border-hairline rounded-md px-2.5 py-1.5 text-xs text-zinc-100 disabled:opacity-50" />
            <input data-z-price="${idx}" ${isEdit ? 'disabled' : ''} type="number" min="0" placeholder="Price" value="${Number(z.price)}"
              class="col-span-3 bg-canvas border border-hairline rounded-md px-2.5 py-1.5 font-mono text-xs text-zinc-100 disabled:opacity-50 tabular-nums" />
            <div class="col-span-1 text-right">
              ${!isEdit && zonesDraft.length > 1 ? `<button type="button" data-z-del="${idx}" class="text-zinc-500 hover:text-rose-400">&times;</button>` : ''}
            </div>
          </div>`
        )
        .join('');

      if (!isEdit) {
        box.querySelectorAll('[data-z-code]').forEach((inp) => {
          inp.oninput = () => { zonesDraft[Number(inp.dataset.zCode)].code = inp.value.trim().toUpperCase(); };
        });
        box.querySelectorAll('[data-z-name]').forEach((inp) => {
          inp.oninput = () => { zonesDraft[Number(inp.dataset.zName)].name = inp.value; };
        });
        box.querySelectorAll('[data-z-price]').forEach((inp) => {
          inp.oninput = () => { zonesDraft[Number(inp.dataset.zPrice)].price = Number(inp.value || 0); };
        });
        box.querySelectorAll('[data-z-del]').forEach((btn) => {
          btn.onclick = () => {
            zonesDraft.splice(Number(btn.dataset.zDel), 1);
            renderZonesRows();
          };
        });
      }
    }
    renderZonesRows();

    drawer.querySelector('#btn-add-zone')?.addEventListener('click', () => {
      zonesDraft.push({ code: '', name: '', price: 1200 });
      renderZonesRows();
    });
    drawer.querySelector('#ev-cancel-btn').onclick = closeDrawer;

    drawer.querySelector('#ev-save-btn').onclick = async (e) => {
      const errEl = drawer.querySelector('#ev-form-err');
      errEl.classList.add('hidden');
      const showErr = (m) => {
        errEl.textContent = m;
        errEl.classList.remove('hidden');
      };

      const title = drawer.querySelector('#f-title').value.trim();
      const category = drawer.querySelector('#f-category').value.trim();
      const venue = drawer.querySelector('#f-venue').value.trim();
      const description = drawer.querySelector('#f-desc').value.trim();
      const startVal = drawer.querySelector('#f-start').value;
      const endVal = drawer.querySelector('#f-end').value;

      if (!title || !category || !venue) return showErr('Title, category, and venue are required.');
      const saleStart = new Date(startVal);
      const saleEnd = new Date(endVal);
      if (Number.isNaN(saleStart.getTime()) || Number.isNaN(saleEnd.getTime()) || saleEnd <= saleStart) {
        return showErr('Sale close time must be after sale open time.');
      }

      if (!isEdit) {
        if (!zonesDraft.length || zonesDraft.some((z) => !z.code || !z.name || z.price < 0)) {
          return showErr('Every zone must have a code, name, and non-negative price.');
        }
        const codes = zonesDraft.map((z) => z.code);
        if (new Set(codes).size !== codes.length) return showErr('Zone codes must be unique.');
      }

      await withButtonLoading(e.currentTarget, 'Saving...', async () => {
        if (!isEdit) {
          const res = await apiRequest('/api/v1/events', {
            method: 'POST',
            json: {
              title,
              description,
              category,
              venue,
              sale_start_at: saleStart.toISOString(),
              sale_end_at: saleEnd.toISOString(),
              zones: zonesDraft,
            },
          });
          if (!res.ok) return showErr(res.errorMessage);
          closeDrawer();
          showToast('Draft event created', `#${res.data.id} ${res.data.title}`, 'ok', res.reqId);
          await fetchManagedEvents(true);
        } else {
          const patchPayload = {
            version: existingEv.version,
            title,
            description,
            category,
            venue,
            sale_start_at: saleStart.toISOString(),
            sale_end_at: saleEnd.toISOString(),
          };
          const res = await apiRequest(`/api/v1/events/${existingEv.id}`, {
            method: 'PATCH',
            json: patchPayload,
          });
          if (res.status === 409 && res.errorCode === 'VERSION_CONFLICT') {
            await openVersionConflictModal(existingEv.id, patchPayload);
            return;
          }
          if (!res.ok) return showErr(res.errorMessage);
          closeDrawer();
          showToast('Event updated', `Saved v${res.data.version}`, 'ok', res.reqId);
          await fetchManagedEvents(true);
        }
      });
    };
  }

  /** Optimistic Locking 409 VERSION_CONFLICT Side-by-Side Diff & Resolution Modal. */
  async function openVersionConflictModal(eventId, attemptedPatch) {
    const latestRes = await apiRequest(`/api/v1/events/${eventId}`);
    if (!latestRes.ok) return;
    const latest = latestRes.data;

    const modal = openModal({
      title: 'Concurrent Edit Conflict (409)',
      subtitle: `Server is now at v${latest.version} (your draft was based on v${attemptedPatch.version}).`,
      maxWidth: 'max-w-lg',
      bodyHtml: `
        <div class="space-y-3">
          <div class="grid grid-cols-2 gap-3 text-xs">
            <div class="p-3 rounded-md bg-canvas border border-hairline space-y-1">
              <div class="font-semibold text-zinc-300">Current Server (v${latest.version})</div>
              <div class="text-zinc-400">Title: <span class="text-zinc-100">${escapeHtml(latest.title)}</span></div>
              <div class="text-zinc-400">Venue: <span class="text-zinc-100">${escapeHtml(latest.venue)}</span></div>
            </div>
            <div class="p-3 rounded-md bg-canvas border border-indigo-500/30 space-y-1">
              <div class="font-semibold text-indigo-300">Your Unsaved Changes</div>
              <div class="text-zinc-400">Title: <span class="text-zinc-100">${escapeHtml(attemptedPatch.title)}</span></div>
              <div class="text-zinc-400">Venue: <span class="text-zinc-100">${escapeHtml(attemptedPatch.venue)}</span></div>
            </div>
          </div>
          <p class="text-zinc-400">Choose whether to discard your draft and reload v${latest.version}, or apply your edits on top of v${latest.version}.</p>
        </div>`,
      footerHtml: `
        <button type="button" id="conf-reload" class="px-3 py-1.5 rounded-md bg-subtle text-xs text-zinc-200">Discard &amp; Reload Server</button>
        <button type="button" id="conf-overwrite" class="px-3.5 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">Apply on v${latest.version}</button>`,
    });

    modal.querySelector('#conf-reload').onclick = async () => {
      closeModal();
      closeDrawer();
      await fetchManagedEvents(true);
      openEventEditorDrawer(latest);
    };
    modal.querySelector('#conf-overwrite').onclick = async (e) => {
      await withButtonLoading(e.currentTarget, 'Applying...', async () => {
        const retry = await apiRequest(`/api/v1/events/${eventId}`, {
          method: 'PATCH',
          json: { ...attemptedPatch, version: latest.version },
        });
        closeModal();
        if (!retry.ok) {
          showToast('Save failed', retry.errorMessage, 'err', retry.reqId);
          return;
        }
        closeDrawer();
        showToast('Conflict resolved', `Saved v${retry.data.version}`, 'ok', retry.reqId);
        await fetchManagedEvents(true);
      });
    };
  }

  // Wire toolbar events
  let qTimer = null;
  content.querySelector('#m-search').addEventListener('input', (e) => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      q = e.target.value.trim();
      fetchManagedEvents(true);
    }, 260);
  });
  content.querySelector('#m-status').onchange = (e) => {
    statusFilter = e.target.value;
    fetchManagedEvents(true);
  };
  content.querySelector('#m-sort').onchange = (e) => {
    const [sb, so] = e.target.value.split(':');
    sortBy = sb;
    sortOrder = so;
    fetchManagedEvents(true);
  };
  content.querySelector('#m-refresh').onclick = () => fetchManagedEvents(true);
  content.querySelector('#btn-new-event').onclick = () => openEventEditorDrawer(null);
  moreBtn.onclick = () => fetchManagedEvents(false);

  await fetchManagedEvents(true);

  // Support deep links: #/ops/events?new=1 or #/ops/events?edit=:id
  if (!destroyed) {
    if (queryParams.get('new') === '1') {
      openEventEditorDrawer(null);
    } else if (queryParams.get('edit')) {
      const targetId = Number(queryParams.get('edit'));
      const found = items.find((x) => x.id === targetId);
      if (found) openEventEditorDrawer(found);
      else {
        const single = await apiRequest(`/api/v1/events/${targetId}`);
        if (single.ok && canManageEvent(single.data, user)) openEventEditorDrawer(single.data);
      }
    }
  }

  return () => {
    destroyed = true;
    clearTimeout(qTimer);
  };
}

/** Backwards-compatible wrapper for legacy #/manage/events/new and #/manage/events/:id/edit links. */
export async function renderEventWizard(eventId = null) {
  const params = new URLSearchParams(eventId ? { edit: String(eventId) } : { new: '1' });
  return renderManageEvents(params);
}
