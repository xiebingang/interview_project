/** Shared pure helpers: XSS escaping, timezone/density preferences, pricing math, and data normalization. */

const TZ_PREF_KEY = 'ft_pref_timezone';
const DENSITY_PREF_KEY = 'ft_pref_density';

/** Escape untrusted text before inserting into HTML templates to prevent XSS. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Return the user's preferred or detected IANA timezone (fallback Asia/Taipei). */
export function getLocalTimeZone() {
  const saved = localStorage.getItem(TZ_PREF_KEY);
  if (saved) return saved;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Taipei';
  } catch {
    return 'Asia/Taipei';
  }
}

export function setPreferredTimeZone(tz) {
  if (tz) localStorage.setItem(TZ_PREF_KEY, tz);
  else localStorage.removeItem(TZ_PREF_KEY);
}

/** Read or persist operations table density preference ('comfortable' | 'compact'). */
export function getTableDensity() {
  return localStorage.getItem(DENSITY_PREF_KEY) || 'comfortable';
}

export function setTableDensity(density) {
  const val = density === 'compact' ? 'compact' : 'comfortable';
  localStorage.setItem(DENSITY_PREF_KEY, val);
  document.body.dataset.density = val;
}

/** Format an ISO timestamp in user's preferred (or specified) timezone. */
export function formatDateTime(iso, tz = getLocalTimeZone(), includeTz = false) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .format(d)
      .replace(',', '');
    return includeTz ? `${formatted} (${tz})` : formatted;
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

/** Format a compact calendar badge { month: 'DEC', day: '09' } for Event Discovery cards. */
export function formatCalendarBadge(iso, tz = getLocalTimeZone()) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return { month: 'TBD', day: '--' };
  try {
    const month = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short' }).format(d).toUpperCase();
    const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, day: '2-digit' }).format(d);
    return { month, day };
  } catch {
    return { month: 'EVT', day: '--' };
  }
}

/** Format HH:MM:SS timestamp for 1-second telemetry chart axes and freshness labels. */
export function formatTimeOnly(iso, tz = getLocalTimeZone()) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return d.toTimeString().slice(0, 8);
  }
}

/** Format relative time (e.g., "4s ago", "12m ago", "2h ago"). */
export function formatRelativeTime(iso) {
  if (!iso) return '—';
  const diffSec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diffSec < 60) return `${Math.max(0, diffSec)}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

/** Format integer currency amount with commas. */
export function formatCurrency(amount) {
  const num = Number(amount || 0);
  return `$${num.toLocaleString('en-US')}`;
}

/** Shorten UUIDs cleanly for dense tables while preserving full copyable value. */
export function shortId(id) {
  const s = String(id ?? '');
  return s.length > 12 ? s.slice(0, 8) : s;
}

/** Compute 5% service fee rounded half-up to match backend ROUND_HALF_UP. */
export function calcServiceFee(subtotal) {
  return Math.floor(Number(subtotal || 0) * 0.05 + 0.5);
}

/** Determine sale window state and human-readable status metadata. */
export function getSaleWindowState(ev, isSoldOut = false) {
  const now = Date.now();
  const start = new Date(ev.sale_start_at).getTime();
  const end = new Date(ev.sale_end_at).getTime();
  if (ev.status !== 'PUBLISHED') {
    return { state: 'draft', label: 'Draft', tone: 'gray' };
  }
  if (now < start) {
    const mins = Math.max(1, Math.floor((start - now) / 60000));
    const hrs = Math.floor(mins / 60);
    const days = Math.floor(hrs / 24);
    const countdown = days > 0 ? `${days}d ${hrs % 24}h` : hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m`;
    return { state: 'upcoming', label: `Opens in ${countdown}`, tone: 'blue' };
  }
  if (now > end) {
    return { state: 'ended', label: 'Sale Ended', tone: 'gray' };
  }
  if (isSoldOut) {
    return { state: 'sold_out', label: 'Sold Out', tone: 'red' };
  }
  return { state: 'open', label: 'On Sale', tone: 'green' };
}

/** Derive user-friendly payment status from existing OrderResponse fields. */
export function derivePaymentStatus(order) {
  if (order.status === 'PAID') return { label: 'Paid', tone: 'green' };
  if (order.status === 'PENDING_PAYMENT') return { label: 'Awaiting Payment', tone: 'amber' };
  if (order.status === 'EXPIRED') return { label: 'Hold Expired', tone: 'gray' };
  if (order.status === 'CANCELLED' && order.payment_id) return { label: 'Payment Failed', tone: 'red' };
  return { label: 'Cancelled', tone: 'gray' };
}

/** Normalize API responses that return either a top-level Array or { items: [...] } / { series: [...] }. */
export function unwrapList(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.series)) return data.series;
  return [];
}

/** Normalize an OrderResponse so line items are always accessible via order.items (array). */
export function normalizeOrder(order) {
  if (!order) return null;
  const items = Array.isArray(order.items) ? order.items : Array.isArray(order.seats) ? order.seats : [];
  return { ...order, id: String(order.id), items };
}

/** Trigger browser file download from a Blob. */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Convert array of row arrays into a properly escaped CSV string. */
export function toCsv(headers, rows) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n') + '\n';
}

/** Format datetime-local input value from an ISO string. */
export function toDateTimeLocalValue(iso) {
  const d = iso ? new Date(iso) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
