/** Dedicated Bulk Seat Import page (#/manage/events/:id/import): drag-drop, preview, progress, error CSV. */

import { apiRequest } from '../api.js';
import { canManageEvent, getUser } from '../auth.js';
import { badgeHtml, renderAccessDenied, renderAppShell, showToast, withButtonLoading } from '../ui.js';
import { downloadBlob, escapeHtml, toCsv } from '../utils.js';

const MAX_BYTES = 20 * 1024 * 1024;
const JOBS_STORAGE_PREFIX = 'ft_import_jobs_ev_';

function loadBrowserJobs(eventId) {
  try {
    return JSON.parse(localStorage.getItem(`${JOBS_STORAGE_PREFIX}${eventId}`) || '[]');
  } catch {
    return [];
  }
}

function saveBrowserJob(eventId, job) {
  const list = loadBrowserJobs(eventId).filter((j) => j.id !== job.id);
  list.unshift({ id: job.id, filename: job.filename, mode: job.mode, status: job.status, at: Date.now() });
  localStorage.setItem(`${JOBS_STORAGE_PREFIX}${eventId}`, JSON.stringify(list.slice(0, 10)));
}

export async function renderSeatImportPage(eventId) {
  const user = getUser();
  const evRes = await apiRequest(`/api/v1/events/${eventId}`);
  if (evRes.status === 403) {
    renderAccessDenied('You do not have permission to import seats for this event.');
    return () => {};
  }
  if (!evRes.ok) {
    showToast('Event Not Found', evRes.errorMessage, 'err', evRes.reqId);
    location.hash = '#/manage/events';
    return () => {};
  }
  const ev = evRes.data;
  if (!canManageEvent(ev, user)) {
    renderAccessDenied('Only the event owner or an Admin can import seats.');
    return () => {};
  }

  const validZones = new Set(ev.zones.map((z) => z.code));
  const content = renderAppShell({
    activeRoute: '#/manage/events',
    title: `Import Seats — ${ev.title}`,
    description: 'Upload CSV or JSON seat layouts (max 20 MB, 100,000 rows). Background processing with row-level error reporting.',
    breadcrumbs: [
      { label: 'My Events', href: '#/manage/events' },
      { label: `#${ev.id} ${ev.title}`, href: `#/events/${ev.id}` },
      { label: 'Seat Import' },
    ],
    actionsHtml: `<button type="button" id="btn-dl-sample" class="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-sky-300 border border-slate-700">Download Sample CSV</button>`,
  });

  let selectedFile = null;
  let importMode = 'all_or_nothing';
  let pollCancelled = false;

  content.innerHTML = `
    <div class="grid lg:grid-cols-3 gap-6">
      <div class="lg:col-span-2 space-y-6">
        ${
          ev.status !== 'DRAFT'
            ? `<div class="p-4 rounded-xl bg-amber-950/60 border border-amber-800 text-amber-200 text-xs">
                <b>Event Already Published:</b> Seat imports are only allowed while an event is in <span class="font-mono">DRAFT</span> status.
              </div>`
            : ''
        }

        <!-- Step 1: Upload & Mode -->
        <section class="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-5">
          <div id="drop-zone" class="border-2 border-dashed border-slate-700 hover:border-sky-500 rounded-xl p-8 text-center cursor-pointer transition bg-slate-950/60">
            <input id="file-input" type="file" accept=".csv,.json" class="hidden" ${ev.status !== 'DRAFT' ? 'disabled' : ''} />
            <div class="text-2xl mb-2">📂</div>
            <div class="text-sm font-medium text-slate-200">Drag &amp; drop a CSV or JSON file here, or <span class="text-sky-400 underline">browse</span></div>
            <div class="text-xs text-slate-400 mt-1">Required columns: <span class="font-mono text-slate-300">zone_code, row_label, seat_number</span> · Max 20 MB · Max 100,000 rows</div>
            <div class="text-[11px] text-slate-500 mt-2">Valid zones for this event: ${ev.zones.map((z) => `<span class="font-mono text-sky-300">${escapeHtml(z.code)}</span>`).join(', ')}</div>
          </div>

          <div id="file-validation" class="hidden space-y-3"></div>

          <!-- Import Mode Radio Cards -->
          <div class="grid sm:grid-cols-2 gap-3 text-xs">
            <label class="p-3.5 rounded-xl border cursor-pointer transition bg-slate-950 border-sky-600" id="card-aon">
              <div class="flex items-center gap-2 font-semibold text-slate-100">
                <input type="radio" name="imp-mode" value="all_or_nothing" checked />
                <span>All or nothing (Recommended)</span>
              </div>
              <p class="text-slate-400 mt-1">If any row is invalid or duplicated, zero seats are imported and a full row-by-row error report is produced.</p>
            </label>
            <label class="p-3.5 rounded-xl border cursor-pointer transition bg-slate-950 border-slate-800" id="card-skip">
              <div class="flex items-center gap-2 font-semibold text-slate-100">
                <input type="radio" name="imp-mode" value="skip_invalid" />
                <span>Skip invalid rows</span>
              </div>
              <p class="text-slate-400 mt-1">Valid seats are inserted immediately while invalid or duplicate rows are logged to the error report.</p>
            </label>
          </div>

          <button type="button" id="btn-start-import" disabled class="w-full py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-sm font-semibold text-white transition">
            Start Background Import
          </button>
        </section>

        <!-- Step 2 & 3: Progress & Results -->
        <section id="job-panel" class="hidden bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
          <div id="dup-banner" class="hidden p-3 rounded-xl bg-sky-950/60 border border-sky-800 text-sky-200 text-xs">
            This exact file content (SHA-256) was already uploaded — showing the existing import job without re-importing.
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div class="text-sm font-semibold text-slate-100">Import Job <span id="job-id-label" class="font-mono text-sky-400"></span></div>
              <div id="job-elapsed" class="text-[11px] font-mono text-slate-400 mt-0.5"></div>
            </div>
            <div id="job-status-pill"></div>
          </div>

          <div class="w-full h-3 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
            <div id="job-bar" class="h-full bg-sky-500 transition-all duration-300" style="width: 10%"></div>
          </div>

          <div class="grid grid-cols-3 gap-3 text-center text-xs font-mono">
            <div class="p-3 rounded-xl bg-slate-950 border border-slate-800"><div class="text-slate-400">Processed</div><div id="j-proc" class="text-lg font-bold text-slate-100 mt-0.5">0</div></div>
            <div class="p-3 rounded-xl bg-slate-950 border border-emerald-900/60"><div class="text-emerald-400">Imported</div><div id="j-ok" class="text-lg font-bold text-emerald-300 mt-0.5">0</div></div>
            <div class="p-3 rounded-xl bg-slate-950 border border-rose-900/60"><div class="text-rose-400">Errors</div><div id="j-err" class="text-lg font-bold text-rose-300 mt-0.5">0</div></div>
          </div>

          <div id="errors-section" class="hidden space-y-3 pt-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="text-xs font-semibold text-rose-300">Row-Level Error Report</h3>
              <button type="button" id="btn-dl-errors" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-sky-300">Download Error CSV</button>
            </div>
            <div class="overflow-x-auto max-h-64 border border-slate-800 rounded-xl">
              <table class="w-full text-left text-xs font-mono">
                <thead class="bg-slate-950 text-slate-400 sticky top-0">
                  <tr><th class="px-3 py-2">Row #</th><th class="px-3 py-2">Raw Data</th><th class="px-3 py-2">Reason</th></tr>
                </thead>
                <tbody id="errors-tbody" class="divide-y divide-slate-800 bg-slate-950/50"></tbody>
              </table>
            </div>
          </div>
        </section>
      </div>

      <!-- Sidebar: Recent Browser Jobs -->
      <aside class="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3 h-fit">
        <div>
          <h2 class="text-sm font-semibold text-slate-100">Recent Imports</h2>
          <p class="text-[11px] text-slate-500 mt-0.5">Jobs started from this browser for Event #${ev.id}.</p>
        </div>
        <div id="recent-jobs-list" class="space-y-2 text-xs"></div>
      </aside>
    </div>
  `;

  document.getElementById('btn-dl-sample').onclick = () => {
    const zCode = ev.zones[0]?.code || 'VIP';
    const rows = [];
    for (const r of ['A', 'B', 'C']) {
      for (let n = 1; n <= 5; n++) rows.push([zCode, r, String(n)]);
    }
    downloadBlob(new Blob([toCsv(['zone_code', 'row_label', 'seat_number'], rows)], { type: 'text/csv' }), `event_${ev.id}_sample_seats.csv`);
  };

  content.querySelectorAll('input[name="imp-mode"]').forEach((radio) => {
    radio.onchange = () => {
      importMode = radio.value;
      content.querySelector('#card-aon').classList.toggle('border-sky-600', importMode === 'all_or_nothing');
      content.querySelector('#card-aon').classList.toggle('border-slate-800', importMode !== 'all_or_nothing');
      content.querySelector('#card-skip').classList.toggle('border-sky-600', importMode === 'skip_invalid');
      content.querySelector('#card-skip').classList.toggle('border-slate-800', importMode !== 'skip_invalid');
    };
  });

  const dropZone = content.querySelector('#drop-zone');
  const fileInput = content.querySelector('#file-input');
  const startBtn = content.querySelector('#btn-start-import');
  const valBox = content.querySelector('#file-validation');

  async function handleFileSelect(file) {
    selectedFile = null;
    startBtn.disabled = true;
    valBox.classList.remove('hidden');
    if (!file) return;

    const ext = file.name.toLowerCase().slice(file.name.lastIndexOf('.'));
    if (ext !== '.csv' && ext !== '.json') {
      valBox.innerHTML = `<div class="p-3 rounded-xl bg-rose-950/70 border border-rose-800 text-rose-200 text-xs">Unsupported file format. Please select a .csv or .json file.</div>`;
      return;
    }
    if (file.size > MAX_BYTES) {
      valBox.innerHTML = `<div class="p-3 rounded-xl bg-rose-950/70 border border-rose-800 text-rose-200 text-xs">File is ${(file.size / 1048576).toFixed(1)} MB — exceeds the 20 MB limit.</div>`;
      return;
    }

    // Preview first 10 rows client-side and flag unrecognized zone_codes
    const sliceText = await file.slice(0, 16384).text();
    let previewRows = [];
    let headerWarning = '';
    if (ext === '.csv') {
      const lines = sliceText.split(/\r?\n/).filter(Boolean);
      const header = (lines[0] || '').toLowerCase();
      if (!header.includes('zone_code') || !header.includes('row_label') || !header.includes('seat_number')) {
        headerWarning = 'CSV header should contain: zone_code, row_label, seat_number.';
      }
      previewRows = lines.slice(1, 11).map((l) => l.split(',').map((s) => s.trim()));
    } else {
      try {
        const parsed = JSON.parse(await file.text());
        if (Array.isArray(parsed)) {
          previewRows = parsed.slice(0, 10).map((r) => [r.zone_code, r.row_label, r.seat_number]);
        }
      } catch {
        headerWarning = 'Unable to parse JSON preview; server will validate on upload.';
      }
    }

    selectedFile = file;
    startBtn.disabled = ev.status !== 'DRAFT';
    valBox.innerHTML = `
      <div class="p-3.5 rounded-xl bg-slate-950 border border-slate-800 space-y-2 text-xs">
        <div class="flex items-center justify-between">
          <span class="font-medium text-slate-200">✓ ${escapeHtml(file.name)} (${(file.size / 1024).toFixed(1)} KB)</span>
          <span class="text-slate-400">Preview (first ${previewRows.length} rows)</span>
        </div>
        ${headerWarning ? `<div class="text-amber-300">⚠ ${escapeHtml(headerWarning)}</div>` : ''}
        ${
          previewRows.length
            ? `<div class="overflow-x-auto max-h-36 border border-slate-800 rounded-lg">
                <table class="w-full text-left font-mono text-[11px]">
                  <thead class="bg-slate-900 text-slate-400"><tr><th class="px-2 py-1">zone_code</th><th class="px-2 py-1">row_label</th><th class="px-2 py-1">seat_number</th></tr></thead>
                  <tbody class="divide-y divide-slate-800">
                    ${previewRows
                      .map((r) => {
                        const badZone = r[0] && !validZones.has(r[0]);
                        return `<tr class="${badZone ? 'bg-amber-950/40 text-amber-200' : ''}">
                          <td class="px-2 py-1">${escapeHtml(r[0] || '')} ${badZone ? '(unknown zone)' : ''}</td>
                          <td class="px-2 py-1">${escapeHtml(r[1] || '')}</td>
                          <td class="px-2 py-1">${escapeHtml(r[2] || '')}</td>
                        </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>`
            : ''
        }
      </div>`;
  }

  dropZone.onclick = () => fileInput.click();
  fileInput.onchange = () => handleFileSelect(fileInput.files[0]);
  dropZone.ondragover = (e) => {
    e.preventDefault();
    dropZone.classList.add('border-sky-500');
  };
  dropZone.ondragleave = () => dropZone.classList.remove('border-sky-500');
  dropZone.ondrop = (e) => {
    e.preventDefault();
    dropZone.classList.remove('border-sky-500');
    handleFileSelect(e.dataTransfer.files[0]);
  };

  async function inspectJob(jobId, isDuplicate = false) {
    const panel = content.querySelector('#job-panel');
    panel.classList.remove('hidden');
    content.querySelector('#dup-banner').classList.toggle('hidden', !isDuplicate);
    content.querySelector('#job-id-label').textContent = jobId.slice(0, 12);
    content.querySelector('#errors-section').classList.add('hidden');
    const startedAt = Date.now();

    while (!pollCancelled) {
      const res = await apiRequest(`/api/v1/import-jobs/${jobId}`);
      if (!res.ok) break;
      const job = res.data;
      saveBrowserJob(ev.id, job);
      renderRecentJobs();

      const tone = job.status === 'COMPLETED' ? 'green' : job.status === 'FAILED' || job.status === 'CANCELLED' ? 'red' : 'blue';
      content.querySelector('#job-status-pill').innerHTML = badgeHtml(job.status, tone);
      content.querySelector('#j-proc').textContent = `${job.processed_rows.toLocaleString()} / ${job.total_rows.toLocaleString()}`;
      content.querySelector('#j-ok').textContent = job.success_count.toLocaleString();
      content.querySelector('#j-err').textContent = job.error_count.toLocaleString();
      content.querySelector('#job-elapsed').textContent = `Elapsed: ${((Date.now() - startedAt) / 1000).toFixed(1)}s · Mode: ${job.mode}`;

      const terminal = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(job.status);
      const pct = terminal ? 100 : job.total_rows > 0 ? Math.max(15, Math.round((job.processed_rows / job.total_rows) * 100)) : 25;
      const bar = content.querySelector('#job-bar');
      bar.style.width = `${pct}%`;
      bar.className = `h-full transition-all duration-300 ${tone === 'green' ? 'bg-emerald-500' : tone === 'red' ? 'bg-rose-500' : 'bg-sky-500'}`;

      if (terminal) {
        if (job.error_count > 0) await loadErrorReport(jobId, job.error_count);
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async function loadErrorReport(jobId, totalErrors) {
    const errSec = content.querySelector('#errors-section');
    const tbody = content.querySelector('#errors-tbody');
    const res = await apiRequest(`/api/v1/import-jobs/${jobId}/errors?offset=0&limit=100`);
    if (!res.ok) return;
    errSec.classList.remove('hidden');
    tbody.innerHTML = res.data
      .map(
        (e) => `<tr><td class="px-3 py-1.5 text-amber-300">${e.row_number}</td><td class="px-3 py-1.5 text-slate-300">${escapeHtml(e.raw_data)}</td><td class="px-3 py-1.5 text-rose-300">${escapeHtml(e.reason)}</td></tr>`
      )
      .join('');

    content.querySelector('#btn-dl-errors').onclick = async (e) => {
      await withButtonLoading(e.target, 'Building CSV...', async () => {
        const all = [];
        for (let offset = 0; offset < Math.min(totalErrors, 50000); offset += 500) {
          const page = await apiRequest(`/api/v1/import-jobs/${jobId}/errors?offset=${offset}&limit=500`);
          if (!page.ok || !page.data.length) break;
          all.push(...page.data);
        }
        const csv = toCsv(
          ['row_number', 'raw_data', 'reason'],
          all.map((r) => [r.row_number, r.raw_data, r.reason])
        );
        downloadBlob(new Blob([csv], { type: 'text/csv' }), `import_errors_${jobId.slice(0, 8)}.csv`);
      });
    };
  }

  function renderRecentJobs() {
    const list = loadBrowserJobs(ev.id);
    const box = content.querySelector('#recent-jobs-list');
    if (!list.length) {
      box.innerHTML = `<div class="text-slate-500">No imports started from this browser yet.</div>`;
      return;
    }
    box.innerHTML = list
      .map(
        (j) => `<button type="button" data-jid="${escapeHtml(j.id)}" class="w-full text-left p-2.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 space-y-1">
          <div class="flex items-center justify-between"><span class="font-medium text-slate-200 truncate">${escapeHtml(j.filename)}</span>${badgeHtml(j.status, j.status === 'COMPLETED' ? 'green' : j.status === 'FAILED' ? 'red' : 'blue')}</div>
          <div class="text-[10px] font-mono text-slate-500">${escapeHtml(j.id.slice(0, 12))} · ${escapeHtml(j.mode)}</div>
        </button>`
      )
      .join('');
    box.querySelectorAll('button[data-jid]').forEach((b) => {
      b.onclick = () => inspectJob(b.dataset.jid, false);
    });
  }

  startBtn.onclick = async () => {
    if (!selectedFile) return;
    await withButtonLoading(startBtn, 'Uploading...', async () => {
      const fd = new FormData();
      fd.append('file', selectedFile);
      fd.append('mode', importMode);
      const res = await apiRequest(`/api/v1/events/${ev.id}/seats/import`, { method: 'POST', body: fd });
      if (!res.ok) return showToast('Import Upload Failed', res.errorMessage, 'err', res.reqId);
      const dup = res.status === 200;
      showToast(dup ? 'Duplicate File Detected (200)' : 'Import Started (202)', res.data.filename, dup ? 'info' : 'ok', res.reqId);
      await inspectJob(res.data.id, dup);
    });
  };

  renderRecentJobs();
  return () => {
    pollCancelled = true;
  };
}
