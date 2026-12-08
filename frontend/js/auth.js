/** Authentication state, RBAC permission helpers, and multi-tab session sync. */

import { apiRequest, getToken, setToken } from './api.js';

let currentUser = null;
const authListeners = new Set();

export function getUser() {
  return currentUser;
}

export function onAuthChange(fn) {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
}

function notifyAuthChange() {
  for (const fn of authListeners) fn(currentUser);
}

/** Fetch authenticated user profile from /api/v1/auth/me. */
export async function loadCurrentUser() {
  if (!getToken()) {
    currentUser = null;
    notifyAuthChange();
    return null;
  }
  const res = await apiRequest('/api/v1/auth/me', { suppressAuthModal: true });
  if (!res.ok) {
    setToken(null);
    currentUser = null;
    notifyAuthChange();
    return null;
  }
  currentUser = res.data;
  notifyAuthChange();
  return currentUser;
}

export async function login(email, password) {
  const res = await apiRequest('/api/v1/auth/login', {
    method: 'POST',
    json: { email, password },
    skipAuth: true,
  });
  if (!res.ok) return res;
  setToken(res.data.access_token);
  await loadCurrentUser();
  return res;
}

export async function register(email, password) {
  return apiRequest('/api/v1/auth/register', {
    method: 'POST',
    json: { email, password },
    skipAuth: true,
  });
}

export async function logout() {
  if (getToken()) {
    await apiRequest('/api/v1/auth/logout', { method: 'POST', suppressAuthModal: true });
  }
  setToken(null);
  currentUser = null;
  notifyAuthChange();
}

/** Role & resource-ownership helpers mirroring backend authorization. */
export function isAdmin(user = currentUser) {
  return user?.role === 'admin';
}

export function isViewer(user = currentUser) {
  return user?.role === 'viewer';
}

export function canCreateEvents(user = currentUser) {
  return user?.role === 'admin' || user?.role === 'user';
}

export function canManageEvent(ev, user = currentUser) {
  if (!user || !ev) return false;
  return user.role === 'admin' || user.id === ev.owner_id;
}

export function canReportEvent(ev, user = currentUser) {
  if (!user || !ev) return false;
  return user.role === 'admin' || user.role === 'viewer' || user.id === ev.owner_id;
}

/** Sync logout/login changes across browser tabs via localStorage storage events. */
export function initMultiTabAuthSync(onLoggedOutInOtherTab) {
  window.addEventListener('storage', (ev) => {
    if (ev.key === 'jwt_token' && !ev.newValue && currentUser) {
      currentUser = null;
      notifyAuthChange();
      if (onLoggedOutInOtherTab) onLoggedOutInOtherTab();
    }
  });
}
