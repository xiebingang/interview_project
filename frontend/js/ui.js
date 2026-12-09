/** Design System & Dual-Surface Application Shells (Customer Storefront + Operations Console). */

import { isAdmin, isViewer, canCreateEvents, getUser, logout } from './auth.js';
import { iconSvg } from './icons.js';
import { escapeHtml } from './utils.js';

/** Render a restrained commercial SaaS status badge (6px radius, optional status dot). */
export function badgeHtml(label, tone = 'gray', withDot = false) {
  const styles = {
    green: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/25',
    amber: 'bg-amber-500/10 text-amber-400 border-amber-500/25',
    red: 'bg-rose-500/10 text-rose-400 border-rose-500/25',
    blue: 'bg-indigo-500/10 text-indigo-300 border-indigo-500/25',
    gray: 'bg-zinc-800/80 text-zinc-300 border-zinc-700/70',
  };
  const dots = {
    green: 'bg-emerald-400',
    amber: 'bg-amber-400',
    red: 'bg-rose-400',
    blue: 'bg-indigo-400',
    gray: 'bg-zinc-400',
  };
  const dotHtml = withDot ? `<span class="w-1.5 h-1.5 rounded-full ${dots[tone] || dots.gray}"></span>` : '';
  return `<span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium border tracking-tight ${styles[tone] || styles.gray}">${dotHtml}${escapeHtml(label)}</span>`;
}

/** Render clean skeleton shimmer rows for loading states. */
export function skeletonHtml(rows = 4, heightCls = 'h-11') {
  return `<div class="space-y-2 py-1">${Array.from({ length: rows })
    .map(() => `<div class="${heightCls} rounded-md bg-subtle/80 border border-hairline animate-pulse"></div>`)
    .join('')}</div>`;
}

/** Render a consistent minimal empty state. */
export function emptyStateHtml({ icon = 'events', title, description = '', actionHtml = '' }) {
  return `
    <div class="py-14 px-6 text-center border border-dashed border-hairline rounded-lg bg-surface/40">
      <div class="w-9 h-9 mx-auto rounded-md bg-subtle border border-hairline flex items-center justify-center text-zinc-400 mb-3">
        ${iconSvg(icon, 'w-4 h-4')}
      </div>
      <div class="text-sm font-medium text-zinc-200">${escapeHtml(title)}</div>
      ${description ? `<p class="text-xs text-zinc-500 mt-1 max-w-md mx-auto leading-relaxed">${escapeHtml(description)}</p>` : ''}
      ${actionHtml ? `<div class="mt-4 flex justify-center gap-2">${actionHtml}</div>` : ''}
    </div>`;
}

/** Render a consistent actionable error state. */
export function errorStateHtml({ title = 'Unable to load data', message, retryId = '' }) {
  return `
    <div class="p-5 rounded-lg border border-rose-900/70 bg-rose-950/20 flex flex-wrap items-center justify-between gap-3">
      <div class="space-y-0.5">
        <div class="text-xs font-semibold text-rose-300">${escapeHtml(title)}</div>
        <div class="text-xs text-rose-200/80">${escapeHtml(message)}</div>
      </div>
      ${retryId ? `<button type="button" id="${escapeHtml(retryId)}" class="px-3 py-1.5 rounded-md bg-subtle hover:bg-zinc-800 border border-stroke text-xs text-zinc-200">Retry</button>` : ''}
    </div>`;
}

/** Show a compact Linear/Vercel-style floating toast with copyable X-Request-Id. */
export function showToast(title, detail = '', tone = 'ok', reqId = '') {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const user = getUser();
  const accents = {
    ok: 'border-l-emerald-500',
    warn: 'border-l-amber-500',
    err: 'border-l-rose-500',
    info: 'border-l-indigo-500',
  };
  const card = document.createElement('div');
  card.className = `pointer-events-auto bg-surface border border-stroke border-l-2 ${accents[tone] || accents.ok} rounded-md p-3.5 shadow-2xl text-xs space-y-1 text-zinc-200`;
  card.innerHTML = `
    <div class="flex items-start justify-between gap-2">
      <div class="font-medium text-zinc-100">${escapeHtml(title)}</div>
      <button type="button" class="text-zinc-500 hover:text-zinc-200 leading-none" aria-label="Dismiss">&times;</button>
    </div>
    ${detail ? `<div class="text-zinc-400 leading-relaxed">${escapeHtml(detail)}</div>` : ''}
    ${reqId ? `
      <div class="pt-1 font-mono text-[10px] text-zinc-500 flex items-center gap-2.5 tabular-nums">
        <span>req ${escapeHtml(reqId.slice(0, 10))}</span>
        <button type="button" data-copy="${escapeHtml(reqId)}" class="text-zinc-300 hover:text-white underline">Copy ID</button>
        ${user?.role === 'admin' ? `<a href="#/ops/logs?request_id=${encodeURIComponent(reqId)}" class="text-indigo-400 hover:text-indigo-300 underline">Trace</a>` : ''}
      </div>` : ''}
  `;
  card.querySelector('button[aria-label="Dismiss"]').onclick = () => card.remove();
  const copyBtn = card.querySelector('button[data-copy]');
  if (copyBtn) {
    copyBtn.onclick = () => {
      navigator.clipboard?.writeText(reqId);
      copyBtn.textContent = 'Copied';
    };
  }
  stack.appendChild(card);
  setTimeout(() => card.remove(), 5000);
}

/** Open a right-hand slide-over drawer (preferred over center modals for forms & receipts). */
export function openDrawer({ title, subtitle = '', bodyHtml, footerHtml = '', widthClass = 'max-w-lg' }) {
  const root = document.getElementById('drawer-root');
  if (!root) return null;
  root.innerHTML = `
    <div id="drawer-backdrop" class="fixed inset-0 bg-black/65 backdrop-blur-[1px]"></div>
    <div class="fixed inset-y-0 right-0 w-full ${widthClass} bg-surface border-l border-hairline shadow-2xl flex flex-col z-10">
      <div class="px-5 py-4 border-b border-hairline flex items-start justify-between gap-3">
        <div>
          <h3 class="text-sm font-semibold text-zinc-100">${escapeHtml(title)}</h3>
          ${subtitle ? `<p class="text-xs text-zinc-400 mt-0.5">${escapeHtml(subtitle)}</p>` : ''}
        </div>
        <button type="button" id="drawer-close-btn" class="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-subtle" aria-label="Close">
          ${iconSvg('close', 'w-4 h-4')}
        </button>
      </div>
      <div id="drawer-body" class="flex-1 overflow-y-auto p-5 text-xs">${bodyHtml}</div>
      ${footerHtml ? `<div id="drawer-footer" class="px-5 py-3.5 border-t border-hairline bg-canvas/70 flex items-center justify-end gap-2">${footerHtml}</div>` : ''}
    </div>
  `;
  root.classList.remove('hidden');
  root.querySelector('#drawer-close-btn').onclick = closeDrawer;
  root.querySelector('#drawer-backdrop').onclick = closeDrawer;
  return root;
}

export function closeDrawer() {
  const root = document.getElementById('drawer-root');
  if (!root) return;
  root.classList.add('hidden');
  root.innerHTML = '';
}

/** Open a focused center modal (strictly for destructive confirmations, conflicts, and auth expiry). */
export function openModal({ title, subtitle = '', bodyHtml, footerHtml = '', maxWidth = 'max-w-md', dismissible = true }) {
  const root = document.getElementById('modal-root');
  if (!root) return null;
  root.innerHTML = `
    <div class="bg-surface border border-stroke rounded-xl ${maxWidth} w-full shadow-2xl overflow-hidden">
      <div class="px-5 py-4 border-b border-hairline flex items-start justify-between gap-3">
        <div>
          <h3 class="text-sm font-semibold text-zinc-100">${escapeHtml(title)}</h3>
          ${subtitle ? `<p class="text-xs text-zinc-400 mt-0.5">${escapeHtml(subtitle)}</p>` : ''}
        </div>
        ${dismissible ? `<button type="button" id="modal-close-x" class="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-subtle" aria-label="Close">${iconSvg('close', 'w-4 h-4')}</button>` : ''}
      </div>
      <div id="modal-body" class="p-5 text-xs text-zinc-300">${bodyHtml}</div>
      ${footerHtml ? `<div id="modal-footer" class="px-5 py-3 bg-canvas/80 border-t border-hairline flex justify-end gap-2">${footerHtml}</div>` : ''}
    </div>
  `;
  root.classList.remove('hidden');
  if (dismissible) {
    root.querySelector('#modal-close-x')?.addEventListener('click', closeModal);
    root.onclick = (e) => {
      if (e.target === root) closeModal();
    };
  } else {
    root.onclick = null;
  }
  return root;
}

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (!root) return;
  root.classList.add('hidden');
  root.innerHTML = '';
}

/** Show a blocking modal when HTTP 401 or WS 4001 indicates session expiration or revocation. */
export function showSessionExpiredModal(returnHash) {
  const modal = openModal({
    title: 'Session Ended',
    subtitle: 'Your credentials expired or were revoked.',
    bodyHtml: `<p class="text-zinc-300 leading-relaxed">Sign in again to continue. You will be returned to your current view automatically.</p>`,
    footerHtml: `<button type="button" id="btn-relogin" class="px-3.5 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">Sign In Again</button>`,
    dismissible: false,
  });
  modal?.querySelector('#btn-relogin')?.addEventListener('click', () => {
    closeModal();
    const target = returnHash && !returnHash.startsWith('#/login') ? `?next=${encodeURIComponent(returnHash)}` : '';
    location.hash = `#/login${target}`;
  });
}

/** Prevent accidental double submissions with disabled state + loading text. */
export async function withButtonLoading(btn, loadingText, fn) {
  if (!btn) return fn();
  if (btn.disabled) return undefined;
  const prev = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('opacity-60', 'cursor-wait');
  btn.textContent = loadingText;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    btn.classList.remove('opacity-60', 'cursor-wait');
    btn.innerHTML = prev;
  }
}

/* ============================================================================
 * SURFACE A: CUSTOMER-FACING STOREFRONT SHELL (Ticketmaster + Linear Aesthetic)
 * ============================================================================ */
export function renderStorefrontShell({ activeRoute = '#/events', fullBleed = false }) {
  const user = getUser();
  const root = document.getElementById('app-root');
  const roleTone = user?.role === 'admin' ? 'amber' : user?.role === 'viewer' ? 'green' : 'blue';
  const opsEntryRoute = isAdmin(user) ? '#/ops/overview' : canCreateEvents(user) ? '#/ops/overview' : '#/ops/reports';
  const opsLabel = isAdmin(user) ? 'Operations Console' : isViewer(user) ? 'Analytics & Reports' : 'Organizer Studio';

  root.innerHTML = `
    <div class="min-h-screen flex flex-col bg-canvas">
      <header class="sticky top-0 z-30 h-14 bg-canvas/90 backdrop-blur-md border-b border-hairline">
        <div class="max-w-7xl mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-4">
          <div class="flex items-center gap-6">
            <a href="#/events" class="inline-flex items-center gap-2 text-sm font-semibold tracking-tight text-zinc-100">
              <span class="w-6 h-6 rounded-md bg-indigo-500/15 border border-indigo-500/40 text-indigo-400 flex items-center justify-center">
                ${iconSvg('brand', 'w-3.5 h-3.5')}
              </span>
              <span>FlashTicket</span>
            </a>
            <nav class="hidden sm:flex items-center gap-1 text-xs">
              <a href="#/events" class="px-3 py-1.5 rounded-md transition ${
                activeRoute.startsWith('#/events') ? 'bg-subtle text-zinc-100 font-medium' : 'text-zinc-400 hover:text-zinc-200'
              }">Discover Events</a>
              ${!isViewer(user) ? `
                <a href="#/my-orders" class="px-3 py-1.5 rounded-md transition ${
                  activeRoute === '#/my-orders' ? 'bg-subtle text-zinc-100 font-medium' : 'text-zinc-400 hover:text-zinc-200'
                }">My Tickets</a>` : ''}
            </nav>
          </div>

          <div class="flex items-center gap-2.5">
            <a href="${opsEntryRoute}" class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-300 transition">
              ${iconSvg(isAdmin(user) ? 'monitoring' : 'overview', 'w-3.5 h-3.5 text-zinc-400')}
              <span class="hidden md:inline">${escapeHtml(opsLabel)}</span>
            </a>
            <div class="hidden md:flex items-center gap-2 pl-2 border-l border-hairline text-xs">
              <span class="text-zinc-400 max-w-[160px] truncate">${escapeHtml(user?.email || '')}</span>
              ${badgeHtml((user?.role || '').toUpperCase(), roleTone)}
            </div>
            <button type="button" id="btn-store-logout" class="p-1.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-subtle" title="Sign Out">
              ${iconSvg('logout', 'w-4 h-4')}
            </button>
          </div>
        </div>
      </header>

      <!-- Mobile Secondary Strip -->
      <div class="sm:hidden border-b border-hairline bg-surface px-4 py-2 flex items-center justify-between text-xs">
        <div class="flex items-center gap-3">
          <a href="#/events" class="${activeRoute.startsWith('#/events') ? 'text-indigo-400 font-medium' : 'text-zinc-400'}">Discover</a>
          ${!isViewer(user) ? `<a href="#/my-orders" class="${activeRoute === '#/my-orders' ? 'text-indigo-400 font-medium' : 'text-zinc-400'}">My Tickets</a>` : ''}
          <a href="${opsEntryRoute}" class="text-zinc-400">${escapeHtml(opsLabel)}</a>
        </div>
        ${badgeHtml((user?.role || '').toUpperCase(), roleTone)}
      </div>

      <main id="page-content" class="flex-1 ${fullBleed ? 'w-full' : 'max-w-7xl w-full mx-auto px-4 sm:px-6 py-7'}"></main>
    </div>
  `;

  root.querySelector('#btn-store-logout')?.addEventListener('click', async () => {
    await logout();
    location.hash = '#/login?signed_out=1';
  });

  return root.querySelector('#page-content');
}

/* ============================================================================
 * SURFACE B: OPERATIONS & OBSERVABILITY CONSOLE SHELL (Stripe + Datadog)
 * ============================================================================ */
function getOpsNavSections(user) {
  if (!user) return [];
  const admin = isAdmin(user);
  const viewer = isViewer(user);

  const sections = [
    {
      label: 'Workspace',
      items: [{ route: '#/ops/overview', label: 'Overview', icon: 'overview' }],
    },
    {
      label: 'Ticketing & Inventory',
      items: [
        ...(!viewer ? [{ route: '#/ops/events', label: 'Events', icon: 'events' }] : []),
        ...(!viewer ? [{ route: '#/ops/orders', label: 'Orders', icon: 'orders' }] : []),
        { route: '#/ops/seats', label: 'Seat Management', icon: 'seats' },
        ...(!viewer ? [{ route: '#/ops/imports', label: 'Import Jobs', icon: 'upload' }] : []),
        { route: '#/ops/reports', label: 'Reports', icon: 'reports' },
      ],
    },
  ];

  if (admin) {
    sections.push({
      label: 'Observability & Admin',
      items: [
        { route: '#/ops/monitoring', label: 'Real-Time Monitoring', icon: 'monitoring' },
        { route: '#/ops/users', label: 'Users', icon: 'users' },
        { route: '#/ops/logs', label: 'System Logs', icon: 'logs' },
      ],
    });
  }

  sections.push({
    label: 'Preferences',
    items: [{ route: '#/ops/settings', label: 'Settings', icon: 'settings' }],
  });

  return sections.filter((s) => s.items.length > 0);
}

export function renderOpsShell({
  activeRoute,
  title,
  description = '',
  breadcrumbs = [],
  actionsHtml = '',
  alertStripHtml = '',
}) {
  const user = getUser();
  const root = document.getElementById('app-root');
  const navSections = getOpsNavSections(user);
  const roleTone = user?.role === 'admin' ? 'amber' : user?.role === 'viewer' ? 'green' : 'blue';

  const buildNavHtml = () =>
    navSections
      .map(
        (sec) => `
        <div class="space-y-0.5">
          <div class="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">${escapeHtml(sec.label)}</div>
          ${sec.items
            .map((item) => {
              const active = activeRoute === item.route || activeRoute.startsWith(`${item.route}/`);
              return `
                <a href="${item.route}" class="flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-xs transition ${
                  active
                    ? 'bg-subtle text-zinc-100 font-medium border border-stroke/60'
                    : 'text-zinc-400 hover:text-zinc-100 hover:bg-subtle/60 border border-transparent'
                }">
                  ${iconSvg(item.icon, `w-3.5 h-3.5 ${active ? 'text-indigo-400' : 'text-zinc-500'}`)}
                  <span>${escapeHtml(item.label)}</span>
                </a>`;
            })
            .join('')}
        </div>`
      )
      .join('');

  const crumbHtml = breadcrumbs.length
    ? `<nav class="text-[11px] text-zinc-500 flex items-center gap-1.5 mb-1">${breadcrumbs
        .map((c, idx) =>
          c.href && idx < breadcrumbs.length - 1
            ? `<a href="${c.href}" class="hover:text-zinc-200 transition">${escapeHtml(c.label)}</a><span>/</span>`
            : `<span class="text-zinc-300">${escapeHtml(c.label)}</span>`
        )
        .join('')}</nav>`
    : '';

  root.innerHTML = `
    <div class="min-h-screen flex bg-canvas">
      <!-- Fixed Operations Sidebar (Desktop) -->
      <aside class="hidden lg:flex lg:flex-col lg:w-56 lg:fixed lg:inset-y-0 bg-surface border-r border-hairline select-none">
        <div class="h-12 px-4 border-b border-hairline flex items-center justify-between">
          <a href="#/ops/overview" class="inline-flex items-center gap-2 text-xs font-semibold text-zinc-100 tracking-tight">
            <span class="w-5 h-5 rounded bg-indigo-500/15 border border-indigo-500/40 text-indigo-400 flex items-center justify-center">
              ${iconSvg('brand', 'w-3 h-3')}
            </span>
            <span>FlashTicket Ops</span>
          </a>
          <a href="/docs" target="_blank" class="text-[10px] font-mono text-zinc-500 hover:text-zinc-300">API</a>
        </div>

        <div class="px-3 pt-3">
          <a href="#/events" class="flex items-center justify-between px-2.5 py-1.5 rounded-md bg-canvas border border-hairline hover:border-stroke text-[11px] text-zinc-300 transition">
            <span>Customer Storefront</span>
            ${iconSvg('external', 'w-3 h-3 text-zinc-500')}
          </a>
        </div>

        <nav class="flex-1 overflow-y-auto px-3 py-4 space-y-5">${buildNavHtml()}</nav>

        <div class="p-3 border-t border-hairline space-y-2">
          <div class="flex items-center justify-between gap-2 px-1">
            <div class="min-w-0">
              <div class="text-xs font-medium text-zinc-200 truncate">${escapeHtml(user?.email || '')}</div>
              <div class="mt-0.5">${badgeHtml((user?.role || '').toUpperCase(), roleTone)}</div>
            </div>
            <button type="button" id="btn-ops-logout" class="p-1.5 rounded-md text-zinc-400 hover:text-rose-300 hover:bg-subtle" title="Sign Out">
              ${iconSvg('logout', 'w-4 h-4')}
            </button>
          </div>
        </div>
      </aside>

      <!-- Mobile Operations Drawer -->
      <div id="ops-mobile-drawer" class="hidden fixed inset-0 z-40 lg:hidden">
        <div id="ops-drawer-backdrop" class="fixed inset-0 bg-black/70"></div>
        <aside class="relative w-60 max-w-[82vw] h-full bg-surface border-r border-hairline flex flex-col">
          <div class="h-12 px-4 border-b border-hairline flex items-center justify-between">
            <span class="text-xs font-semibold text-zinc-100">FlashTicket Ops</span>
            <button type="button" id="ops-drawer-close" class="p-1 text-zinc-400">${iconSvg('close', 'w-4 h-4')}</button>
          </div>
          <div class="px-3 pt-3">
            <a href="#/events" class="flex items-center justify-between px-2.5 py-1.5 rounded-md bg-canvas border border-hairline text-[11px] text-zinc-300">
              <span>Customer Storefront</span>${iconSvg('external', 'w-3 h-3')}
            </a>
          </div>
          <nav class="flex-1 overflow-y-auto px-3 py-4 space-y-5">${buildNavHtml()}</nav>
          <div class="p-3 border-t border-hairline">
            <button type="button" id="btn-ops-drawer-logout" class="w-full py-1.5 rounded-md bg-subtle text-xs text-rose-300">Sign Out</button>
          </div>
        </aside>
      </div>

      <!-- Main Workspace Column -->
      <div class="flex-1 lg:pl-56 flex flex-col min-h-screen min-w-0">
        <!-- Mobile Top Bar -->
        <header class="lg:hidden sticky top-0 z-20 h-12 bg-surface/95 backdrop-blur border-b border-hairline px-4 flex items-center justify-between">
          <div class="flex items-center gap-2.5">
            <button type="button" id="btn-open-ops-drawer" class="p-1.5 rounded-md bg-subtle text-zinc-200" aria-label="Open navigation">
              ${iconSvg('menu', 'w-4 h-4')}
            </button>
            <span class="text-xs font-semibold text-zinc-100">FlashTicket Ops</span>
          </div>
          ${badgeHtml((user?.role || '').toUpperCase(), roleTone)}
        </header>

        ${alertStripHtml}

        <!-- Compact Linear/Stripe Page Header -->
        <div class="border-b border-hairline bg-surface/40">
          <div class="max-w-[1360px] mx-auto px-4 sm:px-7 py-4 flex flex-wrap items-center justify-between gap-4">
            <div>
              ${crumbHtml}
              <h1 class="text-lg font-semibold tracking-tight text-zinc-100">${escapeHtml(title)}</h1>
              ${description ? `<p class="text-xs text-zinc-400 mt-0.5">${escapeHtml(description)}</p>` : ''}
            </div>
            ${actionsHtml ? `<div class="flex flex-wrap items-center gap-2">${actionsHtml}</div>` : ''}
          </div>
        </div>

        <main id="page-content" class="flex-1 max-w-[1360px] w-full mx-auto px-4 sm:px-7 py-6"></main>
      </div>
    </div>
  `;

  const doLogout = async () => {
    await logout();
    location.hash = '#/login?signed_out=1';
  };
  root.querySelector('#btn-ops-logout')?.addEventListener('click', doLogout);
  root.querySelector('#btn-ops-drawer-logout')?.addEventListener('click', doLogout);
  root.querySelector('#btn-open-ops-drawer')?.addEventListener('click', () => {
    root.querySelector('#ops-mobile-drawer')?.classList.remove('hidden');
  });
  const hideDrawer = () => root.querySelector('#ops-mobile-drawer')?.classList.add('hidden');
  root.querySelector('#ops-drawer-close')?.addEventListener('click', hideDrawer);
  root.querySelector('#ops-drawer-backdrop')?.addEventListener('click', hideDrawer);

  return root.querySelector('#page-content');
}

/** Backwards-compatible alias used by access-denied or shared views. */
export function renderAppShell(opts) {
  return renderOpsShell(opts);
}

/** Render a clean Access Denied state when a user visits a restricted route. */
export function renderAccessDenied(reason = 'Your current account role does not have permission to access this resource.') {
  const user = getUser();
  const content = renderStorefrontShell({ activeRoute: '#/access-denied' });
  content.innerHTML = `
    <div class="max-w-md mx-auto mt-14 border border-hairline bg-surface rounded-lg p-7 text-center space-y-4">
      <div class="w-10 h-10 mx-auto rounded-md bg-rose-500/10 border border-rose-500/25 text-rose-400 flex items-center justify-center">
        ${iconSvg('lock', 'w-4 h-4')}
      </div>
      <div class="space-y-1">
        <h2 class="text-base font-semibold text-zinc-100">Permission Denied</h2>
        <p class="text-xs text-zinc-400 leading-relaxed">${escapeHtml(reason)}</p>
      </div>
      <div class="text-[11px] text-zinc-500">Signed in as <span class="font-mono text-zinc-300">${escapeHtml(user?.email || 'guest')}</span> (${escapeHtml(user?.role || 'none')})</div>
      <div class="pt-1 flex justify-center gap-2">
        <a href="#/events" class="px-3.5 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">Return to Events</a>
      </div>
    </div>
  `;
}
