/** Event Discovery (#/events), Event Management (#/manage/events), and Create/Edit Wizard. */

import { apiRequest } from '../api.js';
import { canCreateEvents, canManageEvent, canReportEvent, getUser, isAdmin, isViewer } from '../auth.js';
import { badgeHtml, closeModal, openModal, renderAccessDenied, renderAppShell, showToast, withButtonLoading } from '../ui.js';
import { escapeHtml, formatCurrency, formatDateTime, formatRelativeTime, getLocalTimeZone, getSaleWindowState, toDateTimeLocalValue } from '../utils.js';

/** Browse Events discovery card grid (#/events). */
export async function renderBrowseEvents() {
  const user = getUser();
  const content = renderAppShell({
    activeRoute: '#/events',
    title: 'Discover Events',
    description: 'Browse live concerts, conferences, and festivals. Open any event to view its real-time seat map.',
    actionsHtml: canCreateEvents(user)
      ? `<a href="#/manage/events/new" class="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-semibold text-white">＋ Create Event</a>`
      : '',
  });

  let nextCursor = null;
  let allItems = [];
  let selectedCategory = '';
  let onlyOpenSale = false;
  let searchQuery = '';

  content.innerHTML = `
    <div class="space-y-5">
      <!-- Filter Bar -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <input id="ev-search" type="search" placeholder="Search events by title..." class="bg-slate-950 border border-slate-800 focus:border-sky-500 focus:outline-none rounded-lg px-3 py-1.5 text-sm w-56" />
          <div id="cat-chips" class="flex flex-wrap gap-1.5 text-xs">
            ${['', 'music', 'tech', 'festival']
              .map(
                (c) => `<button type="button" data-cat="${c}" class="px-3 py-1.5 rounded-full border transition ${
                  c === '' ? 'bg-sky-600 border-sky-500 text-white' : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-600'
                }">${c || 'All'}</button>`
              )
              .join('')}
          </div>
        </div>
        <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
          <input id="toggle-open-sale" type="checkbox" class="rounded bg-slate-950 border-slate-700" />
          <span>On sale now only</span>
        </label>
      </div>

      <!-- Cards Grid -->
      <div id="discover-grid" class="grid sm:grid-cols-2 lg:grid-cols-3 gap-4"></div>

      <div class="flex justify-center pt-2">
        <button id="btn-discover-more" class="hidden px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200">Load More Events</button>
      </div>
    </div>
  `;

  const grid = content.querySelector('#discover-grid');
  const moreBtn = content.querySelector('#btn-discover-more');

  function renderCards() {
    let visible = allItems;
    if (onlyOpenSale) {
      visible = visible.filter((ev) => getSaleWindowState(ev).state === 'open');
    }
    if (!visible.length) {
      grid.innerHTML = `
        <div class="col-span-full bg-slate-900 border border-slate-800 rounded-2xl p-10 text-center space-y-3">
          <div class="text-slate-300 font-medium">No events match your current filters.</div>
          <button type="button" id="btn-clear-filters" class="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-sky-300">Clear Filters</button>
        </div>`;
      grid.querySelector('#btn-clear-filters').onclick = () => {
        searchQuery = '';
        selectedCategory = '';
        onlyOpenSale = false;
        content.querySelector('#ev-search').value = '';
        content.querySelector('#toggle-open-sale').checked = false;
        updateCategoryChipStyles();
        fetchEvents(true);
      };
      return;
    }

    grid.innerHTML = visible
      .map((ev) => {
        const sale = getSaleWindowState(ev);
        const minPrice = ev.zones.length ? Math.min(...ev.zones.map((z) => z.price)) : 0;
        const maxPrice = ev.zones.length ? Math.max(...ev.zones.map((z) => z.price)) : 0;
        const priceLabel = minPrice === maxPrice ? formatCurrency(minPrice) : `${formatCurrency(minPrice)} – ${formatCurrency(maxPrice)}`;
        return `
          <article class="bg-slate-900 border border-slate-800 hover:border-sky-700/70 rounded-2xl p-5 flex flex-col justify-between gap-4 transition">
            <div class="space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                ${badgeHtml(ev.category, 'blue')}
                ${badgeHtml(sale.label, sale.tone)}
              </div>
              <h2 class="text-base font-semibold text-slate-100 leading-snug">${escapeHtml(ev.title)}</h2>
              <p class="text-xs text-slate-400 line-clamp-2">${escapeHtml(ev.description || 'Live ticketed event.')}</p>
              <div class="text-xs text-slate-400 space-y-1 pt-1">
                <div>📍 ${escapeHtml(ev.venue)}</div>
                <div>🕒 ${escapeHtml(formatDateTime(ev.sale_start_at))}</div>
                <div class="text-slate-200 font-medium">🎫 From ${escapeHtml(priceLabel)} · ${ev.zones.length} zone(s)</div>
              </div>
            </div>
            <div class="pt-3 border-t border-slate-800/80 flex items-center justify-between gap-2">
              <a href="#/events/${ev.id}" class="flex-1 text-center py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-semibold text-white transition">
                ${isViewer(user) ? 'View Live Seat Map' : 'Select Seats'}
              </a>
              ${canReportEvent(ev, user) ? `<a href="#/reports?event_id=${ev.id}" class="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300" title="Sales Report">📊</a>` : ''}
            </div>
          </article>`;
      })
      .join('');
  }

  async function fetchEvents(reset = true) {
    if (reset) {
      nextCursor = null;
      allItems = [];
      grid.innerHTML = `<div class="col-span-full text-center py-10 text-xs text-slate-400">Loading events...</div>`;
    }
    const params = new URLSearchParams({ limit: '12', sort_by: 'created_at', sort_order: 'desc' });
    if (searchQuery) params.set('q', searchQuery);
    if (selectedCategory) params.set('category', selectedCategory);
    // Viewers browse Published events by default (UX convenience; backend enforces read-only)
    if (isViewer(user)) params.set('status', 'PUBLISHED');
    if (nextCursor) params.set('cursor', nextCursor);

    const res = await apiRequest(`/api/v1/events?${params}`);
    if (!res.ok) {
      showToast('Failed to load events', res.errorMessage, 'err', res.reqId);
      return;
    }
    allItems = reset ? res.data.items : [...allItems, ...res.data.items];
    nextCursor = res.data.next_cursor;
    moreBtn.classList.toggle('hidden', !nextCursor);
    renderCards();
  }

  function updateCategoryChipStyles() {
    content.querySelectorAll('#cat-chips button').forEach((b) => {
      const active = b.dataset.cat === selectedCategory;
      b.className = `px-3 py-1.5 rounded-full border transition ${
        active ? 'bg-sky-600 border-sky-500 text-white' : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-600'
      }`;
    });
  }

  content.querySelectorAll('#cat-chips button').forEach((btn) => {
    btn.onclick = () => {
      selectedCategory = btn.dataset.cat;
      updateCategoryChipStyles();
      fetchEvents(true);
    };
  });

  let searchTimer = null;
  content.querySelector('#ev-search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchQuery = e.target.value.trim();
      fetchEvents(true);
    }, 300);
  });

  content.querySelector('#toggle-open-sale').onchange = (e) => {
    onlyOpenSale = e.target.checked;
    renderCards();
  };

  moreBtn.onclick = () => fetchEvents(false);
  await fetchEvents(true);
  return () => {};
}

/** Event Management dashboard (#/manage/events) for Users (own) & Admins (all). */
export async function renderManageEvents() {
  const user = getUser();
  if (!canCreateEvents(user)) {
    renderAccessDenied('Only User and Admin accounts can manage events.');
    return () => {};
  }

  const content = renderAppShell({
    activeRoute: '#/manage/events',
    title: isAdmin(user) ? 'All Events Management' : 'My Events',
    description: isAdmin(user)
      ? 'Manage all events, bulk seat imports, publishing, and sales reports across the platform.'
      : 'Create, edit, import seats, publish, and track sales for events you own.',
    actionsHtml: `<a href="#/manage/events/new" class="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-semibold text-white">＋ Create Event</a>`,
  });

  let nextCursor = null;
  let items = [];
  let statusFilter = '';
  let sortBy = 'created_at';
  let q = '';

  content.innerHTML = `
    <div class="space-y-4">
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-wrap items-center gap-3 text-xs">
        <input id="m-search" placeholder="Filter by title..." class="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 flex-1 min-w-[180px]" />
        <select id="m-status" class="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5">
          <option value="">All Status</option>
          <option value="DRAFT">Draft</option>
          <option value="PUBLISHED">Published</option>
        </select>
        <select id="m-sort" class="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5">
          <option value="created_at">Sort: Created Date</option>
          <option value="sale_start_at">Sort: Sale Start</option>
        </select>
        <button id="m-apply" class="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 font-medium">Refresh</button>
      </div>

      <div class="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead class="bg-slate-950/70 border-b border-slate-800 text-slate-400 uppercase tracking-wider text-[10px]">
              <tr>
                <th class="px-4 py-3">Event</th>
                <th class="px-4 py-3">Venue &amp; Sale Window</th>
                <th class="px-4 py-3">Status</th>
                <th class="px-4 py-3">Zones / Pricing</th>
                <th class="px-4 py-3">Updated</th>
                <th class="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody id="manage-tbody" class="divide-y divide-slate-800/80"></tbody>
          </table>
        </div>
      </div>

      <div class="flex justify-center">
        <button id="btn-m-more" class="hidden px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs">Load More (Cursor)</button>
      </div>
    </div>
  `;

  const tbody = content.querySelector('#manage-tbody');
  const moreBtn = content.querySelector('#btn-m-more');

  async function openPublishModal(ev) {
    // Quickly check if at least 1 seat exists before publishing
    const seatCheck = await apiRequest(`/api/v1/events/${ev.id}/seats?limit=1`);
    const hasSeats = seatCheck.ok && seatCheck.data.items.length > 0;
    const modal = openModal({
      title: `Publish "${ev.title}"?`,
      subtitle: 'Review the pre-flight checklist before making this event live.',
      bodyHtml: `
        <div class="space-y-3 text-xs">
          <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
            <div class="flex items-center justify-between"><span>Pricing zones configured (${ev.zones.length})</span><span class="text-emerald-400 font-semibold">✓ Ready</span></div>
            <div class="flex items-center justify-between"><span>Seats imported</span><span class="${hasSeats ? 'text-emerald-400' : 'text-amber-300'} font-semibold">${hasSeats ? '✓ Seats present' : '⚠ 0 seats (map will be empty)'}</span></div>
            <div class="flex items-center justify-between"><span>Sale start</span><span class="font-mono text-slate-300">${escapeHtml(formatDateTime(ev.sale_start_at))}</span></div>
          </div>
          <div class="p-3 rounded-xl bg-amber-950/50 border border-amber-800/80 text-amber-200">
            <b>Important:</b> Once published, bulk seat imports are locked and can no longer be uploaded to this event.
          </div>
        </div>`,
      footerHtml: `
        <button type="button" id="pub-cancel" class="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs">Cancel</button>
        <button type="button" id="pub-confirm" class="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white">Confirm &amp; Publish</button>
      `,
    });
    modal.querySelector('#pub-cancel').onclick = closeModal;
    modal.querySelector('#pub-confirm').onclick = async (e) => {
      await withButtonLoading(e.target, 'Publishing...', async () => {
        const res = await apiRequest(`/api/v1/events/${ev.id}/publish`, { method: 'POST' });
        if (!res.ok) {
          showToast('Publish Failed', res.errorMessage, 'err', res.reqId);
          return;
        }
        closeModal();
        showToast('Event Published', `"${ev.title}" is now live.`, 'ok', res.reqId);
        await load(true);
      });
    };
  }

  function openDeleteModal(ev) {
    const modal = openModal({
      title: `Delete "${ev.title}"?`,
      subtitle: 'This action cannot be undone. Events with existing orders are protected.',
      bodyHtml: `
        <div class="space-y-3 text-xs">
          <p class="text-slate-300">Type <span class="font-mono text-rose-300 font-semibold">${escapeHtml(ev.title)}</span> to confirm deletion:</p>
          <input id="del-confirm-input" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm" placeholder="Enter exact event title" />
          <div id="del-error" class="hidden p-2.5 rounded-lg bg-rose-950/70 border border-rose-800 text-rose-200"></div>
        </div>`,
      footerHtml: `
        <button type="button" id="del-cancel" class="px-3.5 py-2 rounded-lg bg-slate-800 text-xs">Cancel</button>
        <button type="button" id="del-submit" disabled class="px-4 py-2 rounded-lg bg-rose-700 hover:bg-rose-600 disabled:opacity-40 text-xs font-semibold text-white">Delete Event</button>
      `,
    });
    const inp = modal.querySelector('#del-confirm-input');
    const sub = modal.querySelector('#del-submit');
    inp.addEventListener('input', () => {
      sub.disabled = inp.value.trim() !== ev.title;
    });
    modal.querySelector('#del-cancel').onclick = closeModal;
    sub.onclick = async () => {
      await withButtonLoading(sub, 'Deleting...', async () => {
        const res = await apiRequest(`/api/v1/events/${ev.id}`, { method: 'DELETE' });
        if (!res.ok) {
          const errEl = modal.querySelector('#del-error');
          errEl.textContent = res.errorMessage;
          errEl.classList.remove('hidden');
          showToast('Delete Blocked', res.errorMessage, 'warn', res.reqId);
          return;
        }
        closeModal();
        showToast('Event Deleted', `"${ev.title}" removed.`, 'ok', res.reqId);
        await load(true);
      });
    };
  }

  function renderRows() {
    // Non-admin users see only events they own in "My Events"
    const scoped = isAdmin(user) ? items : items.filter((e) => e.owner_id === user.id);
    if (!scoped.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-10 text-center text-slate-400">
        No manageable events found. <a href="#/manage/events/new" class="text-sky-400 underline ml-1">Create your first event</a>.
      </td></tr>`;
      return;
    }
    tbody.innerHTML = scoped
      .map((ev) => {
        const sale = getSaleWindowState(ev);
        const minP = ev.zones.length ? Math.min(...ev.zones.map((z) => z.price)) : 0;
        const maxP = ev.zones.length ? Math.max(...ev.zones.map((z) => z.price)) : 0;
        const manageable = canManageEvent(ev, user);
        return `
          <tr class="hover:bg-slate-800/30 transition">
            <td class="px-4 py-3.5">
              <div class="font-semibold text-slate-100">#${ev.id} ${escapeHtml(ev.title)}</div>
              <div class="text-[11px] text-slate-400 mt-0.5">${escapeHtml(ev.category)} · owner #${ev.owner_id}</div>
            </td>
            <td class="px-4 py-3.5 text-slate-300">
              <div>${escapeHtml(ev.venue)}</div>
              <div class="text-[11px] text-slate-500 font-mono mt-0.5">${escapeHtml(formatDateTime(ev.sale_start_at))}</div>
            </td>
            <td class="px-4 py-3.5 space-y-1">
              <div>${badgeHtml(ev.status, ev.status === 'PUBLISHED' ? 'green' : 'gray')}</div>
              ${ev.status === 'PUBLISHED' ? `<div>${badgeHtml(sale.label, sale.tone)}</div>` : ''}
            </td>
            <td class="px-4 py-3.5 font-mono text-slate-300">
              <div>${ev.zones.length} zone(s)</div>
              <div class="text-[11px] text-slate-400">${formatCurrency(minP)} – ${formatCurrency(maxP)}</div>
            </td>
            <td class="px-4 py-3.5 text-slate-400 font-mono text-[11px]">
              <div>${formatRelativeTime(ev.updated_at)}</div>
              <div class="text-slate-500">v${ev.version}</div>
            </td>
            <td class="px-4 py-3.5 text-right">
              <div class="inline-flex flex-wrap justify-end gap-1.5">
                <a href="#/events/${ev.id}" class="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200">View</a>
                ${manageable ? `<a href="#/manage/events/${ev.id}/edit" class="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-sky-300">Edit</a>` : ''}
                ${manageable && ev.status === 'DRAFT' ? `<a href="#/manage/events/${ev.id}/import" class="px-2.5 py-1 rounded bg-sky-900/60 hover:bg-sky-800 text-sky-200">Import Seats</a>` : ''}
                ${manageable && ev.status === 'DRAFT' ? `<button type="button" data-pub="${ev.id}" class="px-2.5 py-1 rounded bg-emerald-800 hover:bg-emerald-700 text-emerald-100">Publish</button>` : ''}
                ${canReportEvent(ev, user) ? `<a href="#/reports?event_id=${ev.id}" class="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-indigo-300">Report</a>` : ''}
                ${manageable ? `<button type="button" data-del="${ev.id}" class="px-2.5 py-1 rounded bg-rose-950 hover:bg-rose-900 text-rose-300">Delete</button>` : ''}
              </div>
            </td>
          </tr>`;
      })
      .join('');

    tbody.querySelectorAll('button[data-pub]').forEach((b) => {
      const ev = items.find((x) => x.id === Number(b.dataset.pub));
      b.onclick = () => openPublishModal(ev);
    });
    tbody.querySelectorAll('button[data-del]').forEach((b) => {
      const ev = items.find((x) => x.id === Number(b.dataset.del));
      b.onclick = () => openDeleteModal(ev);
    });
  }

  async function load(reset = true) {
    if (reset) {
      nextCursor = null;
      items = [];
      tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-8 text-center text-slate-400">Loading...</td></tr>`;
    }
    const params = new URLSearchParams({ limit: '20', sort_by: sortBy, sort_order: 'desc' });
    if (q) params.set('q', q);
    if (statusFilter) params.set('status', statusFilter);
    if (nextCursor) params.set('cursor', nextCursor);

    const res = await apiRequest(`/api/v1/events?${params}`);
    if (!res.ok) return showToast('Failed to load events', res.errorMessage, 'err', res.reqId);
    items = reset ? res.data.items : [...items, ...res.data.items];
    nextCursor = res.data.next_cursor;
    moreBtn.classList.toggle('hidden', !nextCursor);
    renderRows();
  }

  content.querySelector('#m-apply').onclick = () => {
    q = content.querySelector('#m-search').value.trim();
    statusFilter = content.querySelector('#m-status').value;
    sortBy = content.querySelector('#m-sort').value;
    load(true);
  };
  moreBtn.onclick = () => load(false);
  await load(true);
  return () => {};
}

/** 4-Step Event Create / Edit Wizard with Optimistic Locking 409 Diff Modal. */
export async function renderEventWizard(eventId = null) {
  const user = getUser();
  if (!canCreateEvents(user)) {
    renderAccessDenied('Only User and Admin accounts can create or edit events.');
    return () => {};
  }

  const isEdit = eventId !== null;
  let original = null;
  if (isEdit) {
    const res = await apiRequest(`/api/v1/events/${eventId}`);
    if (res.status === 403) {
      renderAccessDenied('You do not have permission to edit this event.');
      return () => {};
    }
    if (!res.ok) {
      showToast('Event Not Found', res.errorMessage, 'err', res.reqId);
      location.hash = '#/manage/events';
      return () => {};
    }
    original = res.data;
    if (!canManageEvent(original, user)) {
      renderAccessDenied('Only the event owner or an Admin can edit this event.');
      return () => {};
    }
  }

  const content = renderAppShell({
    activeRoute: '#/manage/events',
    title: isEdit ? `Edit Event #${original.id}` : 'Create New Event',
    description: isEdit
      ? `Editing version v${original.version} with optimistic locking protection.`
      : 'Configure event details, sale schedule, and ticket pricing zones.',
    breadcrumbs: [
      { label: 'My Events', href: '#/manage/events' },
      { label: isEdit ? `Edit #${original.id}` : 'New Event' },
    ],
  });

  const now = new Date();
  const state = {
    step: 1,
    version: original?.version || 1,
    title: original?.title || '',
    category: original?.category || 'music',
    description: original?.description || '',
    venue: original?.venue || '',
    sale_start_at: toDateTimeLocalValue(original?.sale_start_at || new Date(now.getTime() - 3600000).toISOString()),
    sale_end_at: toDateTimeLocalValue(original?.sale_end_at || new Date(now.getTime() + 14 * 86400000).toISOString()),
    zones: original?.zones?.map((z) => ({ code: z.code, name: z.name, price: z.price })) || [
      { code: 'VIP', name: 'VIP Front', price: 5800 },
      { code: 'A', name: 'Section A', price: 3200 },
    ],
  };

  function renderWizard() {
    const steps = ['1. Basics', '2. Venue & Schedule', '3. Zones & Pricing', '4. Review'];
    content.innerHTML = `
      <div class="max-w-3xl mx-auto space-y-6">
        <!-- Stepper Header -->
        <div class="grid grid-cols-4 gap-2 text-xs">
          ${steps
            .map(
              (s, i) => `<div class="p-2.5 rounded-xl border text-center font-medium ${
                state.step === i + 1
                  ? 'bg-sky-600/20 border-sky-500 text-sky-300'
                  : state.step > i + 1
                  ? 'bg-emerald-950/40 border-emerald-800 text-emerald-300'
                  : 'bg-slate-900 border-slate-800 text-slate-500'
              }">${s}</div>`
            )
            .join('')}
        </div>

        <div id="wiz-err" class="hidden p-3 rounded-xl bg-rose-950/70 border border-rose-800 text-rose-200 text-xs"></div>

        <div class="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-5">
          ${
            state.step === 1
              ? `
            <div class="space-y-4">
              <div>
                <label class="block text-xs font-medium text-slate-300 mb-1">Event Title *</label>
                <input id="w-title" value="${escapeHtml(state.title)}" placeholder="e.g. 2026 Taipei Dome World Tour" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm" />
              </div>
              <div>
                <label class="block text-xs font-medium text-slate-300 mb-1">Category *</label>
                <input id="w-cat" list="cat-suggestions" value="${escapeHtml(state.category)}" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm" />
                <datalist id="cat-suggestions"><option value="music"><option value="tech"><option value="festival"><option value="sports"></datalist>
              </div>
              <div>
                <label class="block text-xs font-medium text-slate-300 mb-1">Description</label>
                <textarea id="w-desc" rows="3" placeholder="Tell attendees what to expect..." class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm">${escapeHtml(state.description)}</textarea>
              </div>
            </div>`
              : state.step === 2
              ? `
            <div class="space-y-4">
              <div>
                <label class="block text-xs font-medium text-slate-300 mb-1">Venue *</label>
                <input id="w-venue" value="${escapeHtml(state.venue)}" placeholder="e.g. Taipei Dome" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm" />
              </div>
              <div class="grid sm:grid-cols-2 gap-4">
                <div>
                  <label class="block text-xs font-medium text-slate-300 mb-1">Sale Start (${escapeHtml(getLocalTimeZone())}) *</label>
                  <input id="w-start" type="datetime-local" value="${escapeHtml(state.sale_start_at)}" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm" />
                </div>
                <div>
                  <label class="block text-xs font-medium text-slate-300 mb-1">Sale End (${escapeHtml(getLocalTimeZone())}) *</label>
                  <input id="w-end" type="datetime-local" value="${escapeHtml(state.sale_end_at)}" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm" />
                </div>
              </div>
            </div>`
              : state.step === 3
              ? `
            <div class="space-y-4">
              ${isEdit ? `<div class="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-400">🔒 Ticket zones are fixed after event creation and cannot be edited.</div>` : ''}
              <div class="space-y-2" id="zones-editor">
                ${state.zones
                  .map(
                    (z, idx) => `
                  <div class="grid grid-cols-12 gap-2 items-center">
                    <input data-zi="${idx}" data-zf="code" ${isEdit ? 'disabled' : ''} value="${escapeHtml(z.code)}" placeholder="Code (VIP)" class="col-span-3 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-2 text-xs font-mono disabled:opacity-50" />
                    <input data-zi="${idx}" data-zf="name" ${isEdit ? 'disabled' : ''} value="${escapeHtml(z.name)}" placeholder="Zone Name" class="col-span-5 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-2 text-xs disabled:opacity-50" />
                    <input data-zi="${idx}" data-zf="price" ${isEdit ? 'disabled' : ''} type="number" min="0" value="${Number(z.price)}" placeholder="Price" class="col-span-3 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-2 text-xs font-mono disabled:opacity-50" />
                    ${!isEdit && state.zones.length > 1 ? `<button type="button" data-zdel="${idx}" class="col-span-1 text-rose-400 hover:text-rose-300 text-sm">&times;</button>` : '<span class="col-span-1"></span>'}
                  </div>`
                  )
                  .join('')}
              </div>
              ${!isEdit ? `<button type="button" id="btn-add-zone" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-sky-300">＋ Add Pricing Zone</button>` : ''}
            </div>`
              : `
            <div class="space-y-3 text-xs">
              <div class="grid sm:grid-cols-2 gap-3 p-4 rounded-xl bg-slate-950 border border-slate-800">
                <div><span class="text-slate-500">Title:</span> <b class="text-slate-100">${escapeHtml(state.title)}</b></div>
                <div><span class="text-slate-500">Category:</span> ${escapeHtml(state.category)}</div>
                <div><span class="text-slate-500">Venue:</span> ${escapeHtml(state.venue)}</div>
                <div><span class="text-slate-500">Zones:</span> ${state.zones.map((z) => `${escapeHtml(z.code)} (${formatCurrency(z.price)})`).join(', ')}</div>
                <div><span class="text-slate-500">Sale Start:</span> ${escapeHtml(state.sale_start_at.replace('T', ' '))}</div>
                <div><span class="text-slate-500">Sale End:</span> ${escapeHtml(state.sale_end_at.replace('T', ' '))}</div>
              </div>
              ${isEdit ? `<div class="text-[11px] font-mono text-slate-400">Submitting with optimistic lock version = ${state.version}</div>` : ''}
            </div>`
          }

          <div class="pt-4 border-t border-slate-800 flex items-center justify-between">
            <button type="button" id="w-prev" class="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs ${state.step === 1 ? 'invisible' : ''}">&larr; Back</button>
            <div class="flex gap-2">
              <a href="#/manage/events" class="px-4 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-400 hover:text-slate-200">Cancel</a>
              ${
                state.step < 4
                  ? `<button type="button" id="w-next" class="px-5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-semibold text-white">Continue &rarr;</button>`
                  : `<button type="button" id="w-save" class="px-5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white">${isEdit ? 'Save Changes' : 'Create Draft Event'}</button>`
              }
            </div>
          </div>
        </div>
      </div>
    `;

    const showErr = (msg) => {
      const el = content.querySelector('#wiz-err');
      el.textContent = msg;
      el.classList.remove('hidden');
    };

    const syncInputs = () => {
      if (state.step === 1) {
        state.title = content.querySelector('#w-title').value.trim();
        state.category = content.querySelector('#w-cat').value.trim();
        state.description = content.querySelector('#w-desc').value.trim();
      } else if (state.step === 2) {
        state.venue = content.querySelector('#w-venue').value.trim();
        state.sale_start_at = content.querySelector('#w-start').value;
        state.sale_end_at = content.querySelector('#w-end').value;
      } else if (state.step === 3 && !isEdit) {
        content.querySelectorAll('[data-zi]').forEach((inp) => {
          const i = Number(inp.dataset.zi);
          const f = inp.dataset.zf;
          state.zones[i][f] = f === 'price' ? Math.max(0, parseInt(inp.value || '0', 10)) : inp.value.trim();
        });
      }
    };

    content.querySelector('#btn-add-zone')?.addEventListener('click', () => {
      syncInputs();
      state.zones.push({ code: `Z${state.zones.length + 1}`, name: 'General', price: 1500 });
      renderWizard();
    });
    content.querySelectorAll('[data-zdel]').forEach((b) => {
      b.onclick = () => {
        syncInputs();
        state.zones.splice(Number(b.dataset.zdel), 1);
        renderWizard();
      };
    });

    content.querySelector('#w-prev')?.addEventListener('click', () => {
      syncInputs();
      state.step = Math.max(1, state.step - 1);
      renderWizard();
    });

    content.querySelector('#w-next')?.addEventListener('click', () => {
      syncInputs();
      if (state.step === 1 && (!state.title || !state.category)) {
        return showErr('Title and category are required.');
      }
      if (state.step === 2) {
        if (!state.venue) return showErr('Venue is required.');
        if (new Date(state.sale_end_at) <= new Date(state.sale_start_at)) {
          return showErr('Sale end time must be after sale start time.');
        }
      }
      if (state.step === 3 && !isEdit) {
        const codes = state.zones.map((z) => z.code);
        if (codes.some((c) => !c)) return showErr('Every zone must have a code.');
        if (new Set(codes).size !== codes.length) return showErr('Zone codes must be unique.');
      }
      state.step += 1;
      renderWizard();
    });

    content.querySelector('#w-save')?.addEventListener('click', async (e) => {
      await withButtonLoading(e.target, isEdit ? 'Saving...' : 'Creating...', async () => {
        const startIso = new Date(state.sale_start_at).toISOString();
        const endIso = new Date(state.sale_end_at).toISOString();
        if (isEdit) {
          const res = await apiRequest(`/api/v1/events/${original.id}`, {
            method: 'PUT',
            json: {
              version: state.version,
              title: state.title,
              category: state.category,
              description: state.description,
              venue: state.venue,
              sale_start_at: startIso,
              sale_end_at: endIso,
            },
          });
          if (res.status === 409) {
            await openConflictDiffModal(original.id);
            return;
          }
          if (!res.ok) return showErr(res.errorMessage);
          showToast('Event Updated', `Saved as version v${res.data.version}.`, 'ok', res.reqId);
          location.hash = '#/manage/events';
        } else {
          const res = await apiRequest('/api/v1/events', {
            method: 'POST',
            json: {
              title: state.title,
              category: state.category,
              description: state.description,
              venue: state.venue,
              sale_start_at: startIso,
              sale_end_at: endIso,
              zones: state.zones,
            },
          });
          if (!res.ok) return showErr(res.errorMessage);
          showToast('Draft Event Created', 'Now import seats before publishing.', 'ok', res.reqId);
          location.hash = `#/manage/events/${res.data.id}/import`;
        }
      });
    });
  }

  /** Optimistic locking 409 diff modal showing Your Changes vs. Latest Server State. */
  async function openConflictDiffModal(id) {
    const latestRes = await apiRequest(`/api/v1/events/${id}`);
    if (!latestRes.ok) return;
    const latest = latestRes.data;
    const modal = openModal({
      title: '409 Version Conflict Detected',
      subtitle: `Someone else saved version v${latest.version} while you were editing v${state.version}.`,
      maxWidth: 'max-w-xl',
      bodyHtml: `
        <div class="grid sm:grid-cols-2 gap-3 text-xs">
          <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1">
            <div class="font-semibold text-amber-300">Your Unsaved Changes (v${state.version})</div>
            <div>Title: ${escapeHtml(state.title)}</div>
            <div>Venue: ${escapeHtml(state.venue)}</div>
            <div>Category: ${escapeHtml(state.category)}</div>
          </div>
          <div class="p-3 rounded-xl bg-slate-950 border border-sky-800 space-y-1">
            <div class="font-semibold text-sky-300">Latest Server State (v${latest.version})</div>
            <div>Title: ${escapeHtml(latest.title)}</div>
            <div>Venue: ${escapeHtml(latest.venue)}</div>
            <div>Category: ${escapeHtml(latest.category)}</div>
          </div>
        </div>`,
      footerHtml: `
        <button type="button" id="cf-reload" class="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs">Reload Latest</button>
        <button type="button" id="cf-reapply" class="px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-xs font-semibold text-slate-950">Re-apply My Changes onto v${latest.version}</button>
      `,
    });
    modal.querySelector('#cf-reload').onclick = () => {
      state.version = latest.version;
      state.title = latest.title;
      state.venue = latest.venue;
      state.category = latest.category;
      state.description = latest.description;
      closeModal();
      renderWizard();
      showToast('Reloaded Latest Version', `Form synced to v${latest.version}.`, 'info');
    };
    modal.querySelector('#cf-reapply').onclick = () => {
      state.version = latest.version;
      closeModal();
      renderWizard();
      showToast('Version Updated', `Click Save Changes to apply onto v${latest.version}.`, 'warn');
    };
  }

  renderWizard();
  return () => {};
}
