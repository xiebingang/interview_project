/**
 * Operations Bulk Seat Import Management (#/ops/imports and legacy #/manage/events/:id/import).
 * Supports drag-and-drop CSV/JSON, client validation preview, all_or_nothing / skip_invalid,
 * real-time progress polling, Job ID lookup, and downloadable CSV error report.
 */

import { apiRequest } from '../api.js';
import { canCreateEvents, canManageEvent, getUser, isAdmin } from '../auth.js';
import { iconSvg } from '../icons.js';
import {
  badgeHtml,
  emptyStateHtml,
  renderAccessDenied,
  renderOpsShell,
  showToast,
  skeletonHtml,
  withButtonLoading,
} from '../ui.js';
import { downloadBlob, escapeHtml, shortId, toCsv, unwrapList } from '../utils.js';

const MAX_BYTES = 20 * 1024 * 1024;
const JOBS_STORAGE_KEY = 'ft_ops_import_jobs_v3';

function loadSavedJobs() {
  try {
    return JSON.parse(localStorage.getItem(JOBS_STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
}

function saveJobRecord(job) {
  const list = loadSavedJobs().filter((j) => j.id !== job.id);
  list.unshift({
    id: job.id,
    event_id: job.event_id,
    filename: job.filename,
    mode: job.mode,
    status: job.status,
    success_count: job.success_count,
    error_count: job.error_count,
    at: Date.now(),
  });
  try {
    localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(list.slice(0, 15)));
  } catch {
    // Ignore storage quota errors
  }
}

export async function renderSeatImportPage(eventIdOrQuery = null) {
  const user = getUser();
  if (!canCreateEvents(user)) {
    renderAccessDenied('Only User and Admin accounts can import seat layouts.');
    return () => {};
  }

  let destroyed = false;
  let pollTimer = null;

  const preselectedId =
    typeof eventIdOrQuery === 'number'
      ? eventIdOrQuery
      : eventIdOrQuery instanceof URLSearchParams && eventIdOrQuery.get('event_id')
      ? Number(eventIdOrQuery.get('event_id'))
      : null;

  const content = renderOpsShell({
    activeRoute: '#/ops/imports',
    title: 'Seat Import Jobs',
    description: 'Upload CSV or JSON seat files (up to 20 MB / 100,000 rows), track background ingestion, and export row-level error reports.',
    breadcrumbs: [{ label: 'Operations', href: '#/ops/overview' }, { label: 'Import Jobs' }],
    actionsHtml: `<button type="button" id="btn-dl-sample" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-surface hover:bg-subtle border border-hairline text-xs text-zinc-200">${iconSvg('download', 'w-3.5 h-3.5 text-indigo-400')} <span>Sample CSV</span></button>`,
  });

  content.innerHTML = skeletonHtml(4, 'h-20');

  const evRes = await apiRequest('/api/v1/events?limit=100');
  if (destroyed) return () => {};
  let manageableEvents = (evRes.data?.items || []).filter((e) => canManageEvent(e, user));
  const draftEvents = manageableEvents.filter((e) => e.status === 'DRAFT');

  let activeEvent =
    (preselectedId && manageableEvents.find((e) => e.id === preselectedId)) ||
    draftEvents[0] ||
    manageableEvents[0] ||
    null;

  if (!activeEvent) {
    content.innerHTML = emptyStateHtml({
      icon: 'upload',
      title: 'No draft events available for import',
      description: 'Create a draft event with pricing zones before uploading a seat file.',
      actionHtml: `<a href="#/ops/events?new=1" class="px-3.5 py-1.5 rounded-md bg-indigo-500 text-xs font-medium text-white">Create Draft Event</a>`,
    });
    return () => {};
  }

  let selectedFile = null;
  let importMode = 'all_or_nothing';

  content.innerHTML = `
    <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <!-- Left 8 Cols: Uploader + Active Job Progress & Errors -->
      <div class="lg:col-span-8 space-y-5">
        <div class="bg-surface border border-hairline rounded-lg p-5 space-y-4">
          <!-- Target Event Selector -->
          <div class="space-y-1.5">
            <label for="imp-event-sel" class="block text-xs font-medium text-zinc-300">Target Event (Drafts Only)</label>
            <select id="imp-event-sel" class="w-full bg-canvas border border-hairline rounded-md px-3 py-2 text-xs text-zinc-100">
              ${manageableEvents
                .map(
                  (e) => `<option value="${e.id}" ${e.id === activeEvent.id ? 'selected' : ''}>#${e.id} ${escapeHtml(e.title)} (${e.status}) — Zones: ${e.zones.map((z) => z.code).join(', ')}</option>`
                )
                .join('')}
            </select>
            <div id="imp-published-warn" class="${activeEvent.status === 'DRAFT' ? 'hidden' : ''} p-2.5 rounded-md bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs">
              This event is already <strong>PUBLISHED</strong>. Bulk seat imports are only permitted while an event is in <code>DRAFT</code> status.
            </div>
          </div>

          <!-- Drag & Drop Upload Zone -->
          <div id="drop-zone" class="border border-dashed border-stroke hover:border-indigo-500 rounded-lg p-7 text-center cursor-pointer transition bg-canvas/60">
            <input id="file-input" type="file" accept=".csv,.json" class="hidden" />
            <div class="w-9 h-9 mx-auto rounded-md bg-subtle border border-hairline text-indigo-400 flex items-center justify-center mb-2.5">
              ${iconSvg('upload', 'w-4 h-4')}
            </div>
            <div class="text-xs font-medium text-zinc-200">Drag &amp; drop a CSV or JSON file here, or <span class="text-indigo-400 underline">browse computer</span></div>
            <div class="text-[11px] text-zinc-500 mt-1">Fields: <span class="font-mono text-zinc-300">zone_code, row_label, seat_number</span> &middot; Max 20 MB &middot; Max 100,000 rows</div>
            <div id="valid-zones-note" class="text-[11px] text-zinc-500 mt-1"></div>
          </div>

          <!-- Client-Side File Validation & 10-Row Preview -->
          <div id="file-validation" class="hidden space-y-2.5"></div>

          <!-- Import Mode Selection -->
          <div class="grid sm:grid-cols-2 gap-3 text-xs">
            <label id="card-aon" class="p-3 rounded-md border border-indigo-500/60 bg-indigo-500/5 cursor-pointer transition">
              <div class="flex items-center gap-2 font-medium text-zinc-100">
                <input type="radio" name="imp-mode" value="all_or_nothing" checked />
                <span>all_or_nothing (Default)</span>
              </div>
              <p class="text-zinc-400 mt-1 leading-relaxed">Atomic validation: if any row is malformed or duplicated, zero seats are committed.</p>
            </label>
            <label id="card-skip" class="p-3 rounded-md border border-hairline bg-canvas cursor-pointer transition">
              <div class="flex items-center gap-2 font-medium text-zinc-100">
                <input type="radio" name="imp-mode" value="skip_invalid" />
                <span>skip_invalid</span>
              </div>
              <p class="text-zinc-400 mt-1 leading-relaxed">Insert all valid rows via PostgreSQL COPY and record invalid/duplicate rows in the error report.</p>
            </label>
          </div>

          <button type="button" id="btn-start-import" disabled
            class="w-full py-2 rounded-md bg-indigo-500 hover:bg-indigo-400 disabled:opacity-35 text-xs font-medium text-white transition">
            Start Background Seat Import
          </button>
        </div>

        <!-- Active Job Progress & Results -->
        <section id="job-panel" class="hidden bg-surface border border-hairline rounded-lg p-5 space-y-4 tabular-nums">
          <div id="dup-banner" class="hidden p-3 rounded-md bg-indigo-500/10 border border-indigo-500/30 text-indigo-200 text-xs">
            Identical file content (SHA-256 match) was previously uploaded for this event — displaying the existing job without re-importing.
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div class="text-xs font-semibold text-zinc-100">Job <span id="job-id-label" class="font-mono text-indigo-300 select-all"></span></div>
              <div id="job-meta" class="text-[11px] font-mono text-zinc-500 mt-0.5"></div>
            </div>
            <div id="job-status-pill"></div>
          </div>

          <div class="w-full h-2 bg-canvas rounded-full overflow-hidden border border-hairline">
            <div id="job-bar" class="h-full bg-indigo-500 transition-all duration-200" style="width: 8%"></div>
          </div>

          <div class="grid grid-cols-3 divide-x divide-hairline border border-hairline rounded-md bg-canvas text-center text-xs">
            <div class="p-3"><div class="text-[11px] text-zinc-500">Processed Rows</div><div id="j-proc" class="text-base font-mono font-semibold text-zinc-100 mt-0.5">0</div></div>
            <div class="p-3"><div class="text-[11px] text-zinc-500">Successful</div><div id="j-ok" class="text-base font-mono font-semibold text-emerald-400 mt-0.5">0</div></div>
            <div class="p-3"><div class="text-[11px] text-zinc-500">Failed Rows</div><div id="j-err" class="text-base font-mono font-semibold text-rose-400 mt-0.5">0</div></div>
          </div>

          <div id="job-fatal-msg" class="hidden p-3 rounded-md bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs"></div>

          <div id="errors-section" class="hidden space-y-2.5 pt-1">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-semibold text-rose-300">Validation Error Report</span>
              <button type="button" id="btn-dl-errors" class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-subtle hover:bg-zinc-800 border border-stroke text-xs text-zinc-200">
                ${iconSvg('download', 'w-3.5 h-3.5')} <span>Download Error CSV</span>
              </button>
            </div>
            <div class="overflow-x-auto max-h-64 border border-hairline rounded-md">
              <table class="ops-table w-full text-left text-xs font-mono">
                <thead class="bg-canvas text-zinc-400 sticky top-0 border-b border-hairline">
                  <tr><th class="px-3 py-2 w-20">Row #</th><th class="px-3 py-2">Raw Row</th><th class="px-3 py-2">Failure Reason</th></tr>
                </thead>
                <tbody id="errors-tbody" class="divide-y divide-hairline"></tbody>
              </table>
            </div>
          </div>
        </section>
      </div>

      <!-- Right 4 Cols: Job ID Lookup & Recent Browser Jobs -->
      <aside class="lg:col-span-4 space-y-4">
        <div class="bg-surface border border-hairline rounded-lg p-4 space-y-3">
          <div>
            <h2 class="text-xs font-semibold text-zinc-100">Inspect Job by ID</h2>
            <p class="text-[11px] text-zinc-500 mt-0.5">Query any background import job directly from the backend API.</p>
          </div>
          <form id="job-lookup-form" class="flex gap-1.5">
            <input id="inp-job-id" type="text" placeholder="Paste job UUID..."
              class="flex-1 bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-2.5 py-1.5 font-mono text-xs text-zinc-100" />
            <button type="submit" class="px-3 py-1.5 rounded-md bg-subtle hover:bg-zinc-800 border border-stroke text-xs text-zinc-200">Load</button>
          </form>
        </div>

        <div class="bg-surface border border-hairline rounded-lg p-4 space-y-3">
          <div>
            <h2 class="text-xs font-semibold text-zinc-100">Recent Jobs (This Browser)</h2>
            <p class="text-[11px] text-zinc-500 mt-0.5">Note: Backend exposes per-ID lookup rather than a global job list; jobs started here are indexed locally.</p>
          </div>
          <div id="recent-jobs-list" class="space-y-1.5 text-xs"></div>
        </div>
      </aside>
    </div>
  `;

  function syncZonesLabel() {
    const note = content.querySelector('#valid-zones-note');
    if (note && activeEvent) {
      note.innerHTML = `Configured zones on #${activeEvent.id}: ${activeEvent.zones
        .map((z) => `<span class="font-mono text-indigo-300">${escapeHtml(z.code)}</span>`)
        .join(', ')}`;
    }
    content.querySelector('#imp-published-warn').classList.toggle('hidden', activeEvent?.status === 'DRAFT');
    content.querySelector('#file-input').disabled = activeEvent?.status !== 'DRAFT';
    content.querySelector('#btn-start-import').disabled = !selectedFile || activeEvent?.status !== 'DRAFT';
  }
  syncZonesLabel();

  function renderRecentJobs() {
    const box = content.querySelector('#recent-jobs-list');
    const jobs = loadSavedJobs();
    if (!jobs.length) {
      box.innerHTML = `<div class="py-4 text-center text-zinc-500 text-[11px]">No import jobs recorded in this browser yet.</div>`;
      return;
    }
    box.innerHTML = jobs
      .map((j) => {
        const tone = j.status === 'COMPLETED' ? 'green' : j.status === 'FAILED' || j.status === 'CANCELLED' ? 'red' : 'amber';
        return `
          <button type="button" data-open-job="${escapeHtml(j.id)}"
            class="w-full text-left p-2.5 rounded-md bg-canvas hover:bg-subtle border border-hairline flex items-center justify-between gap-2 transition tabular-nums">
            <div class="min-w-0">
              <div class="font-medium text-zinc-200 truncate">${escapeHtml(j.filename || shortId(j.id))}</div>
              <div class="text-[10px] font-mono text-zinc-500">Event #${j.event_id} &middot; ${escapeHtml(shortId(j.id))}</div>
            </div>
            ${badgeHtml(j.status, tone)}
          </button>`;
      })
      .join('');

    box.querySelectorAll('button[data-open-job]').forEach((btn) => {
      btn.onclick = () => monitorJob(btn.dataset.openJob, false);
    });
  }
  renderRecentJobs();

  // Download zone-matched sample CSV
  content.querySelector('#btn-dl-sample').onclick = () => {
    const zCodes = activeEvent.zones.map((z) => z.code);
    const rows = [];
    for (const zc of zCodes.slice(0, 3)) {
      for (const r of ['A', 'B']) {
        for (let n = 1; n <= 5; n++) rows.push([zc, r, String(n)]);
      }
    }
    downloadBlob(
      new Blob([toCsv(['zone_code', 'row_label', 'seat_number'], rows)], { type: 'text/csv' }),
      `event_${activeEvent.id}_seats_sample.csv`
    );
  };

  content.querySelector('#imp-event-sel').onchange = (e) => {
    const found = manageableEvents.find((x) => x.id === Number(e.target.value));
    if (found) {
      activeEvent = found;
      selectedFile = null;
      content.querySelector('#file-validation').classList.add('hidden');
      syncZonesLabel();
    }
  };

  content.querySelectorAll('input[name="imp-mode"]').forEach((radio) => {
    radio.onchange = () => {
      importMode = radio.value;
      const aon = importMode === 'all_or_nothing';
      content.querySelector('#card-aon').className = `p-3 rounded-md border cursor-pointer transition ${
        aon ? 'border-indigo-500/60 bg-indigo-500/5' : 'border-hairline bg-canvas'
      }`;
      content.querySelector('#card-skip').className = `p-3 rounded-md border cursor-pointer transition ${
        !aon ? 'border-indigo-500/60 bg-indigo-500/5' : 'border-hairline bg-canvas'
      }`;
    };
  });

  // Client-side file validation & preview
  const dropZone = content.querySelector('#drop-zone');
  const fileInput = content.querySelector('#file-input');
  const valBox = content.querySelector('#file-validation');
  const startBtn = content.querySelector('#btn-start-import');

  async function handleFile(file) {
    selectedFile = null;
    startBtn.disabled = true;
    valBox.classList.remove('hidden');
    if (!file) return;

    const ext = file.name.toLowerCase().slice(file.name.lastIndexOf('.'));
    if (ext !== '.csv' && ext !== '.json') {
      valBox.innerHTML = `<div class="p-3 rounded-md bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs">Invalid file extension (${escapeHtml(ext)}). Upload a .csv or .json file.</div>`;
      return;
    }
    if (file.size > MAX_BYTES) {
      valBox.innerHTML = `<div class="p-3 rounded-md bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs">File size ${(file.size / 1048576).toFixed(1)} MB exceeds the 20 MB maximum.</div>`;
      return;
    }

    const validZones = new Set(activeEvent.zones.map((z) => z.code));
    const headText = await file.slice(0, 16384).text();
    let previewRows = [];

    try {
      if (ext === '.csv') {
        const lines = headText.split(/\r?\n/).filter((l) => l.trim().length > 0);
        if (!lines.length) throw new Error('File is empty.');
        const header = lines[0].split(',').map((h) => h.trim());
        if (header[0] !== 'zone_code' || header[1] !== 'row_label' || header[2] !== 'seat_number') {
          throw new Error('CSV header must be: zone_code,row_label,seat_number');
        }
        previewRows = lines.slice(1, 7).map((ln) => {
          const [zone_code = '', row_label = '', seat_number = ''] = ln.split(',').map((c) => c.trim());
          return { zone_code, row_label, seat_number };
        });
      } else {
        // Only full-parse small JSON files for preview
        if (file.size < 2 * 1024 * 1024) {
          const parsed = JSON.parse(await file.text());
          const arr = Array.isArray(parsed) ? parsed : parsed.seats;
          if (!Array.isArray(arr)) throw new Error('JSON must be an array of {zone_code, row_label, seat_number}.');
          previewRows = arr.slice(0, 6);
        }
      }
    } catch (err) {
      valBox.innerHTML = `<div class="p-3 rounded-md bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs">${escapeHtml(err.message || String(err))}</div>`;
      return;
    }

    selectedFile = file;
    startBtn.disabled = activeEvent.status !== 'DRAFT';
    const badZones = previewRows.filter((r) => r.zone_code && !validZones.has(r.zone_code));

    valBox.innerHTML = `
      <div class="p-3 rounded-md bg-canvas border border-hairline space-y-2 text-xs tabular-nums">
        <div class="flex items-center justify-between">
          <span class="font-medium text-zinc-200">${escapeHtml(file.name)} (${(file.size / 1024).toFixed(1)} KB)</span>
          ${badgeHtml('Validated', 'green')}
        </div>
        ${badZones.length ? `<div class="text-amber-300 text-[11px]">Warning: preview contains zone code "${escapeHtml(badZones[0].zone_code)}" not configured on Event #${activeEvent.id}.</div>` : ''}
        ${previewRows.length ? `
          <div class="font-mono text-[11px] text-zinc-400">
            Preview (${previewRows.length} rows): ${previewRows.map((r) => `${escapeHtml(r.zone_code)}/${escapeHtml(r.row_label)}-${escapeHtml(r.seat_number)}`).join(', ')}
          </div>` : ''}
      </div>`;
  }

  dropZone.onclick = () => {
    if (!fileInput.disabled) fileInput.click();
  };
  fileInput.onchange = () => handleFile(fileInput.files?.[0]);
  dropZone.ondragover = (e) => {
    e.preventDefault();
    dropZone.classList.add('border-indigo-500');
  };
  dropZone.ondragleave = () => dropZone.classList.remove('border-indigo-500');
  dropZone.ondrop = (e) => {
    e.preventDefault();
    dropZone.classList.remove('border-indigo-500');
    if (activeEvent.status === 'DRAFT' && e.dataTransfer?.files?.[0]) {
      handleFile(e.dataTransfer.files[0]);
    }
  };

  /** Start upload and begin real-time job polling. */
  startBtn.onclick = async () => {
    if (!selectedFile || !activeEvent) return;
    await withButtonLoading(startBtn, 'Uploading file...', async () => {
      const fd = new FormData();
      fd.append('file', selectedFile);
      fd.append('mode', importMode);

      const res = await apiRequest(`/api/v1/events/${activeEvent.id}/seats/import?mode=${encodeURIComponent(importMode)}`, {
        method: 'POST',
        body: fd,
      });
      if (!res.ok) {
        showToast('Import rejected', res.errorMessage, 'err', res.reqId);
        return;
      }
      const isDuplicate = res.status === 200;
      saveJobRecord(res.data);
      renderRecentJobs();
      showToast(
        isDuplicate ? 'Existing job returned' : 'Import job started',
        `Job ${shortId(res.data.id)}`,
        isDuplicate ? 'info' : 'ok',
        res.reqId
      );
      await monitorJob(res.data.id, isDuplicate);
    });
  };

  content.querySelector('#job-lookup-form').onsubmit = (e) => {
    e.preventDefault();
    const id = content.querySelector('#inp-job-id').value.trim();
    if (id) monitorJob(id, false);
  };

  /** Poll GET /api/v1/import-jobs/:id until terminal state, then load /errors if error_count > 0. */
  async function monitorJob(jobId, isDuplicateReuse = false) {
    clearTimeout(pollTimer);
    const panel = content.querySelector('#job-panel');
    panel.classList.remove('hidden');
    content.querySelector('#dup-banner').classList.toggle('hidden', !isDuplicateReuse);
    content.querySelector('#errors-section').classList.add('hidden');
    content.querySelector('#job-fatal-msg').classList.add('hidden');

    const startedAt = Date.now();

    async function tick() {
      if (destroyed) return;
      const res = await apiRequest(`/api/v1/import-jobs/${encodeURIComponent(jobId)}`);
      if (!res.ok) {
        showToast('Could not load job', res.errorMessage, 'err', res.reqId);
        return;
      }
      const job = res.data;
      saveJobRecord(job);
      renderRecentJobs();

      content.querySelector('#job-id-label').textContent = job.id;
      const elapsedSec = ((Date.now() - new Date(job.created_at || startedAt).getTime()) / 1000).toFixed(1);
      content.querySelector('#job-meta').textContent = `Event #${job.event_id} · ${job.filename} · mode=${job.mode} · ${elapsedSec}s`;

      const tone =
        job.status === 'COMPLETED'
          ? 'green'
          : job.status === 'FAILED' || job.status === 'CANCELLED'
          ? 'red'
          : 'amber';
      content.querySelector('#job-status-pill').innerHTML = badgeHtml(job.status, tone, job.status === 'PROCESSING');

      const total = Math.max(1, job.total_rows || job.processed_rows || 1);
      const pct = job.status === 'COMPLETED' ? 100 : Math.min(98, Math.max(8, Math.round(((job.processed_rows || 0) / total) * 100)));
      content.querySelector('#job-bar').style.width = `${pct}%`;

      content.querySelector('#j-proc').textContent = `${(job.processed_rows || 0).toLocaleString()} / ${(job.total_rows || 0).toLocaleString()}`;
      content.querySelector('#j-ok').textContent = (job.success_count || 0).toLocaleString();
      content.querySelector('#j-err').textContent = (job.error_count || 0).toLocaleString();

      if (job.error_message) {
        const fatal = content.querySelector('#job-fatal-msg');
        fatal.textContent = job.error_message;
        fatal.classList.remove('hidden');
      }

      if (job.status === 'PENDING' || job.status === 'PROCESSING') {
        pollTimer = setTimeout(tick, 450);
      } else if ((job.error_count || 0) > 0) {
        await loadJobErrors(job.id);
      }
    }

    await tick();
  }

  async function loadJobErrors(jobId) {
    const res = await apiRequest(`/api/v1/import-jobs/${encodeURIComponent(jobId)}/errors?limit=500`);
    if (destroyed || !res.ok) return;
    const errors = unwrapList(res.data);
    if (!errors.length) return;

    const sec = content.querySelector('#errors-section');
    sec.classList.remove('hidden');
    content.querySelector('#errors-tbody').innerHTML = errors
      .map(
        (e) => `<tr class="hover:bg-subtle/40">
          <td class="px-3 py-1.5 text-zinc-400">${e.row_number}</td>
          <td class="px-3 py-1.5 text-zinc-300 max-w-[240px] truncate" title="${escapeHtml(e.raw_data)}">${escapeHtml(e.raw_data)}</td>
          <td class="px-3 py-1.5 text-rose-300 font-sans">${escapeHtml(e.reason)}</td>
        </tr>`
      )
      .join('');

    content.querySelector('#btn-dl-errors').onclick = () => {
      const csv = toCsv(
        ['row_number', 'raw_data', 'reason'],
        errors.map((e) => [e.row_number, e.raw_data, e.reason])
      );
      downloadBlob(new Blob([csv], { type: 'text/csv' }), `import_job_${shortId(jobId)}_errors.csv`);
    };
  }

  return () => {
    destroyed = true;
    clearTimeout(pollTimer);
  };
}
