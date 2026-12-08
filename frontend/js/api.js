/** Centralized HTTP API client with unified error mapping, request_id capture, and 401 handling. */

const RECENT_REQ_KEY = 'ft_recent_req_ids';
const TOKEN_KEY = 'jwt_token';

/** Human-friendly error messages mapped from existing backend error codes. */
const ERROR_MESSAGES = {
  INVALID_CREDENTIALS: 'Email or password is incorrect.',
  USER_INACTIVE: 'This account has been deactivated. Contact an administrator.',
  RATE_LIMITED: 'Too many attempts. Please wait a minute and try again.',
  EMAIL_EXISTS: 'An account with this email already exists.',
  QUOTA_EXCEEDED: 'You have reached the maximum limit of 4 tickets for this event.',
  SEAT_UNAVAILABLE: 'One or more selected seats were just taken. Please pick other seats.',
  INSUFFICIENT_SEATS: 'Not enough available seats remain in this zone.',
  EVENT_NOT_PUBLISHED: 'This event is still a draft and not open for booking.',
  OUTSIDE_SALE_WINDOW: 'This event is currently outside its scheduled sale window.',
  VERSION_CONFLICT: 'Someone else updated this event while you were editing.',
  EVENT_HAS_ORDERS: 'This event has existing orders and cannot be deleted.',
  EVENT_ALREADY_PUBLISHED: 'Seats cannot be imported after an event has been published.',
  IDEMPOTENCY_IN_PROGRESS: 'Your previous booking request is still processing. Please wait a moment.',
  IDEMPOTENCY_KEY_CONFLICT: 'Duplicate idempotency key used with different booking details.',
  AUTH_STORE_UNAVAILABLE: 'Authentication service is temporarily unavailable. Please retry shortly.',
  PAYMENT_SERVICE_ERROR: 'Payment gateway did not respond. Your seats are still locked — retry payment before the timer expires.',
  SELF_MODIFICATION_FORBIDDEN: 'You cannot deactivate or demote your own administrator account.',
  LAST_ADMIN_PROTECTED: 'Cannot deactivate or demote the last active administrator.',
  INVALID_TIMEZONE: 'Selected timezone is not recognized by the server.',
};

let onSessionExpiredCallback = null;

/** Register a global callback invoked when any authenticated request returns 401. */
export function setSessionExpiredHandler(fn) {
  onSessionExpiredCallback = fn;
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/** Record safe request metadata (never tokens or payloads) for Admin log tracing. */
function recordRequestId(id, method, path, status) {
  if (!id) return;
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_REQ_KEY) || '[]');
    list.unshift({ id, label: `${method} ${path.split('?')[0]} (${status})`, at: Date.now() });
    localStorage.setItem(RECENT_REQ_KEY, JSON.stringify(list.slice(0, 12)));
  } catch {
    // Ignore storage quota errors
  }
}

export function getRecentRequestIds() {
  try {
    return JSON.parse(localStorage.getItem(RECENT_REQ_KEY) || '[]');
  } catch {
    return [];
  }
}

/** Map an API error response into a clean user-facing message. */
export function friendlyErrorMessage(status, data) {
  const code = data?.error?.code;
  if (code && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
  if (status === 429) return ERROR_MESSAGES.RATE_LIMITED;
  if (status === 503) return ERROR_MESSAGES.AUTH_STORE_UNAVAILABLE;
  if (status === 502) return ERROR_MESSAGES.PAYMENT_SERVICE_ERROR;
  if (status === 403) return 'You do not have permission to perform this action.';
  if (data?.error?.message) return data.error.message;
  return `Request failed (HTTP ${status}).`;
}

/**
 * Execute an API request and return `{ ok, status, data, reqId, elapsedMs, errorCode, errorMessage, response }`.
 */
export async function apiRequest(path, opts = {}) {
  const method = opts.method || 'GET';
  const headers = { ...(opts.headers || {}) };
  const token = getToken();

  if (token && !opts.skipAuth) {
    headers.Authorization = `Bearer ${token}`;
  }
  let body = opts.body;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.json);
  }

  const t0 = performance.now();
  let response;
  try {
    response = await fetch(path, { method, headers, body, signal: opts.signal });
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      reqId: '',
      elapsedMs: performance.now() - t0,
      errorCode: 'NETWORK_ERROR',
      errorMessage: navigator.onLine
        ? 'Unable to reach the server. Please retry.'
        : 'You appear to be offline.',
      response: null,
    };
  }

  const elapsedMs = performance.now() - t0;
  const reqId = response.headers.get('X-Request-Id') || '';
  recordRequestId(reqId, method, path, response.status);

  let data = null;
  if (!opts.rawBlob && response.status !== 204) {
    const ct = response.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      data = await response.json().catch(() => null);
    }
  }

  if (response.status === 401 && !opts.skipAuth && !opts.suppressAuthModal && token) {
    setToken(null);
    if (onSessionExpiredCallback) {
      onSessionExpiredCallback(data?.error?.code || 'TOKEN_EXPIRED');
    }
  }

  return {
    ok: response.ok,
    status: response.status,
    data,
    reqId,
    elapsedMs,
    errorCode: data?.error?.code || null,
    errorMessage: response.ok ? '' : friendlyErrorMessage(response.status, data),
    response,
  };
}
