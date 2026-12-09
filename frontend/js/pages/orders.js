/**
 * Customer Order History (#/my-orders) and Operations Order Management (#/ops/orders).
 * Uses real backend OrderResponse contract: top-level Array, UUID string id, and order.items[].
 */

import { apiRequest } from '../api.js';
import { getUser, isAdmin, isViewer } from '../auth.js';
import { iconSvg } from '../icons.js';
import {
  badgeHtml,
  closeDrawer,
  emptyStateHtml,
  errorStateHtml,
  openDrawer,
  openModal,
  closeModal,
  renderAccessDenied,
  renderOpsShell,
  renderStorefrontShell,
  showToast,
  skeletonHtml,
  withButtonLoading,
} from '../ui.js';
import {
  derivePaymentStatus,
  escapeHtml,
  formatCurrency,
  formatDateTime,
  normalizeOrder,
  shortId,
  unwrapList,
} from '../utils.js';

function orderStatusTone(status) {
  if (status === 'PAID') return 'green';
  if (status === 'PENDING_PAYMENT') return 'amber';
  if (status === 'CANCELLED') return 'red';
  return 'gray';
}

/** Shared Orders implementation rendered in either Storefront or Operations Console mode. */
async function mountOrdersView({ surface = 'storefront' }) {
  const user = getUser();
  if (isViewer(user)) {
    renderAccessDenied('Viewer accounts are read-only and do not place or manage ticket orders.');
    return () => {};
  }

  let destroyed = false;
  const admin = isAdmin(user);
  const isOps = surface === 'ops';

  const content = isOps
    ? renderOpsShell({
        activeRoute: '#/ops/orders',
        title: 'Orders',
        description: admin
          ? 'Search, inspect, and manage ticket orders across all customers and events (latest 200).'
          : 'Inspect and manage your ticket orders (latest 200).',
        breadcrumbs: [{ label: 'Operations', href: '#/ops/overview' }, { label: 'Orders' }],
        actionsHtml: `<button type="button" id="btn-refresh-orders" class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-300">${iconSvg('refresh', 'w-3.5 h-3.5')} <span>Refresh</span></button>`,
      })
    : renderStorefrontShell({ activeRoute: '#/my-orders' });

  content.innerHTML = `
    <div class="space-y-5">
      ${!isOps ? `
        <div class="flex flex-wrap items-end justify-between gap-3 pb-4 border-b border-hairline">
          <div>
            <h1 class="text-2xl font-semibold tracking-tight text-zinc-100">My Tickets &amp; Orders</h1>
            <p class="text-xs text-zinc-400 mt-1">View confirmed tickets, complete pending reservations, or cancel active seat holds.</p>
          </div>
          <button type="button" id="btn-refresh-orders" class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-300">
            ${iconSvg('refresh', 'w-3.5 h-3.5')} <span>Refresh</span>
          </button>
        </div>` : ''}

      <!-- Search & Filter Toolbar -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
          <div class="relative w-56">
            <span class="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500">${iconSvg('search', 'w-3.5 h-3.5')}</span>
            <input id="ord-search" type="search" placeholder="Search order ID, seat, buyer..."
              class="w-full bg-surface border border-hairline focus:border-indigo-500 focus:outline-none rounded-md pl-8 pr-3 py-1.5 text-xs text-zinc-100" />
          </div>
          <select id="filter-event" class="bg-surface border border-hairline rounded-md px-2.5 py-1.5 text-xs text-zinc-200">
            <option value="">All Events</option>
          </select>
          ${isOps && admin ? `
            <select id="filter-buyer" class="bg-surface border border-hairline rounded-md px-2.5 py-1.5 text-xs text-zinc-200">
              <option value="">All Customers</option>
            </select>` : ''}
          <div id="status-chips" class="flex flex-wrap gap-1 text-xs">
            ${[
              { val: 'ALL', label: 'All' },
              { val: 'PENDING_PAYMENT', label: 'Pending' },
              { val: 'PAID', label: 'Paid' },
              { val: 'CANCELLED', label: 'Cancelled' },
              { val: 'EXPIRED', label: 'Expired' },
            ]
              .map(
                (st) => `<button type="button" data-status="${st.val}" class="px-2.5 py-1 rounded-md border text-xs transition ${
                  st.val === 'ALL'
                    ? 'bg-subtle border-stroke text-zinc-100 font-medium'
                    : 'bg-transparent border-transparent text-zinc-400 hover:text-zinc-200'
                }">${st.label}</button>`
              )
              .join('')}
          </div>
        </div>
        <span id="orders-count-note" class="text-[11px] text-zinc-500 tabular-nums">Latest 200 orders</span>
      </div>

      <!-- Orders Table -->
      <div id="orders-table-wrap" class="bg-surface border border-hairline rounded-lg overflow-hidden"></div>
    </div>
  `;

  let allOrders = [];
  const eventMap = new Map();
  const userEmailMap = new Map();
  let searchQ = '';
  let selectedEventId = '';
  let selectedBuyerId = '';
  let selectedStatus = 'ALL';

  async function loadData() {
    const wrap = content.querySelector('#orders-table-wrap');
    wrap.innerHTML = `<div class="p-4">${skeletonHtml(5, 'h-10')}</div>`;

    const reqs = [
      apiRequest('/api/v1/orders?limit=200'),
      apiRequest('/api/v1/events?limit=100'),
      isOps && admin ? apiRequest('/api/v1/admin/users', { suppressAuthModal: true }) : Promise.resolve({ ok: false }),
    ];
    const [ordRes, evRes, usersRes] = await Promise.all(reqs);
    if (destroyed) return;

    if (evRes.ok) {
      eventMap.clear();
      for (const ev of evRes.data?.items || []) eventMap.set(ev.id, ev);
      const sel = content.querySelector('#filter-event');
      if (sel) {
        sel.innerHTML =
          `<option value="">All Events</option>` +
          Array.from(eventMap.values())
            .map((ev) => `<option value="${ev.id}" ${String(ev.id) === selectedEventId ? 'selected' : ''}>#${ev.id} ${escapeHtml(ev.title)}</option>`)
            .join('');
      }
    }

    if (usersRes.ok) {
      userEmailMap.clear();
      for (const u of unwrapList(usersRes.data)) userEmailMap.set(u.id, u.email);
      const bSel = content.querySelector('#filter-buyer');
      if (bSel) {
        bSel.innerHTML =
          `<option value="">All Customers</option>` +
          Array.from(userEmailMap.entries())
            .map(([uid, email]) => `<option value="${uid}" ${String(uid) === selectedBuyerId ? 'selected' : ''}>${escapeHtml(email)} (#${uid})</option>`)
            .join('');
      }
    }

    if (!ordRes.ok) {
      wrap.innerHTML = `<div class="p-4">${errorStateHtml({ message: ordRes.errorMessage, retryId: 'btn-retry-orders' })}</div>`;
      wrap.querySelector('#btn-retry-orders')?.addEventListener('click', loadData);
      return;
    }

    let raw = unwrapList(ordRes.data).map(normalizeOrder);
    // In Storefront "My Tickets", scope even an Admin to their own personal purchases
    if (!isOps && admin) {
      raw = raw.filter((o) => o.user_id === user.id);
    }
    allOrders = raw;
    renderTable();
  }

  function renderTable() {
    const filtered = allOrders.filter((o) => {
      if (selectedEventId && String(o.event_id) !== selectedEventId) return false;
      if (selectedBuyerId && String(o.user_id) !== selectedBuyerId) return false;
      if (selectedStatus !== 'ALL' && o.status !== selectedStatus) return false;
      if (searchQ) {
        const evTitle = eventMap.get(o.event_id)?.title || '';
        const buyerEmail = userEmailMap.get(o.user_id) || `user #${o.user_id}`;
        const seatsStr = o.items.map((s) => `${s.zone_code} ${s.row_label}-${s.seat_number}`).join(' ');
        const hay = `${o.id} ${evTitle} ${buyerEmail} ${seatsStr}`.toLowerCase();
        if (!hay.includes(searchQ)) return false;
      }
      return true;
    });

    const note = content.querySelector('#orders-count-note');
    if (note) note.textContent = `${filtered.length} of ${allOrders.length} orders`;

    const wrap = content.querySelector('#orders-table-wrap');
    if (!filtered.length) {
      wrap.innerHTML = `<div class="p-6">${emptyStateHtml({
        icon: 'orders',
        title: 'No orders found',
        description: allOrders.length ? 'No orders match your active filters.' : 'Browse live events to reserve and purchase tickets.',
        actionHtml: `<a href="#/events" class="px-3.5 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">Browse Events</a>`,
      })}</div>`;
      return;
    }

    const showBuyerCol = isOps && admin;

    wrap.innerHTML = `
      <div class="overflow-x-auto">
        <table class="ops-table w-full text-left text-xs tabular-nums">
          <thead class="bg-canvas/60 border-b border-hairline text-[11px] font-medium text-zinc-400">
            <tr>
              <th class="px-4 py-2.5">Order ID</th>
              ${showBuyerCol ? '<th class="px-4 py-2.5">Customer</th>' : ''}
              <th class="px-4 py-2.5">Event</th>
              <th class="px-4 py-2.5">Seats</th>
              <th class="px-4 py-2.5">Total</th>
              <th class="px-4 py-2.5">Payment</th>
              <th class="px-4 py-2.5">Status</th>
              <th class="px-4 py-2.5">Created</th>
              <th class="px-4 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-hairline">
            ${filtered
              .map((o) => {
                const ev = eventMap.get(o.event_id);
                const pay = derivePaymentStatus(o);
                const seatsSummary = o.items.map((s) => `${s.zone_code} ${s.row_label}-${s.seat_number}`).join(', ');
                const isPending = o.status === 'PENDING_PAYMENT';
                const buyerLabel = userEmailMap.get(o.user_id) || `User #${o.user_id}`;

                return `
                  <tr class="hover:bg-subtle/40 transition">
                    <td class="px-4 py-3 font-mono text-zinc-200" title="${escapeHtml(o.id)}">${escapeHtml(shortId(o.id))}</td>
                    ${showBuyerCol ? `<td class="px-4 py-3 text-zinc-300 max-w-[160px] truncate" title="${escapeHtml(buyerLabel)}">${escapeHtml(buyerLabel)}</td>` : ''}
                    <td class="px-4 py-3">
                      <a href="#/events/${o.event_id}" class="text-zinc-100 hover:text-indigo-300 font-medium">
                        ${escapeHtml(ev ? ev.title : `Event #${o.event_id}`)}
                      </a>
                    </td>
                    <td class="px-4 py-3 font-mono text-zinc-300 max-w-[190px] truncate" title="${escapeHtml(seatsSummary)}">
                      ${escapeHtml(seatsSummary || '—')}
                    </td>
                    <td class="px-4 py-3 font-mono font-medium text-zinc-100">${formatCurrency(o.total_amount)}</td>
                    <td class="px-4 py-3">${badgeHtml(pay.label, pay.tone)}</td>
                    <td class="px-4 py-3">${badgeHtml(o.status, orderStatusTone(o.status))}</td>
                    <td class="px-4 py-3 font-mono text-[11px] text-zinc-400 whitespace-nowrap">${escapeHtml(formatDateTime(o.created_at))}</td>
                    <td class="px-4 py-3 text-right whitespace-nowrap space-x-1">
                      ${isPending
                        ? `<button type="button" data-pay-id="${escapeHtml(o.id)}" class="px-2.5 py-1 rounded bg-indigo-500 hover:bg-indigo-400 text-white text-[11px] font-medium">Pay</button>
                           <button type="button" data-cancel-id="${escapeHtml(o.id)}" class="px-2 py-1 rounded hover:bg-rose-950/60 text-rose-400 text-[11px]">Cancel</button>`
                        : ''}
                      <button type="button" data-view-id="${escapeHtml(o.id)}" class="px-2 py-1 rounded hover:bg-subtle text-zinc-300 text-[11px]">Receipt</button>
                    </td>
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`;

    wrap.querySelectorAll('button[data-view-id]').forEach((btn) => {
      btn.onclick = () => {
        const order = allOrders.find((o) => o.id === btn.dataset.viewId);
        if (order) openOrderReceiptDrawer(order);
      };
    });

    wrap.querySelectorAll('button[data-pay-id]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.payId;
        await withButtonLoading(btn, 'Paying...', async () => {
          const res = await apiRequest(`/api/v1/orders/${encodeURIComponent(id)}/pay`, {
            method: 'POST',
            json: { simulate_result: 'success', delay_ms: 120 },
          });
          if (!res.ok) {
            showToast('Payment failed', res.errorMessage, 'err', res.reqId);
            return;
          }
          showToast('Payment submitted', 'Awaiting gateway webhook confirmation...', 'info', res.reqId);
          setTimeout(() => {
            if (!destroyed) loadData();
          }, 600);
        });
      };
    });

    wrap.querySelectorAll('button[data-cancel-id]').forEach((btn) => {
      btn.onclick = () => {
        const order = allOrders.find((o) => o.id === btn.dataset.cancelId);
        if (order) confirmCancelModal(order);
      };
    });
  }

  function confirmCancelModal(order) {
    const modal = openModal({
      title: 'Cancel Seat Reservation',
      subtitle: `Order ${shortId(order.id)}`,
      bodyHtml: `<p class="leading-relaxed">Release ${order.items.length} reserved seat(s) (${formatCurrency(order.total_amount)}) back to public inventory?</p>`,
      footerHtml: `
        <button type="button" id="ord-keep" class="px-3 py-1.5 rounded-md bg-subtle text-xs text-zinc-300">Keep Hold</button>
        <button type="button" id="ord-confirm-cancel" class="px-3.5 py-1.5 rounded-md bg-rose-600 hover:bg-rose-500 text-xs font-medium text-white">Cancel Order</button>`,
    });
    modal.querySelector('#ord-keep').onclick = closeModal;
    modal.querySelector('#ord-confirm-cancel').onclick = async (e) => {
      await withButtonLoading(e.currentTarget, 'Cancelling...', async () => {
        const res = await apiRequest(`/api/v1/orders/${encodeURIComponent(order.id)}/cancel`, { method: 'POST' });
        closeModal();
        if (!res.ok) {
          showToast('Cancel failed', res.errorMessage, 'err', res.reqId);
          return;
        }
        showToast('Order cancelled', 'Reserved seats have been released.', 'ok', res.reqId);
        await loadData();
      });
    };
  }

  function openOrderReceiptDrawer(order) {
    const ev = eventMap.get(order.event_id);
    const pay = derivePaymentStatus(order);
    const buyerLabel = userEmailMap.get(order.user_id) || `User #${order.user_id}`;

    const drawer = openDrawer({
      title: `Order ${shortId(order.id)}`,
      subtitle: ev ? ev.title : `Event #${order.event_id}`,
      bodyHtml: `
        <div class="space-y-5 tabular-nums">
          <!-- Status Summary -->
          <div class="p-3.5 rounded-md bg-canvas border border-hairline space-y-2">
            <div class="flex items-center justify-between">
              <span class="text-zinc-400">Order Status</span>
              ${badgeHtml(order.status, orderStatusTone(order.status))}
            </div>
            <div class="flex items-center justify-between">
              <span class="text-zinc-400">Payment State</span>
              ${badgeHtml(pay.label, pay.tone)}
            </div>
            <div class="flex items-center justify-between">
              <span class="text-zinc-400">Order UUID</span>
              <span class="font-mono text-[11px] text-zinc-200 select-all">${escapeHtml(order.id)}</span>
            </div>
            ${admin ? `<div class="flex items-center justify-between"><span class="text-zinc-400">Customer</span><span class="text-zinc-200">${escapeHtml(buyerLabel)}</span></div>` : ''}
            <div class="flex items-center justify-between">
              <span class="text-zinc-400">Created</span>
              <span class="font-mono text-zinc-300">${escapeHtml(formatDateTime(order.created_at))}</span>
            </div>
            ${order.paid_at ? `<div class="flex items-center justify-between"><span class="text-zinc-400">Paid At</span><span class="font-mono text-emerald-300">${escapeHtml(formatDateTime(order.paid_at))}</span></div>` : ''}
            ${order.status === 'PENDING_PAYMENT' ? `<div class="flex items-center justify-between"><span class="text-zinc-400">Hold Expires</span><span class="font-mono text-amber-300">${escapeHtml(formatDateTime(order.expires_at))}</span></div>` : ''}
            ${order.payment_id ? `<div class="flex items-center justify-between"><span class="text-zinc-400">Gateway Ref</span><span class="font-mono text-zinc-300">${escapeHtml(order.payment_id)}</span></div>` : ''}
          </div>

          <!-- Itemized Tickets & 5% Service Fee -->
          <div class="space-y-2">
            <div class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Line Items (${order.items.length})</div>
            <div class="divide-y divide-hairline border-y border-hairline">
              ${order.items
                .map(
                  (s) => `
                  <div class="py-2 flex items-center justify-between">
                    <div>
                      <div class="font-mono text-zinc-100">Zone ${escapeHtml(s.zone_code)} &middot; Row ${escapeHtml(s.row_label)} &middot; Seat ${escapeHtml(s.seat_number)}</div>
                      <div class="text-[11px] text-zinc-500">Seat #${s.seat_id} &middot; ${escapeHtml(s.status)}</div>
                    </div>
                    <div class="font-mono text-zinc-200">${formatCurrency(s.price)}</div>
                  </div>`
                )
                .join('')}
            </div>
            <div class="flex justify-between text-zinc-400 pt-1"><span>Tickets Subtotal</span><span class="font-mono">${formatCurrency(order.subtotal)}</span></div>
            <div class="flex justify-between text-zinc-400"><span>Service Fee (5%)</span><span class="font-mono">${formatCurrency(order.service_fee)}</span></div>
            <div class="flex justify-between text-sm font-semibold text-zinc-100 pt-2 border-t border-hairline"><span>Total Amount</span><span class="font-mono">${formatCurrency(order.total_amount)}</span></div>
          </div>
        </div>`,
      footerHtml: `
        <a href="#/events/${order.event_id}" class="px-3 py-1.5 rounded-md bg-subtle border border-stroke text-xs text-zinc-200">View Event</a>
        <button type="button" id="btn-drawer-done" class="px-3.5 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">Close</button>`,
    });
    drawer?.querySelector('#btn-drawer-done')?.addEventListener('click', closeDrawer);
  }

  // Wire controls
  content.querySelector('#ord-search').oninput = (e) => {
    searchQ = e.target.value.trim().toLowerCase();
    renderTable();
  };
  content.querySelector('#filter-event').onchange = (e) => {
    selectedEventId = e.target.value;
    renderTable();
  };
  content.querySelector('#filter-buyer')?.addEventListener('change', (e) => {
    selectedBuyerId = e.target.value;
    renderTable();
  });
  content.querySelectorAll('#status-chips button[data-status]').forEach((btn) => {
    btn.onclick = () => {
      selectedStatus = btn.dataset.status;
      content.querySelectorAll('#status-chips button[data-status]').forEach((b) => {
        const active = b.dataset.status === selectedStatus;
        b.className = `px-2.5 py-1 rounded-md border text-xs transition ${
          active ? 'bg-subtle border-stroke text-zinc-100 font-medium' : 'bg-transparent border-transparent text-zinc-400 hover:text-zinc-200'
        }`;
      });
      renderTable();
    };
  });
  content.querySelector('#btn-refresh-orders').onclick = loadData;

  await loadData();

  return () => {
    destroyed = true;
  };
}

export async function renderCustomerOrdersPage() {
  return mountOrdersView({ surface: 'storefront' });
}

export async function renderOrdersPage() {
  return mountOrdersView({ surface: 'ops' });
}
