/**
 * Operations Sales Reports & Streaming Excel Export (#/ops/reports).
 * Streams .xlsx with byte progress, parses Summary & Zone Summary via SheetJS,
 * renders Stripe-style KPI strip + Chart.js breakdown, and guards browser memory (>50k rows).
 */

import { apiRequest, friendlyErrorMessage, getToken } from '../api.js';
import { canReportEvent, getUser } from '../auth.js';
import { iconSvg } from '../icons.js';
import { badgeHtml, emptyStateHtml, renderOpsShell, showToast } from '../ui.js';
import { downloadBlob, escapeHtml, formatCurrency, getLocalTimeZone } from '../utils.js';

const TIMEZONES = [
  'Asia/Taipei',
  'UTC',
  'Asia/Tokyo',
  'Asia/Singapore',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
];

export async function renderReportsPage(queryParams = new URLSearchParams()) {
  const user = getUser();
  let destroyed = false;
  let charts = [];
  let cachedBlob = null;
  let cachedFilename = '';

  const preferredTz = getLocalTimeZone();
  const tzList = TIMEZONES.includes(preferredTz) ? TIMEZONES : [preferredTz, ...TIMEZONES];

  const content = renderOpsShell({
    activeRoute: '#/ops/reports',
    title: 'Sales Reports & Excel Exports',
    description: 'Generate constant-memory multi-sheet Excel workbooks (Summary, Zone Summary, Order Details) with timezone-explicit headers.',
    breadcrumbs: [{ label: 'Operations', href: '#/ops/overview' }, { label: 'Reports' }],
  });

  content.innerHTML = `
    <div class="space-y-5">
      <!-- Report Controls -->
      <div class="bg-surface border border-hairline rounded-lg p-4 flex flex-wrap items-end gap-3">
        <div class="flex-1 min-w-[220px] space-y-1">
          <label for="rep-event" class="text-[11px] font-medium text-zinc-400">Event</label>
          <select id="rep-event" class="w-full bg-canvas border border-hairline rounded-md px-3 py-1.5 text-xs text-zinc-100">
            <option value="">Loading events...</option>
          </select>
        </div>
        <div class="w-48 space-y-1">
          <label for="rep-tz" class="text-[11px] font-medium text-zinc-400">Timezone</label>
          <select id="rep-tz" class="w-full bg-canvas border border-hairline rounded-md px-3 py-1.5 text-xs text-zinc-100">
            ${tzList.map((tz) => `<option value="${escapeHtml(tz)}" ${tz === preferredTz ? 'selected' : ''}>${escapeHtml(tz)}</option>`).join('')}
          </select>
        </div>
        <button type="button" id="btn-load-report" class="px-3.5 py-1.5 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white">
          Generate Report
        </button>
        <button type="button" id="btn-download-xlsx" disabled class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-subtle hover:bg-zinc-800 border border-stroke disabled:opacity-35 text-xs font-medium text-zinc-100">
          ${iconSvg('download', 'w-3.5 h-3.5 text-emerald-400')}
          <span>Download .xlsx</span>
        </button>
      </div>

      <!-- Streaming Progress Indicator -->
      <div id="rep-progress" class="hidden bg-surface border border-hairline rounded-lg p-4 space-y-2 tabular-nums">
        <div class="flex justify-between text-xs">
          <span id="rep-prog-label" class="text-indigo-300 font-medium">Streaming report from API...</span>
          <span id="rep-prog-bytes" class="font-mono text-zinc-400">0 KB</span>
        </div>
        <div class="h-1.5 rounded-full bg-canvas border border-hairline overflow-hidden">
          <div id="rep-prog-bar" class="h-full bg-indigo-500 transition-all duration-150 w-1/3 animate-pulse"></div>
        </div>
      </div>

      <!-- Report Output -->
      <div id="rep-preview">
        ${emptyStateHtml({
          icon: 'reports',
          title: 'Select an event to generate a sales report',
          description: 'Preview summary KPIs, zone revenue share, and order line items, or export the full Excel workbook.',
        })}
      </div>
    </div>
  `;

  function destroyCharts() {
    charts.forEach((c) => c.destroy());
    charts = [];
  }

  const evRes = await apiRequest('/api/v1/events?limit=100');
  if (destroyed) return () => {};
  const reportableEvents = (evRes.data?.items || []).filter((ev) => canReportEvent(ev, user));
  const selEl = content.querySelector('#rep-event');

  if (!reportableEvents.length) {
    selEl.innerHTML = `<option value="">No reportable events available</option>`;
    content.querySelector('#btn-load-report').disabled = true;
    return () => {};
  }

  const preselectId = queryParams.get('event_id') || String(reportableEvents[0].id);
  selEl.innerHTML = reportableEvents
    .map((ev) => `<option value="${ev.id}" ${String(ev.id) === preselectId ? 'selected' : ''}>#${ev.id} ${escapeHtml(ev.title)} (${ev.status})</option>`)
    .join('');

  async function generateAndPreview() {
    const eventId = selEl.value;
    const tz = content.querySelector('#rep-tz').value;
    if (!eventId) return;

    const progBox = content.querySelector('#rep-progress');
    const progLabel = content.querySelector('#rep-prog-label');
    const progBytes = content.querySelector('#rep-prog-bytes');
    const progBar = content.querySelector('#rep-prog-bar');
    const dlBtn = content.querySelector('#btn-download-xlsx');
    const preview = content.querySelector('#rep-preview');

    destroyCharts();
    cachedBlob = null;
    dlBtn.disabled = true;
    progBox.classList.remove('hidden');
    progLabel.textContent = `Generating streaming .xlsx (${tz})...`;
    progBytes.textContent = 'Connecting...';
    progBar.style.width = '30%';
    progBar.classList.add('animate-pulse');

    try {
      const resp = await fetch(`/api/v1/events/${eventId}/report.xlsx?tz=${encodeURIComponent(tz)}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      const reqId = resp.headers.get('X-Request-Id') || '';

      if (!resp.ok) {
        let errData = null;
        try { errData = await resp.json(); } catch { /* ignore */ }
        progBox.classList.add('hidden');
        const msg = friendlyErrorMessage(resp.status, errData);
        showToast('Export failed', msg, 'err', reqId);
        preview.innerHTML = `<div class="p-4 rounded-lg border border-rose-900/70 bg-rose-950/20 text-xs text-rose-300">${escapeHtml(msg)}</div>`;
        return;
      }

      const reader = resp.body.getReader();
      const totalLen = Number(resp.headers.get('Content-Length') || 0);
      const chunks = [];
      let received = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        progBytes.textContent = `${(received / 1024).toFixed(1)} KB`;
        if (totalLen > 0) {
          progBar.classList.remove('animate-pulse');
          progBar.style.width = `${Math.min(100, Math.round((received / totalLen) * 100))}%`;
        }
      }

      if (destroyed) return;
      cachedBlob = new Blob(chunks, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      cachedFilename = `event_${eventId}_report_${tz.replace(/\//g, '_')}.xlsx`;
      dlBtn.disabled = false;
      progBox.classList.add('hidden');

      showToast('Report ready', `${(received / 1024).toFixed(1)} KB workbook generated.`, 'ok', reqId);

      if (typeof window.XLSX === 'undefined') {
        preview.innerHTML = `<div class="p-6 bg-surface border border-hairline rounded-lg text-xs text-zinc-300">Workbook downloaded (${(received / 1024).toFixed(1)} KB). Click <strong>Download .xlsx</strong> to open in Excel.</div>`;
        return;
      }

      const buf = await cachedBlob.arrayBuffer();
      const wbSummary = window.XLSX.read(buf, { type: 'array', sheets: ['Summary', 'Zone Summary'] });
      const summaryRows = wbSummary.Sheets.Summary ? window.XLSX.utils.sheet_to_json(wbSummary.Sheets.Summary, { header: 1 }) : [];
      const zoneRows = wbSummary.Sheets['Zone Summary'] ? window.XLSX.utils.sheet_to_json(wbSummary.Sheets['Zone Summary']) : [];

      const summaryMap = new Map();
      for (const r of summaryRows) {
        if (r.length >= 2 && r[0]) summaryMap.set(String(r[0]).trim(), r[1]);
      }
      const totalOrders = Number(summaryMap.get('Total Orders') || summaryMap.get('Paid Orders') || 0);
      const skipDetails = totalOrders > 50000 || received > 15 * 1024 * 1024;
      let orderHeaders = [];
      let orderPreviewRows = [];

      if (!skipDetails) {
        const wbDetails = window.XLSX.read(buf, { type: 'array', sheets: ['Order Details'], sheetRows: 51 });
        const raw = wbDetails.Sheets['Order Details']
          ? window.XLSX.utils.sheet_to_json(wbDetails.Sheets['Order Details'], { header: 1 })
          : [];
        if (raw.length > 0) {
          orderHeaders = raw[0];
          orderPreviewRows = raw.slice(1, 51);
        }
      }

      renderWorkbookPreview(summaryRows, zoneRows, orderHeaders, orderPreviewRows, skipDetails, tz);
    } catch (err) {
      progBox.classList.add('hidden');
      showToast('Report error', String(err.message || err), 'err');
    }
  }

  function renderWorkbookPreview(summaryRows, zoneRows, orderHeaders, orderPreviewRows, skipDetails, tz) {
    const preview = content.querySelector('#rep-preview');
    const kpis = summaryRows.filter((r) => r.length >= 2 && r[0] && r[0] !== 'Metric' && r[0] !== 'Field');

    preview.innerHTML = `
      <div class="space-y-5 tabular-nums">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="text-zinc-400">Timestamps formatted in ${badgeHtml(tz, 'blue')}</div>
          <div class="font-mono text-[11px] text-zinc-500">${escapeHtml(cachedFilename)}</div>
        </div>

        <!-- Summary KPI Grid -->
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          ${kpis
            .map(([k, v]) => {
              const isMoney = /revenue|fee|subtotal|amount/i.test(String(k));
              const formatted = isMoney && typeof v === 'number' ? formatCurrency(v) : String(v ?? '—');
              return `
                <div class="bg-surface border border-hairline rounded-lg p-3.5">
                  <div class="text-[10px] font-medium uppercase tracking-wider text-zinc-500">${escapeHtml(k)}</div>
                  <div class="text-sm font-mono font-semibold text-zinc-100 mt-1 truncate" title="${escapeHtml(formatted)}">${escapeHtml(formatted)}</div>
                </div>`;
            })
            .join('')}
        </div>

        ${zoneRows.length ? `
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div class="bg-surface border border-hairline rounded-lg p-4 space-y-2">
              <div class="text-xs font-semibold text-zinc-200">Zone Seat Inventory (Sold vs Available)</div>
              <div class="h-48"><canvas id="chart-zone-cap"></canvas></div>
            </div>
            <div class="bg-surface border border-hairline rounded-lg p-4 space-y-2">
              <div class="text-xs font-semibold text-zinc-200">Zone Revenue Breakdown</div>
              <div class="h-48"><canvas id="chart-zone-rev"></canvas></div>
            </div>
          </div>

          <div class="bg-surface border border-hairline rounded-lg overflow-hidden">
            <div class="px-4 py-3 border-b border-hairline text-xs font-semibold text-zinc-200">Zone Summary Sheet</div>
            <div class="overflow-x-auto">
              <table class="ops-table w-full text-left text-xs">
                <thead class="bg-canvas/60 border-b border-hairline text-[11px] text-zinc-400">
                  <tr>${Object.keys(zoneRows[0]).map((h) => `<th class="px-4 py-2">${escapeHtml(h)}</th>`).join('')}</tr>
                </thead>
                <tbody class="divide-y divide-hairline font-mono">
                  ${zoneRows
                    .map(
                      (r) => `<tr class="hover:bg-subtle/40">${Object.entries(r)
                        .map(([k, v]) => {
                          const isMoney = /price|revenue|fee|amount/i.test(k) && typeof v === 'number';
                          return `<td class="px-4 py-2 text-zinc-200">${escapeHtml(isMoney ? formatCurrency(v) : v)}</td>`;
                        })
                        .join('')}</tr>`
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>` : ''}

        <div class="bg-surface border border-hairline rounded-lg overflow-hidden">
          <div class="px-4 py-3 border-b border-hairline flex items-center justify-between text-xs">
            <span class="font-semibold text-zinc-200">Order Details Sheet Preview</span>
            <span class="text-zinc-500">${skipDetails ? 'Browser preview skipped (>50,000 rows)' : `First ${orderPreviewRows.length} rows`}</span>
          </div>
          ${skipDetails
            ? `<div class="p-5 text-xs text-amber-200 bg-amber-500/10">Workbook contains over 50,000 rows; in-browser table rendering is skipped to keep memory bounded. Click <strong>Download .xlsx</strong> to inspect all rows locally.</div>`
            : orderPreviewRows.length
            ? `<div class="overflow-x-auto">
                <table class="ops-table w-full text-left text-xs font-mono">
                  <thead class="bg-canvas/60 border-b border-hairline text-[11px] text-zinc-400 font-sans">
                    <tr>${orderHeaders.map((h) => `<th class="px-3 py-2 whitespace-nowrap">${escapeHtml(h)}</th>`).join('')}</tr>
                  </thead>
                  <tbody class="divide-y divide-hairline">
                    ${orderPreviewRows
                      .map((r) => `<tr class="hover:bg-subtle/40">${orderHeaders.map((_, i) => `<td class="px-3 py-2 text-zinc-300 whitespace-nowrap">${escapeHtml(r[i] ?? '')}</td>`).join('')}</tr>`)
                      .join('')}
                  </tbody>
                </table>
              </div>`
            : `<div class="p-6 text-center text-xs text-zinc-500">No order rows recorded for this event yet.</div>`}
        </div>
      </div>
    `;

    if (zoneRows.length && typeof window.Chart !== 'undefined') {
      const labels = zoneRows.map((r) => r.Zone || r['Zone Code'] || Object.values(r)[0]);
      const soldData = zoneRows.map((r) => Number(r.Sold || r['Sold Seats'] || 0));
      const availData = zoneRows.map((r) => Number(r.Available || r['Available Seats'] || 0));
      const revData = zoneRows.map((r) => Number(r.Revenue || r['Ticket Revenue'] || r['Total Revenue'] || 0));

      charts.push(
        new window.Chart(preview.querySelector('#chart-zone-cap'), {
          type: 'bar',
          data: {
            labels,
            datasets: [
              { label: 'Sold', data: soldData, backgroundColor: '#6366F1' },
              { label: 'Available', data: availData, backgroundColor: '#27272A' },
            ],
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { labels: { color: '#A1A1AA', font: { size: 11 } } } },
            scales: {
              x: { stacked: true, ticks: { color: '#A1A1AA' }, grid: { color: '#18181C' } },
              y: { stacked: true, beginAtZero: true, ticks: { color: '#71717A' }, grid: { color: '#222228' } },
            },
          },
        })
      );

      charts.push(
        new window.Chart(preview.querySelector('#chart-zone-rev'), {
          type: 'doughnut',
          data: {
            labels,
            datasets: [
              {
                data: revData,
                backgroundColor: ['#6366F1', '#10B981', '#F59E0B', '#0EA5E9', '#EC4899'],
                borderColor: '#111114',
                borderWidth: 2,
              },
            ],
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { position: 'right', labels: { color: '#A1A1AA', font: { size: 11 } } } },
          },
        })
      );
    }
  }

  content.querySelector('#btn-load-report').onclick = generateAndPreview;
  content.querySelector('#btn-download-xlsx').onclick = () => {
    if (cachedBlob) downloadBlob(cachedBlob, cachedFilename);
  };

  if (queryParams.get('event_id')) {
    await generateAndPreview();
  }

  return () => {
    destroyed = true;
    destroyCharts();
  };
}
