/** Sales Reports & Analytics page (#/reports): streaming .xlsx fetch + SheetJS preview + Chart.js. */

import { apiRequest, getToken, friendlyErrorMessage } from '../api.js';
import { getUser, canReportEvent } from '../auth.js';
import { renderAppShell, showToast, badgeHtml } from '../ui.js';
import { escapeHtml, formatCurrency, downloadBlob } from '../utils.js';

const TIMEZONES = [
  'Asia/Taipei',
  'UTC',
  'Asia/Tokyo',
  'Asia/Singapore',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
];

/** Render the Sales Reports & Excel Export page. */
export async function renderReportsPage(queryParams = new URLSearchParams()) {
  const user = getUser();
  let destroyed = false;
  let charts = [];
  let cachedBlob = null;
  let cachedFilename = '';

  const content = renderAppShell({
    activeRoute: '#/reports',
    title: 'Sales Reports & Exports',
    description: 'Generate streaming Excel (.xlsx) sales reports with timezone-aware timestamps and numeric currency cells.',
  });

  content.innerHTML = `
    <div class="space-y-5">
      <!-- Controls Bar -->
      <div class="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-wrap items-end gap-3">
        <div class="flex-1 min-w-[220px] space-y-1">
          <label for="rep-event" class="text-xs text-slate-400">Event</label>
          <select id="rep-event" class="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100">
            <option value="">Loading events...</option>
          </select>
        </div>
        <div class="w-48 space-y-1">
          <label for="rep-tz" class="text-xs text-slate-400">Report Timezone</label>
          <select id="rep-tz" class="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100">
            ${TIMEZONES.map((tz) => `<option value="${tz}" ${tz === 'Asia/Taipei' ? 'selected' : ''}>${tz}</option>`).join('')}
          </select>
        </div>
        <button type="button" id="btn-load-report" class="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white">
          Generate &amp; Preview
        </button>
        <button type="button" id="btn-download-xlsx" disabled class="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-xs font-medium text-white">
          Download .xlsx
        </button>
      </div>

      <!-- Streaming Download Progress -->
      <div id="rep-progress" class="hidden bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2">
        <div class="flex justify-between text-xs">
          <span id="rep-prog-label" class="text-sky-300 font-medium">Generating report on server...</span>
          <span id="rep-prog-bytes" class="font-mono text-slate-400">0 KB</span>
        </div>
        <div class="h-1.5 rounded-full bg-slate-800 overflow-hidden">
          <div id="rep-prog-bar" class="h-full bg-sky-500 transition-all duration-150 w-1/3 animate-pulse"></div>
        </div>
      </div>

      <!-- Report Preview Area -->
      <div id="rep-preview" class="space-y-5">
        <div class="p-10 text-center bg-slate-900 border border-slate-800 rounded-2xl text-xs text-slate-400">
          Select an event and click <strong>Generate &amp; Preview</strong> to inspect summary metrics, zone breakdown charts, and download the Excel workbook.
        </div>
      </div>
    </div>
  `;

  function destroyCharts() {
    charts.forEach((c) => c.destroy());
    charts = [];
  }

  // Load authorized events
  const evRes = await apiRequest('/api/v1/events?limit=100');
  if (destroyed) return () => {};
  const allEvents = (evRes.data?.items || []).filter((ev) => canReportEvent(ev, user));
  const selEl = content.querySelector('#rep-event');

  if (!allEvents.length) {
    selEl.innerHTML = `<option value="">No reportable events available</option>`;
    content.querySelector('#btn-load-report').disabled = true;
    return () => {};
  }

  const preselectId = queryParams.get('event_id') || String(allEvents[0].id);
  selEl.innerHTML = allEvents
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
    progLabel.textContent = `Generating .xlsx report (${tz})...`;
    progBytes.textContent = 'Streaming...';
    progBar.style.width = '30%';
    progBar.classList.add('animate-pulse');

    try {
      const resp = await fetch(`/api/v1/events/${eventId}/report.xlsx?tz=${encodeURIComponent(tz)}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      const reqId = resp.headers.get('X-Request-Id') || '';

      if (!resp.ok) {
        let errData = null;
        try {
          errData = await resp.json();
        } catch {
          // Non-JSON error
        }
        progBox.classList.add('hidden');
        const msg = friendlyErrorMessage(resp.status, errData);
        showToast('Report failed', msg, 'err', reqId);
        preview.innerHTML = `<div class="p-6 bg-rose-950/40 border border-rose-800 rounded-xl text-xs text-rose-200">${escapeHtml(msg)}</div>`;
        return;
      }

      // Stream body chunks so large workbooks report live progress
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
      cachedFilename = `event_${eventId}_report_${tz.replace('/', '_')}.xlsx`;
      dlBtn.disabled = false;
      progBox.classList.add('hidden');

      showToast('Report ready', `Downloaded ${(received / 1024).toFixed(1)} KB Excel workbook.`, 'ok', reqId);

      // Parse sheets client-side via SheetJS (skip Order Details when workbook is very large)
      if (typeof window.XLSX === 'undefined') {
        preview.innerHTML = `<div class="p-6 bg-slate-900 border border-slate-800 rounded-xl text-xs text-slate-300">Workbook ready (${(received / 1024).toFixed(1)} KB). Click <strong>Download .xlsx</strong> to open in Excel.</div>`;
        return;
      }

      const buf = await cachedBlob.arrayBuffer();
      // Read Summary and Zone Summary first to inspect order count before parsing Order Details
      const wbSummary = window.XLSX.read(buf, { type: 'array', sheets: ['Summary', 'Zone Summary'] });
      const summaryRows = wbSummary.Sheets.Summary ? window.XLSX.utils.sheet_to_json(wbSummary.Sheets.Summary, { header: 1 }) : [];
      const zoneRows = wbSummary.Sheets['Zone Summary'] ? window.XLSX.utils.sheet_to_json(wbSummary.Sheets['Zone Summary']) : [];

      const summaryMap = new Map();
      for (const row of summaryRows) {
        if (row.length >= 2 && row[0]) summaryMap.set(String(row[0]).trim(), row[1]);
      }

      const totalOrders = Number(summaryMap.get('Total Orders') || summaryMap.get('Paid Orders') || 0);
      const skipDetails = totalOrders > 50000 || received > 15 * 1024 * 1024;
      let orderPreviewRows = [];
      let orderHeaders = [];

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

      renderPreview(summaryRows, zoneRows, orderHeaders, orderPreviewRows, skipDetails, tz);
    } catch (err) {
      progBox.classList.add('hidden');
      showToast('Report error', String(err.message || err), 'err');
    }
  }

  function renderPreview(summaryRows, zoneRows, orderHeaders, orderPreviewRows, skipDetails, tz) {
    const preview = content.querySelector('#rep-preview');
    const kpiItems = summaryRows.filter((r) => r.length >= 2 && r[0] && r[0] !== 'Metric');

    preview.innerHTML = `
      <!-- Header Banner -->
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="text-xs text-slate-400">All timestamps rendered in ${badgeHtml(tz, 'blue')}</div>
        <div class="text-[11px] text-slate-500">Workbook: <span class="font-mono text-slate-300">${escapeHtml(cachedFilename)}</span></div>
      </div>

      <!-- Summary KPI Grid -->
      <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
        ${kpiItems
          .map(([k, v]) => {
            const isMoney = /revenue|fee|subtotal|amount/i.test(String(k));
            const formatted = isMoney && typeof v === 'number' ? formatCurrency(v) : String(v ?? '—');
            return `
              <div class="bg-slate-900 border border-slate-800 rounded-xl p-3.5">
                <div class="text-[10px] uppercase tracking-wider text-slate-400">${escapeHtml(k)}</div>
                <div class="text-base font-mono font-bold text-slate-100 mt-1 truncate" title="${escapeHtml(formatted)}">${escapeHtml(formatted)}</div>
              </div>`;
          })
          .join('')}
      </div>

      <!-- Zone Charts -->
      ${zoneRows.length ? `
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div class="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-2">
            <div class="text-xs font-semibold text-slate-200">Seats by Zone (Sold vs Available)</div>
            <div class="h-52"><canvas id="chart-zone-cap"></canvas></div>
          </div>
          <div class="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-2">
            <div class="text-xs font-semibold text-slate-200">Revenue Share by Zone</div>
            <div class="h-52"><canvas id="chart-zone-rev"></canvas></div>
          </div>
        </div>

        <!-- Zone Summary Table -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
          <div class="px-4 py-3 border-b border-slate-800 text-xs font-semibold text-slate-200">Zone Summary</div>
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs">
              <thead class="bg-slate-950/70 border-b border-slate-800 text-[11px] text-slate-400">
                <tr>${Object.keys(zoneRows[0]).map((h) => `<th class="px-4 py-2.5">${escapeHtml(h)}</th>`).join('')}</tr>
              </thead>
              <tbody class="divide-y divide-slate-800">
                ${zoneRows
                  .map(
                    (r) => `<tr>${Object.entries(r)
                      .map(([k, v]) => {
                        const isMoney = /price|revenue|fee|amount/i.test(k) && typeof v === 'number';
                        return `<td class="px-4 py-2.5 font-mono text-slate-200">${escapeHtml(isMoney ? formatCurrency(v) : v)}</td>`;
                      })
                      .join('')}</tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>` : ''}

      <!-- Order Details Preview -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
        <div class="px-4 py-3 border-b border-slate-800 flex items-center justify-between text-xs">
          <span class="font-semibold text-slate-200">Order Details Preview</span>
          <span class="text-slate-400">${skipDetails ? 'Skipped in browser (>50k rows)' : `Showing first ${orderPreviewRows.length} rows`}</span>
        </div>
        ${skipDetails
          ? `<div class="p-6 text-xs text-amber-200 bg-amber-950/30">This report exceeds 50,000 rows; browser table preview is skipped to protect memory. Click <strong>Download .xlsx</strong> to open the complete dataset.</div>`
          : orderPreviewRows.length
          ? `<div class="overflow-x-auto">
              <table class="w-full text-left text-xs">
                <thead class="bg-slate-950/70 border-b border-slate-800 text-[11px] text-slate-400">
                  <tr>${orderHeaders.map((h) => `<th class="px-3 py-2 whitespace-nowrap">${escapeHtml(h)}</th>`).join('')}</tr>
                </thead>
                <tbody class="divide-y divide-slate-800">
                  ${orderPreviewRows
                    .map((r) => `<tr>${orderHeaders.map((_, i) => `<td class="px-3 py-2 font-mono text-slate-300 whitespace-nowrap">${escapeHtml(r[i] ?? '')}</td>`).join('')}</tr>`)
                    .join('')}
                </tbody>
              </table>
            </div>`
          : `<div class="p-6 text-center text-xs text-slate-500">No paid or pending orders recorded for this event yet.</div>`}
      </div>
    `;

    // Render Chart.js zone visuals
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
              { label: 'Sold', data: soldData, backgroundColor: '#38bdf8' },
              { label: 'Available', data: availData, backgroundColor: '#334155' },
            ],
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { labels: { color: '#94a3b8', font: { size: 11 } } } },
            scales: {
              x: { stacked: true, ticks: { color: '#94a3b8' }, grid: { color: '#1e293b' } },
              y: { stacked: true, beginAtZero: true, ticks: { color: '#94a3b8' }, grid: { color: '#1e293b' } },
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
                backgroundColor: ['#38bdf8', '#34d399', '#fbbf24', '#fb7185', '#a78bfa'],
                borderColor: '#0f172a',
                borderWidth: 2,
              },
            ],
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { position: 'right', labels: { color: '#94a3b8', font: { size: 11 } } } },
          },
        })
      );
    }
  }

  content.querySelector('#btn-load-report').onclick = generateAndPreview;
  content.querySelector('#btn-download-xlsx').onclick = () => {
    if (cachedBlob) downloadBlob(cachedBlob, cachedFilename);
  };

  // Auto-generate when arriving from an event page with ?event_id=
  if (queryParams.get('event_id')) {
    await generateAndPreview();
  }

  return () => {
    destroyed = true;
    destroyCharts();
  };
}
