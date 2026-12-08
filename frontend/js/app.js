/** FlashTicket SPA entry point: hash router, lifecycle cleanup, auth/offline guards. */

import { setSessionExpiredHandler } from './api.js';
import { getUser, loadCurrentUser, initMultiTabAuthSync } from './auth.js';
import { renderAccessDenied, showSessionExpiredModal, closeModal } from './ui.js';
import { renderLoginPage } from './pages/login.js';
import { renderBrowseEvents, renderManageEvents, renderEventWizard } from './pages/events.js';
import { renderSeatImportPage } from './pages/import_seats.js';
import { renderSeatMapPage } from './pages/seat_map.js';
import { renderOrdersPage } from './pages/orders.js';
import { renderReportsPage } from './pages/reports.js';
import {
  renderAdminMonitoring,
  renderAdminAlerts,
  renderAdminTrace,
  renderAdminUsers,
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

/** Tear down previous view's WebSockets, timers, and Chart.js instances. */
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
}

/** Resolve and mount the view matching the current hash route. */
async function route() {
  const currentSerial = ++routeSerial;
  runCleanup();

  const { path, query } = parseHash();
  const user = getUser();

  // Authentication gate: require real sign-in for all routes except /login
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

  // Match static and parameterized routes
  if (path === '/' || path === '/events') {
    cleanup = await renderBrowseEvents();
  } else if (/^\/events\/\d+$/.test(path)) {
    const id = Number(path.split('/')[2]);
    cleanup = await renderSeatMapPage(id);
  } else if (path === '/orders') {
    cleanup = await renderOrdersPage();
  } else if (path === '/manage/events') {
    cleanup = await renderManageEvents();
  } else if (path === '/manage/events/new') {
    cleanup = await renderEventWizard(null);
  } else if (/^\/manage\/events\/\d+\/edit$/.test(path)) {
    const id = Number(path.split('/')[3]);
    cleanup = await renderEventWizard(id);
  } else if (/^\/manage\/events\/\d+\/import$/.test(path)) {
    const id = Number(path.split('/')[3]);
    cleanup = await renderSeatImportPage(id);
  } else if (path === '/reports') {
    cleanup = await renderReportsPage(query);
  } else if (path === '/admin/monitoring') {
    cleanup = await renderAdminMonitoring();
  } else if (path === '/admin/alerts') {
    cleanup = await renderAdminAlerts();
  } else if (path === '/admin/trace') {
    cleanup = await renderAdminTrace(query);
  } else if (path === '/admin/users') {
    cleanup = await renderAdminUsers();
  } else if (path === '/access-denied') {
    renderAccessDenied();
  } else {
    location.hash = '#/events';
    return;
  }

  // If another navigation happened while this view was mounting, clean up immediately
  if (currentSerial !== routeSerial) {
    if (typeof cleanup === 'function') cleanup();
    return;
  }
  activeCleanup = typeof cleanup === 'function' ? cleanup : null;
}

/** Update the global offline indicator banner. */
function syncOnlineBanner() {
  const banner = document.getElementById('offline-banner');
  if (banner) banner.classList.toggle('hidden', navigator.onLine);
}

/** Bootstrap the application once the DOM is ready. */
async function bootstrap() {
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
