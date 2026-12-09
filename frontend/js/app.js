/**
 * FlashTicket Commercial SaaS SPA Entry Point:
 * Routes Customer Storefront (#/events*, #/my-orders) and Operations Console (#/ops/*)
 * with backward-compatible legacy route aliases, lifecycle teardown, and multi-tab auth sync.
 */

import { setSessionExpiredHandler } from './api.js';
import { getUser, initMultiTabAuthSync, loadCurrentUser } from './auth.js';
import { closeDrawer, closeModal, renderAccessDenied, showSessionExpiredModal } from './ui.js';
import { getTableDensity, setTableDensity } from './utils.js';
import { renderLoginPage } from './pages/login.js';
import {
  renderBrowseEvents,
  renderEventDetailPage,
  renderEventWizard,
  renderManageEvents,
} from './pages/events.js';
import { renderSeatImportPage } from './pages/import_seats.js';
import { renderOpsSeatsPage, renderSeatMapPage } from './pages/seat_map.js';
import { renderCustomerOrdersPage, renderOrdersPage } from './pages/orders.js';
import { renderReportsPage } from './pages/reports.js';
import {
  renderAdminAlerts,
  renderAdminMonitoring,
  renderAdminTrace,
  renderAdminUsers,
  renderOpsOverviewPage,
  renderSettingsPage,
} from './pages/admin.js';

let activeCleanup = null;
let routeSerial = 0;

/** Parse location.hash into normalized path and URLSearchParams. */
function parseHash() {
  const raw = (location.hash || '#/events').replace(/^#/, '');
  const [pathPart, queryPart = ''] = raw.split('?');
  const path = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
  return { path: path.replace(/\/+$/, '') || '/events', query: new URLSearchParams(queryPart) };
}

/** Tear down previous view's WebSockets, timers, drawers, modals, and Chart.js instances. */
function runCleanup() {
  if (typeof activeCleanup === 'function') {
    try {
      activeCleanup();
    } catch {
      // Ignore cleanup errors during rapid navigation
    }
  }
  activeCleanup = null;
  closeModal();
  closeDrawer();
}

/** Resolve and mount the view matching the current hash route. */
async function route() {
  const currentSerial = ++routeSerial;
  runCleanup();

  const { path, query } = parseHash();
  const user = getUser();

  if (path === '/login') {
    if (user && query.get('signed_out') !== '1') {
      location.hash = '#/events';
      return;
    }
    renderLoginPage(query);
    return;
  }

  if (!user) {
    const next = encodeURIComponent(location.hash || '#/events');
    location.hash = `#/login?next=${next}`;
    return;
  }

  let cleanup = null;

  // Surface A: Customer-Facing Storefront
  if (path === '/' || path === '/events') {
    cleanup = await renderBrowseEvents();
  } else if (/^\/events\/\d+$/.test(path)) {
    const id = Number(path.split('/')[2]);
    cleanup = await renderEventDetailPage(id);
  } else if (/^\/events\/\d+\/book$/.test(path)) {
    const id = Number(path.split('/')[2]);
    cleanup = await renderSeatMapPage(id);
  } else if (path === '/my-orders') {
    cleanup = await renderCustomerOrdersPage();

  // Surface B: Operations & Observability Console
  } else if (path === '/ops' || path === '/ops/overview') {
    cleanup = await renderOpsOverviewPage();
  } else if (path === '/ops/events' || path === '/manage/events') {
    cleanup = await renderManageEvents(query);
  } else if (path === '/manage/events/new') {
    cleanup = await renderEventWizard(null);
  } else if (/^\/manage\/events\/\d+\/edit$/.test(path)) {
    const id = Number(path.split('/')[3]);
    cleanup = await renderEventWizard(id);
  } else if (path === '/ops/seats') {
    cleanup = await renderOpsSeatsPage(query);
  } else if (path === '/ops/imports') {
    cleanup = await renderSeatImportPage(query);
  } else if (/^\/manage\/events\/\d+\/import$/.test(path)) {
    const id = Number(path.split('/')[3]);
    cleanup = await renderSeatImportPage(id);
  } else if (path === '/ops/orders' || path === '/orders') {
    cleanup = await renderOrdersPage();
  } else if (path === '/ops/monitoring' || path === '/admin/monitoring') {
    cleanup = await renderAdminMonitoring();
  } else if (path === '/ops/alerts' || path === '/admin/alerts') {
    cleanup = await renderAdminAlerts();
  } else if (path === '/ops/reports' || path === '/reports') {
    cleanup = await renderReportsPage(query);
  } else if (path === '/ops/users' || path === '/admin/users') {
    cleanup = await renderAdminUsers();
  } else if (path === '/ops/logs' || path === '/admin/trace') {
    cleanup = await renderAdminTrace(query);
  } else if (path === '/ops/settings') {
    cleanup = await renderSettingsPage();
  } else if (path === '/access-denied') {
    renderAccessDenied();
  } else {
    location.hash = '#/events';
    return;
  }

  if (currentSerial !== routeSerial) {
    if (typeof cleanup === 'function') cleanup();
    return;
  }
  activeCleanup = typeof cleanup === 'function' ? cleanup : null;
}

function syncOnlineBanner() {
  const banner = document.getElementById('offline-banner');
  if (banner) banner.classList.toggle('hidden', navigator.onLine);
}

async function bootstrap() {
  setTableDensity(getTableDensity());

  setSessionExpiredHandler(() => {
    runCleanup();
    showSessionExpiredModal(location.hash);
  });

  initMultiTabAuthSync(() => {
    runCleanup();
    location.hash = '#/login?signed_out=1';
  });

  window.addEventListener('online', syncOnlineBanner);
  window.addEventListener('offline', syncOnlineBanner);
  syncOnlineBanner();

  await loadCurrentUser();

  window.addEventListener('hashchange', route);
  if (!location.hash) {
    location.hash = getUser() ? '#/events' : '#/login';
  } else {
    await route();
  }
}

bootstrap();
