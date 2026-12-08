/** Order Management page (#/orders): My Orders for Users, All Orders for Admins. */

import { apiRequest } from '../api.js';
import { getUser, isAdmin, isViewer } from '../auth.js';
import {
  renderAppShell,
  renderAccessDenied,
  badgeHtml,
  showToast,
  openModal,
  closeModal,
  withButtonLoading,
} from '../ui.js';
import { escapeHtml, formatCurrency, formatDateTime, derivePaymentStatus } from '../utils.js';

/** Map backend order status to badge tone. */
function orderStatusTone(status) {
  if (status === 'PAID') return 'green';
  if (status === 'PENDING_PAYMENT') return 'amber';
  if (status === 'CANCELLED') return 'red';
  return 'gray';
}

/** Render the Order Management page. */
export async function renderOrdersPage() {
  const user = getUser();
  if (isViewer(user)) {
    renderAccessDenied('Viewer accounts have read-only access and do not place or manage orders.');
    return;
  }

  const admin = isAdmin(user);
  const content = renderAppShell({
    activeRoute: '#/orders',
    title: admin ? 'All Orders' : 'My Orders',
    description: admin
      ? 'Inspect orders across all events and users (latest 200).'
      : 'Track your ticket bookings, complete pending payments, or release seat holds.',
    actionsHtml: `<button type="button" id="btn-refresh-orders" class="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Refresh</button>`,
  });

  content.innerHTML = `
    <div class="space-y-4">
      <!-- Filters -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <select id="filter-event" class="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-200">
            <option value="">All Events</option>
          </select>
          <div id="status-chips" class="flex flex-wrap gap-1.5">
            ${['ALL', 'PENDING_PAYMENT', 'PAID', 'CANCELLED', 'EXPIRED']
              .map(
                (st) => `
              <button type="button" data-status="${st}"
                class="px-2.5 py-1 rounded-full text-[11px] font-medium border transition ${
                  st === 'ALL'
                    ? 'bg-sky-600/20 border-sky-500 text-sky-300'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }">${st === 'ALL' ? 'All' : st.replace('_', ' ')}</button>`
              )
              .join('')}
          </div>
        </div>
        <span id="orders-count-note" class="text-[11px] text-slate-500">Showing latest 200 orders</span>
      </div>

      <!-- Table Container -->
      <div id="orders-table-wrap" class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
        <div class="p-8 text-center text-xs text-slate-400">Loading orders...</div>
      </div>
    </div>
  `;

  let allOrders = [];
  const eventMap = new Map();
  let selectedEventId = '';
  let selectedStatus = 'ALL';

  async function loadData() {
    const [ordRes, evRes] = await Promise.all([
      apiRequest('/api/v1/orders?limit=200'),
      apiRequest('/api/v1/events?limit=100'),
    ]);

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

    if (!ordRes.ok) {
      content.querySelector('#orders-table-wrap').innerHTML = `
        <div class="p-6 text-center text-xs text-rose-300">${escapeHtml(ordRes.errorMessage)}</div>`;
      return;
    }

    allOrders = ordRes.data?.items || [];
    renderTable();
  }

  function renderTable() {
    const filtered = allOrders.filter((o) => {
      if (selectedEventId && String(o.event_id) !== selectedEventId) return false;
      if (selectedStatus !== 'ALL' && o.status !== selectedStatus) return false;
      return true;
    });

    const note = content.querySelector('#orders-count-note');
    if (note) {
      note.textContent = `Showing ${filtered.length} of ${allOrders.length} orders (max 200 fetched)`;
    }

    const wrap = content.querySelector('#orders-table-wrap');
    if (!filtered.length) {
      wrap.innerHTML = `
        <div class="p-10 text-center space-y-3">
          <div class="text-sm text-slate-300">No orders found</div>
          <p class="text-xs text-slate-500">Adjust your filters or browse published events to book tickets.</p>
          <a href="#/events" class="inline-flex px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white">Browse Events</a>
        </div>`;
      return;
    }

    wrap.innerHTML = `
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-950/70 border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400">
            <tr>
              <th class="px-4 py-3">Order</th>
              ${admin ? '<th class="px-4 py-3">Buyer</th>' : ''}
              <th class="px-4 py-3">Event</th>
              <th class="px-4 py-3">Seats</th>
              <th class="px-4 py-3">Total</th>
              <th class="px-4 py-3">Payment</th>
              <th class="px-4 py-3">Status</th>
              <th class="px-4 py-3">Created</th>
              <th class="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800/80">
            ${filtered
              .map((o) => {
                const ev = eventMap.get(o.event_id);
                const pay = derivePaymentStatus(o);
                const seatsSummary = (o.seats || [])
                  .map((s) => `${s.zone_code}-${s.row_label}${s.seat_number}`)
                  .join(', ');
                const isPending = o.status === 'PENDING_PAYMENT';
                return `
                  <tr class="hover:bg-slate-800/30">
                    <td class="px-4 py-3 font-mono font-semibold text-slate-100">#${o.id}</td>
                    ${admin ? `<td class="px-4 py-3 font-mono text-slate-400">User #${o.user_id}</td>` : ''}
                    <td class="px-4 py-3">
                      <a href="#/events/${o.event_id}" class="text-sky-300 hover:underline font-medium">
                        ${escapeHtml(ev ? ev.title : `Event #${o.event_id}`)}
                      </a>
                    </td>
                    <td class="px-4 py-3 font-mono text-slate-300 max-w-[180px] truncate" title="${escapeHtml(seatsSummary)}">
                      ${escapeHtml(seatsSummary || '—')}
                    </td>
                    <td class="px-4 py-3 font-mono text-slate-100">${formatCurrency(o.total_amount)}</td>
                    <td class="px-4 py-3">${badgeHtml(pay.label, pay.tone)}</td>
                    <td class="px-4 py-3">${badgeHtml(o.status, orderStatusTone(o.status))}</td>
                    <td class="px-4 py-3 text-slate-400 whitespace-nowrap">${escapeHtml(formatDateTime(o.created_at))}</td>
                    <td class="px-4 py-3 text-right whitespace-nowrap space-x-1.5">
                      ${isPending
                        ? `<button type="button" data-pay-id="${o.id}" class="px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-medium">Pay</button>
                           <button type="button" data-cancel-id="${o.id}" class="px-2.5 py-1 rounded bg-slate-800 hover:bg-rose-950 text-rose-300 text-[11px]">Cancel</button>`
                        : ''}
                      <button type="button" data-view-id="${o.id}" class="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px]">Details</button>
                    </td>
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`;

    wrap.querySelectorAll('button[data-view-id]').forEach((btn) => {
      btn.onclick = () => {
        const order = allOrders.find((o) => o.id === Number(btn.dataset.viewId));
        if (order) openOrderDetailModal(order);
      };
    });

    wrap.querySelectorAll('button[data-pay-id]').forEach((btn) => {
      btn.onclick = async () => {
        const id = Number(btn.dataset.payId);
        await withButtonLoading(btn, 'Paying...', async () => {
          const res = await apiRequest(`/api/v1/orders/${id}/pay`, {
            method: 'POST',
            json: { simulate_result: 'success', delay_ms: 150 },
          });
          if (!res.ok) {
            showToast('Payment failed', res.errorMessage, 'err', res.reqId);
            return;
          }
          showToast('Payment submitted', `Order #${id} is processing via webhook...`, 'info', res.reqId);
          setTimeout(loadData, 600);
        });
      };
    });

    wrap.querySelectorAll('button[data-cancel-id]').forEach((btn) => {
      btn.onclick = async () => {
        const id = Number(btn.dataset.cancelId);
        await withButtonLoading(btn, 'Cancelling...', async () => {
          const res = await apiRequest(`/api/v1/orders/${id}/cancel`, { method: 'POST' });
          if (!res.ok) {
            showToast('Cancel failed', res.errorMessage, 'err', res.reqId);
            return;
          }
          showToast('Order cancelled', `Order #${id} seats released.`, 'ok', res.reqId);
          await loadData();
        });
      };
    });
  }

  function openOrderDetailModal(order) {
    const ev = eventMap.get(order.event_id);
    const pay = derivePaymentStatus(order);
    const terminalLabel =
      order.status === 'PAID'
        ? `Paid (${formatDateTime(order.paid_at || order.updated_at)})`
        : order.status === 'EXPIRED'
        ? `Hold Expired (${formatDateTime(order.expires_at)})`
        : order.status === 'CANCELLED'
        ? order.payment_id
          ? 'Payment Declined & Cancelled'
          : 'Cancelled by User'
        : `Awaiting Payment (expires ${formatDateTime(order.expires_at)})`;

    openModal({
      title: `Order #${order.id}`,
      subtitle: `${ev ? ev.title : `Event #${order.event_id}`} · ${order.status}`,
      maxWidth: 'max-w-xl',
      bodyHtml: `
        <div class="space-y-4 text-xs">
          <!-- Visual Status Timeline -->
          <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
            <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Order Timeline</div>
            <div class="flex items-center justify-between gap-2 text-[11px]">
              <div class="flex items-center gap-1.5 text-emerald-300"><span>●</span> Created</div>
              <div class="flex-1 h-px bg-slate-700"></div>
              <div class="flex items-center gap-1.5 text-amber-300"><span>●</span> Seats Locked</div>
              <div class="flex-1 h-px bg-slate-700"></div>
              <div class="flex items-center gap-1.5 ${order.status === 'PAID' ? 'text-emerald-300' : order.status === 'PENDING_PAYMENT' ? 'text-slate-400' : 'text-rose-300'}">
                <span>●</span> ${escapeHtml(pay.label)}
              </div>
            </div>
            <div class="text-[11px] text-slate-400">${escapeHtml(terminalLabel)}</div>
          </div>

          <!-- Seat Pricing Breakdown -->
          <div class="space-y-1.5">
            <div class="font-semibold text-slate-200">Tickets (${(order.seats || []).length})</div>
            ${(order.seats || [])
              .map(
                (s) => `
              <div class="flex justify-between py-1.5 border-b border-slate-800/70">
                <span class="font-mono text-slate-300">Zone ${escapeHtml(s.zone_code)} · Row ${escapeHtml(s.row_label)} Seat ${escapeHtml(s.seat_number)}</span>
                <span class="font-mono text-slate-200">${formatCurrency(s.price)}</span>
              </div>`
              )
              .join('')}
            <div class="flex justify-between text-slate-400 pt-1"><span>Subtotal</span><span class="font-mono">${formatCurrency(order.subtotal)}</span></div>
            <div class="flex justify-between text-slate-400"><span>Service Fee (5%)</span><span class="font-mono">${formatCurrency(order.service_fee)}</span></div>
            <div class="flex justify-between text-sm font-bold text-slate-100 pt-1.5 border-t border-slate-800"><span>Total</span><span class="font-mono">${formatCurrency(order.total_amount)}</span></div>
          </div>

          <div class="grid grid-cols-2 gap-2 text-[11px] text-slate-400 pt-1">
            <div>Created: <span class="text-slate-200">${escapeHtml(formatDateTime(order.created_at))}</span></div>
            <div>Payment Ref: <span class="font-mono text-slate-200">${escapeHtml(order.payment_id || '—')}</span></div>
          </div>
        </div>`,
      footerHtml: `
        <a href="#/events/${order.event_id}" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200">Open Event Map</a>
        <button type="button" id="btn-close-order-modal" class="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs text-white">Close</button>`,
    });
    document.getElementById('btn-close-order-modal')?.addEventListener('click', closeModal);
  }

  // Wire filter controls
  content.querySelector('#filter-event').onchange = (e) => {
    selectedEventId = e.target.value;
    renderTable();
  };
  content.querySelectorAll('#status-chips button[data-status]').forEach((btn) => {
    btn.onclick = () => {
      selectedStatus = btn.dataset.status;
      content.querySelectorAll('#status-chips button[data-status]').forEach((b) => {
        const active = b.dataset.status === selectedStatus;
        b.className = `px-2.5 py-1 rounded-full text-[11px] font-medium border transition ${
          active ? 'bg-sky-600/20 border-sky-500 text-sky-300' : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
        }`;
      });
      renderTable();
    };
  });
  document.getElementById('btn-refresh-orders')?.addEventListener('click', loadData);

  await loadData();
}
