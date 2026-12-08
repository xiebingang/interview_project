/** Shared UI primitives: App Shell, Sidebar/Mobile Nav, Toasts, Modals, Badges, Access Denied. */

import { isAdmin, isViewer, getUser, logout } from './auth.js';
import { escapeHtml } from './utils.js';

/** Render a consistent semantic status badge. */
export function badgeHtml(label, tone = 'gray') {
  const styles = {
    green: 'bg-emerald-950/80 text-emerald-300 border-emerald-800/80',
    amber: 'bg-amber-950/80 text-amber-300 border-amber-800/80',
    red: 'bg-rose-950/80 text-rose-300 border-rose-800/80',
    blue: 'bg-sky-950/80 text-sky-300 border-sky-800/80',
    gray: 'bg-slate-800/80 text-slate-300 border-slate-700',
  };
  return `<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border ${styles[tone] || styles.gray}">${escapeHtml(label)}</span>`;
}

/** Show a color-coded floating toast with optional HTTP status and copyable X-Request-Id. */
export function showToast(title, detail = '', tone = 'ok', reqId = '') {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const user = getUser();
  const styles = {
    ok: 'bg-emerald-950/95 border-emerald-700 text-emerald-100',
    warn: 'bg-amber-950/95 border-amber-700 text-amber-100',
    err: 'bg-rose-950/95 border-rose-700 text-rose-100',
    info: 'bg-sky-950/95 border-sky-700 text-sky-100',
  };
  const card = document.createElement('div');
  card.className = `pointer-events-auto p-3.5 rounded-xl border shadow-2xl text-xs space-y-1 ${styles[tone] || styles.ok}`;
  card.innerHTML = `
    <div class="flex items-start justify-between gap-2">
      <div class="font-semibold">${escapeHtml(title)}</div>
      <button type="button" class="opacity-60 hover:opacity-100 text-sm leading-none" aria-label="Dismiss">&times;</button>
    </div>
    ${detail ? `<div class="opacity-90 leading-relaxed">${escapeHtml(detail)}</div>` : ''}
    ${reqId ? `
      <div class="pt-1 font-mono text-[10px] opacity-80 flex items-center gap-2">
        <span>req: ${escapeHtml(reqId.slice(0, 12))}...</span>
        <button type="button" data-copy="${escapeHtml(reqId)}" class="underline hover:opacity-100">Copy ID</button>
        ${user?.role === 'admin' ? `<a href="#/admin/trace?request_id=${encodeURIComponent(reqId)}" class="underline text-amber-300">Trace</a>` : ''}
      </div>` : ''}
  `;
  card.querySelector('button[aria-label="Dismiss"]').onclick = () => card.remove();
  const copyBtn = card.querySelector('button[data-copy]');
  if (copyBtn) {
    copyBtn.onclick = () => {
      navigator.clipboard?.writeText(reqId);
      copyBtn.textContent = 'Copied!';
    };
  }
  stack.prepend(card);
  setTimeout(() => card.remove(), 5500);
}

/** Open a global modal dialog with escaped title and custom body/footer HTML. */
export function openModal({ title, subtitle = '', bodyHtml, footerHtml = '', maxWidth = 'max-w-lg', dismissible = true }) {
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="bg-slate-900 border border-slate-700 rounded-2xl ${maxWidth} w-full shadow-2xl overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-800 flex items-start justify-between gap-3">
        <div>
          <h3 class="text-base font-semibold text-slate-100">${escapeHtml(title)}</h3>
          ${subtitle ? `<p class="text-xs text-slate-400 mt-0.5">${escapeHtml(subtitle)}</p>` : ''}
        </div>
        ${dismissible ? `<button type="button" id="modal-close-x" class="text-slate-400 hover:text-slate-100 text-lg leading-none">&times;</button>` : ''}
      </div>
      <div id="modal-body" class="p-5 text-sm">${bodyHtml}</div>
      ${footerHtml ? `<div id="modal-footer" class="px-5 py-3.5 bg-slate-950/60 border-t border-slate-800 flex justify-end gap-2">${footerHtml}</div>` : ''}
    </div>
  `;
  root.classList.remove('hidden');
  if (dismissible) {
    const closeX = root.querySelector('#modal-close-x');
    if (closeX) closeX.onclick = closeModal;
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
  root.classList.add('hidden');
  root.innerHTML = '';
}

/** Show a blocking modal when a 401 or WS 4001 indicates session expiration or revocation. */
export function showSessionExpiredModal(returnHash) {
  const modal = openModal({
    title: 'Session Ended',
    subtitle: 'Your session expired or was revoked by an administrator.',
    bodyHtml: `<p class="text-slate-300 text-sm">Please sign in again to continue. You will be returned to your current page automatically.</p>`,
    footerHtml: `<button type="button" id="btn-relogin" class="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-sm font-medium text-white">Sign In Again</button>`,
    dismissible: false,
  });
  modal.querySelector('#btn-relogin').onclick = () => {
    closeModal();
    const target = returnHash && !returnHash.startsWith('#/login') ? `?next=${encodeURIComponent(returnHash)}` : '';
    location.hash = `#/login${target}`;
  };
}

/** Toggle a button's loading label & disabled state while an async action runs. */
export async function withButtonLoading(btn, loadingText, fn) {
  if (!btn) return fn();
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

/** Build role-scoped sidebar navigation items from the authenticated user's real role. */
function getNavGroups(user) {
  if (!user) return [];
  const groups = [
    {
      label: 'Discover',
      items: [{ route: '#/events', label: 'Browse Events', icon: '🎟' }],
    },
  ];

  if (!isViewer(user)) {
    groups.push({
      label: 'Tickets',
      items: [{ route: '#/orders', label: isAdmin(user) ? 'All Orders' : 'My Orders', icon: '🧾' }],
    });
    groups.push({
      label: 'Manage',
      items: [
        { route: '#/manage/events', label: isAdmin(user) ? 'All Events' : 'My Events', icon: '📅' },
        { route: '#/manage/events/new', label: 'Create Event', icon: '＋' },
      ],
    });
  }

  groups.push({
    label: 'Insights',
    items: [{ route: '#/reports', label: 'Sales Reports', icon: '📊' }],
  });

  if (isAdmin(user)) {
    groups.push({
      label: 'Admin Ops',
      items: [
        { route: '#/admin/monitoring', label: 'Monitoring', icon: '📈' },
        { route: '#/admin/alerts', label: 'Alerts', icon: '🚨' },
        { route: '#/admin/trace', label: 'Request Tracer', icon: '🔍' },
        { route: '#/admin/users', label: 'Users', icon: '👥' },
      ],
    });
  }
  return groups;
}

/** Render the unified application shell (sidebar, topbar, breadcrumbs, mobile bottom tabs). */
export function renderAppShell({ activeRoute, title, description = '', breadcrumbs = [], actionsHtml = '', adminAlertBannerHtml = '' }) {
  const user = getUser();
  const root = document.getElementById('app-root');
  const navGroups = getNavGroups(user);
  const roleTone = user?.role === 'admin' ? 'amber' : user?.role === 'viewer' ? 'green' : 'blue';

  const navHtml = navGroups
    .map(
      (g) => `
      <div class="space-y-1">
        <div class="px-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">${escapeHtml(g.label)}</div>
        ${g.items
          .map((item) => {
            const active = activeRoute === item.route || (item.route !== '#/events' && activeRoute.startsWith(item.route));
            return `
              <a href="${item.route}" class="flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition ${
                active
                  ? 'bg-sky-600/20 text-sky-300 border border-sky-700/60 font-medium'
                  : 'text-slate-300 hover:bg-slate-800/70 hover:text-white border border-transparent'
              }">
                <span class="text-base leading-none">${item.icon}</span>
                <span>${escapeHtml(item.label)}</span>
              </a>`;
          })
          .join('')}
      </div>`
    )
    .join('');

  // Compact mobile bottom tabs (max 4 primary items scoped by role)
  const mobileTabs = [
    { route: '#/events', label: 'Events', icon: '🎟' },
    ...(!isViewer(user) ? [{ route: '#/orders', label: 'Orders', icon: '🧾' }] : []),
    ...(!isViewer(user) ? [{ route: '#/manage/events', label: 'Manage', icon: '📅' }] : []),
    ...(isAdmin(user)
      ? [{ route: '#/admin/monitoring', label: 'Monitor', icon: '📈' }]
      : [{ route: '#/reports', label: 'Reports', icon: '📊' }]),
  ].slice(0, 4);

  const crumbHtml = breadcrumbs.length
    ? `<nav class="text-xs text-slate-400 flex items-center gap-1.5 mb-1">${breadcrumbs
        .map((c, idx) =>
          c.href && idx < breadcrumbs.length - 1
            ? `<a href="${c.href}" class="hover:text-sky-300">${escapeHtml(c.label)}</a><span>/</span>`
            : `<span class="text-slate-300">${escapeHtml(c.label)}</span>`
        )
        .join('')}</nav>`
    : '';

  root.innerHTML = `
    <div class="min-h-screen flex bg-slate-950">
      <!-- Desktop Fixed Sidebar -->
      <aside class="hidden lg:flex lg:flex-col lg:w-60 lg:fixed lg:inset-y-0 bg-slate-900 border-r border-slate-800">
        <div class="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <a href="#/events" class="text-lg font-bold tracking-tight text-sky-400">FlashTicket</a>
          <span class="text-[10px] font-mono text-slate-500">v2.0</span>
        </div>
        <nav class="flex-1 overflow-y-auto p-3 space-y-5">${navHtml}</nav>
        <div class="p-3 border-t border-slate-800 space-y-2">
          <div class="px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-800">
            <div class="text-xs font-medium text-slate-200 truncate">${escapeHtml(user?.email || '')}</div>
            <div class="mt-1 flex items-center justify-between">
              ${badgeHtml((user?.role || '').toUpperCase(), roleTone)}
              <a href="/docs" target="_blank" class="text-[10px] text-slate-400 hover:text-sky-300 font-mono">/docs</a>
            </div>
          </div>
          <button type="button" id="btn-shell-logout" class="w-full py-1.5 rounded-lg bg-slate-800 hover:bg-rose-950 hover:text-rose-200 text-xs text-slate-300 transition">Sign Out</button>
        </div>
      </aside>

      <!-- Tablet/Mobile Drawer Sidebar -->
      <div id="mobile-drawer" class="hidden fixed inset-0 z-40 lg:hidden">
        <div id="drawer-backdrop" class="fixed inset-0 bg-black/70"></div>
        <aside class="relative w-64 max-w-[80vw] h-full bg-slate-900 border-r border-slate-800 flex flex-col">
          <div class="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
            <span class="font-bold text-sky-400">FlashTicket</span>
            <button type="button" id="drawer-close" class="text-slate-400 text-lg">&times;</button>
          </div>
          <nav class="flex-1 overflow-y-auto p-3 space-y-5">${navHtml}</nav>
          <div class="p-3 border-t border-slate-800">
            <button type="button" id="btn-drawer-logout" class="w-full py-2 rounded-lg bg-slate-800 text-xs text-rose-300">Sign Out (${escapeHtml(user?.email || '')})</button>
          </div>
        </aside>
      </div>

      <!-- Main Content Column -->
      <div class="flex-1 lg:pl-60 flex flex-col min-h-screen pb-16 lg:pb-0">
        <!-- Mobile Top Bar -->
        <header class="lg:hidden sticky top-0 z-20 bg-slate-900/95 backdrop-blur border-b border-slate-800 px-4 py-3 flex items-center justify-between">
          <div class="flex items-center gap-3">
            <button type="button" id="btn-open-drawer" class="p-1.5 rounded bg-slate-800 text-slate-200 text-sm" aria-label="Menu">☰</button>
            <a href="#/events" class="font-bold text-sky-400">FlashTicket</a>
          </div>
          <div class="flex items-center gap-2">
            ${badgeHtml((user?.role || '').toUpperCase(), roleTone)}
          </div>
        </header>

        ${adminAlertBannerHtml}

        <!-- Page Header -->
        <div class="border-b border-slate-800/80 bg-slate-900/40">
          <div class="max-w-6xl mx-auto px-4 sm:px-6 py-5 flex flex-wrap items-end justify-between gap-4">
            <div>
              ${crumbHtml}
              <h1 class="text-xl sm:text-2xl font-bold text-slate-100">${escapeHtml(title)}</h1>
              ${description ? `<p class="text-xs sm:text-sm text-slate-400 mt-1">${escapeHtml(description)}</p>` : ''}
            </div>
            ${actionsHtml ? `<div class="flex flex-wrap items-center gap-2">${actionsHtml}</div>` : ''}
          </div>
        </div>

        <!-- Page Content Mount -->
        <main id="page-content" class="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6"></main>
      </div>

      <!-- Mobile Bottom Navigation -->
      <nav class="lg:hidden fixed bottom-0 inset-x-0 z-20 bg-slate-900/95 backdrop-blur border-t border-slate-800 grid grid-cols-${mobileTabs.length}">
        ${mobileTabs
          .map((t) => {
            const active = activeRoute === t.route || (t.route !== '#/events' && activeRoute.startsWith(t.route));
            return `<a href="${t.route}" class="py-2 flex flex-col items-center gap-0.5 text-[11px] ${active ? 'text-sky-400 font-semibold' : 'text-slate-400'}">
              <span>${t.icon}</span><span>${escapeHtml(t.label)}</span>
            </a>`;
          })
          .join('')}
      </nav>
    </div>
  `;

  const doSignOut = async () => {
    await logout();
    location.hash = '#/login?signed_out=1';
  };
  root.querySelector('#btn-shell-logout')?.addEventListener('click', doSignOut);
  root.querySelector('#btn-drawer-logout')?.addEventListener('click', doSignOut);
  root.querySelector('#btn-open-drawer')?.addEventListener('click', () => {
    root.querySelector('#mobile-drawer').classList.remove('hidden');
  });
  const closeDrawer = () => root.querySelector('#mobile-drawer').classList.add('hidden');
  root.querySelector('#drawer-close')?.addEventListener('click', closeDrawer);
  root.querySelector('#drawer-backdrop')?.addEventListener('click', closeDrawer);

  return root.querySelector('#page-content');
}

/** Render a clean Access Denied page for unauthorized routes or 403 responses. */
export function renderAccessDenied(reason = 'Your account role does not have permission to view this page.') {
  const user = getUser();
  const content = renderAppShell({
    activeRoute: '#/access-denied',
    title: 'Access Denied',
    description: 'Authorization enforced by backend policy.',
  });
  content.innerHTML = `
    <div class="max-w-md mx-auto mt-10 bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center space-y-4">
      <div class="w-12 h-12 mx-auto rounded-full bg-rose-950 border border-rose-800 flex items-center justify-center text-xl">🔒</div>
      <h2 class="text-lg font-semibold text-slate-100">Restricted Area</h2>
      <p class="text-sm text-slate-400">${escapeHtml(reason)}</p>
      <div class="text-xs text-slate-500">Current role: <span class="font-mono text-slate-300">${escapeHtml(user?.role || 'guest')}</span></div>
      <div class="pt-2">
        <a href="#/events" class="inline-flex px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-sm font-medium text-white">Back to Events</a>
      </div>
    </div>
  `;
}
