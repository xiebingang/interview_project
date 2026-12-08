/** Shared pure helpers: XSS escaping, date/currency formatting, service fee math, CSV export. */

/** Escape untrusted text before inserting into HTML templates to prevent XSS. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Return the user's detected IANA timezone name (fallback Asia/Taipei). */
export function getLocalTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Taipei';
  } catch {
    return 'Asia/Taipei';
  }
}

/** Format an ISO timestamp in local (or specified) timezone with explicit TZ label. */
export function formatDateTime(iso, tz = getLocalTimeZone()) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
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
  return `${formatted} (${tz})`;
}

/** Format relative time (e.g., "3m ago", "2h ago"). */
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

/** Compute 5% service fee rounded half-up to match backend ROUND_HALF_UP. */
export function calcServiceFee(subtotal) {
  return Math.floor(Number(subtotal || 0) * 0.05 + 0.5);
}

/** Determine sale window state and human-readable badge text. */
export function getSaleWindowState(ev) {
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
  return { state: 'open', label: 'On Sale Now', tone: 'green' };
}

/** Derive user-friendly payment status from existing Order fields. */
export function derivePaymentStatus(order) {
  if (order.status === 'PAID') return { label: 'Paid', tone: 'green' };
  if (order.status === 'PENDING_PAYMENT') return { label: 'Awaiting Payment', tone: 'amber' };
  if (order.status === 'EXPIRED') return { label: 'Expired', tone: 'gray' };
  if (order.status === 'CANCELLED' && order.payment_id) return { label: 'Payment Failed', tone: 'red' };
  return { label: 'Cancelled', tone: 'gray' };
}

/** Trigger browser file download from a Blob or string. */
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

/** Convert array of row objects into a properly escaped CSV string. */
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
