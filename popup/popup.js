/**
 * LLPE - Popup Controller
 * -----------------------------------------------
 * Talks to the SERVICE WORKER (not the content script).
 *
 * Message flow:
 *   Popup --> Service Worker --> Content Script
 *
 * The popup polls GET_STATUS every 800 ms while open so
 * live counters, progress, and button states stay in sync
 * even when the service worker routes through storage.
 *
 * Namespace: none (popup page scripts are isolated).
 */

'use strict';

const $ = (id) => document.getElementById(id);

/** Send a message to the service worker and normalize the reply. */
async function sendToWorker(message) {
  try {
    const response = await chrome.runtime.sendMessage(message);
    return response || { ok: false, error: 'No response from service worker' };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

/** Read current settings from the inputs (clamped to valid ranges). */
function readSettings() {
  const limitEl = $('scroll-limit');
  const delayEl = $('scroll-delay');

  const rawLimit = Number(limitEl.value);
  const rawDelay = Number(delayEl.value);

  const scrollLimit = Number.isFinite(rawLimit)
    ? Math.min(1000, Math.max(1, Math.round(rawLimit)))
    : 100;

  const scrollDelay = Number.isFinite(rawDelay)
    ? Math.min(10000, Math.max(500, Math.round(rawDelay)))
    : 2000;

  limitEl.value = String(scrollLimit);
  delayEl.value = String(scrollDelay);

  const ocrEl = $('ocr-images');
  const capEl = $('daily-cap');
  const rawCap = Number(capEl ? capEl.value : 0);
  const dailyCap = Number.isFinite(rawCap) ? Math.min(100, Math.max(0, Math.round(rawCap))) : 0;
  if (capEl) {capEl.value = String(dailyCap);}
  return { scrollLimit, scrollDelay, ocrImages: !!(ocrEl && ocrEl.checked), dailyCap };
}

/** Populate inputs from persisted settings. */
function applySettings(settings) {
  if (!settings) {return;}
  if (settings.scrollLimit) {$('scroll-limit').value = String(settings.scrollLimit);}
  if (settings.scrollDelay) {$('scroll-delay').value = String(settings.scrollDelay);}
  const ocrEl = $('ocr-images');
  if (ocrEl) {ocrEl.checked = !!settings.ocrImages;}
  const capEl = $('daily-cap');
  if (capEl && typeof settings.dailyCap === 'number') {capEl.value = String(settings.dailyCap);}
}

/** Render a status payload into the popup UI. */
function renderStatus(status) {
  if (!status) {return;}

  const badge = $('status-badge');
  badge.dataset.status = status.status || 'IDLE';
  badge.textContent = (status.status || 'IDLE').toLowerCase();

  $('stat-found').textContent = formatNumber(status.postsFound || 0);
  $('stat-processed').textContent = formatNumber(status.postsProcessed || 0);
  $('stat-unique').textContent = formatNumber(status.uniqueRecords || 0);
  $('stat-emails').textContent = formatNumber(status.emailsFound || 0);

  // Progress: scroll steps taken vs configured limit (real scan progress).
  // Falls back to processed/found for older stored states.
  const scrollLimit = Number(status.scrollLimit || 0);
  const scrollCount = Number(status.scrollCount || 0);
  const scanState = status.status || 'IDLE';
  let pct;
  if (scanState === 'COMPLETED') {
    pct = 100;
  } else if (scrollLimit > 0) {
    pct = Math.round((Math.min(scrollCount, scrollLimit) / scrollLimit) * 100);
  } else {
    const denominator = Math.max(1, status.postsFound || status.postsProcessed || 1);
    const numerator = Math.min(denominator, status.postsProcessed || 0);
    pct = Math.round((numerator / denominator) * 100);
  }

  const fill = $('progress-fill');
  fill.style.width = `${pct}%`;

  const label = progressLabel(status.status || 'IDLE', pct);
  $('progress-label').textContent = label;
  $('progress-pct').textContent = `${pct}%`;

  // Last author processed.
  const authorEl = $('last-author');
  const authorName = status.currentAuthor || '';
  if (authorName) {
    authorEl.hidden = false;
    $('last-author-name').textContent = authorName;
  } else {
    authorEl.hidden = true;
  }

  // Error box.
  const errorBox = $('error-box');
  const error = status.error || '';
  if (error) {
    errorBox.textContent = error;
    errorBox.hidden = false;
  } else {
    errorBox.hidden = true;
  }

  updateButtons(status.status || 'IDLE');
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString();
}

function progressLabel(status, pct) {
  switch (status) {
    case 'RUNNING':
      return 'Extracting…';
    case 'PAUSED':
      return 'Paused';
    case 'STOPPED':
      return 'Stopped by user';
    case 'COMPLETED':
      return 'Extraction complete';
    case 'ERROR':
      return 'Error';
    default:
      return pct > 0 ? 'Ready' : 'Ready';
  }
}

/** Enable/disable controls based on scanner state. */
function updateButtons(status) {
  const running = status === 'RUNNING';
  const paused = status === 'PAUSED';
  const active = running || paused;

  $('btn-start').disabled = active;
  $('btn-pause').disabled = !running;
  $('btn-resume').disabled = !paused;
  $('btn-stop').disabled = !active;

  $('scroll-limit').disabled = active;
  $('scroll-delay').disabled = active;

  $('btn-export-csv').disabled = false;
  $('btn-export-json').disabled = false;
  $('btn-export-html').disabled = false;
}

/** Poll service worker for current status. */
async function pollStatus() {
  const response = await sendToWorker({ type: 'GET_STATUS' });
  if (response.ok || response.status) {
    renderStatus(response);
  }
  // Refresh analytics (cached, max every 2s).
  refreshAnalytics();
}

/* ================================================================== */
/* CLEAN EMAIL LIST console                                            */
/* ------------------------------------------------------------------  */
/* Storage owns the truth (emails are derived from the stored results  */
/* cache in the service worker). The popup keeps only a view of that   */
/* list and re-fetches on init + whenever the results version key      */
/* changes in chrome.storage.local (fired on every append/clear), so   */
/* new emails show up live during a scan without extra polling.        */
/* ================================================================== */

// Mirrors Storage.VERSION_KEY in utils/storage.js.
const RESULTS_VERSION_KEY = 'llpe_results_version_v30';
const EMAIL_COLLAPSE_KEY = 'llpe_email_console_collapsed';

const emailConsole = {
  all: [],          // master unique, clean, first-seen-ordered list
  query: '',        // current search filter (view-only)
  inFlight: null    // guard against overlapping GET_EMAILS requests
};

function sameEmailList(a, b) {
  if (a.length !== b.length) {return false;}
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {return false;}
  }
  return true;
}

/** Filtered view - never mutates the master list. */
function getFilteredEmails() {
  const q = emailConsole.query.trim().toLowerCase();
  if (!q) {return emailConsole.all;}
  return emailConsole.all.filter((email) => email.includes(q));
}

/** Repaint the console from state. Cheap: textarea value only changes when the text differs. */
function renderEmails() {
  const total = emailConsole.all.length;
  const filtered = getFilteredEmails();
  const query = emailConsole.query.trim();

  const textarea = $('email-list');
  const nextText = filtered.join('\n');
  const scrollTop = textarea.scrollTop;
  if (textarea.value !== nextText) {
    // Replacing the value collapses the selection; restore scroll so the
    // user is not yanked to the top on every incoming email.
    textarea.value = nextText;
    textarea.scrollTop = Math.min(scrollTop, textarea.scrollHeight);
  }

  $('email-console-wrap').classList.toggle('has-items', total > 0);
  // Empty state carries its own message; hide the redundant "0 unique emails" row.
  $('email-meta-row').hidden = total === 0;
  $('email-count-pill').textContent = formatNumber(total);
  $('email-unique-label').textContent = `${formatNumber(total)} unique email${total === 1 ? '' : 's'}`;

  const filterLabel = $('email-filter-label');
  if (query && total > 0) {
    filterLabel.textContent = `${formatNumber(filtered.length)} shown`;
    filterLabel.hidden = false;
  } else {
    filterLabel.hidden = true;
  }

  const hasEmails = total > 0;
  $('btn-email-copy').disabled = !hasEmails;
  $('btn-email-txt').disabled = !hasEmails;
  $('btn-email-csv').disabled = !hasEmails;
  $('btn-email-json').disabled = !hasEmails;
  $('btn-email-clear').disabled = !hasEmails;
}

/** Fetch the unique clean list from the service worker and repaint. */
async function refreshEmails() {
  if (emailConsole.inFlight) {return emailConsole.inFlight;}
  emailConsole.inFlight = (async () => {
    const response = await sendToWorker({ type: 'GET_EMAILS' });
    if (response && response.ok) {
      const raw = Array.isArray(response.emails) ? response.emails : [];
      // Belt and braces: never render anything that fails the shared pipeline,
      // even if a stale worker answered.
      const clean = globalThis.LLPE?.EmailCleaner
        ? globalThis.LLPE.EmailCleaner.uniqueEmails(raw)
        : raw.filter((e) => typeof e === 'string');
      if (!sameEmailList(clean, emailConsole.all)) {
        emailConsole.all = clean;
        renderEmails();
      } else {
        renderEmails(); // keep counts/disabled state accurate
      }
    }
  })().finally(() => {
    emailConsole.inFlight = null;
  });
  return emailConsole.inFlight;
}

let emailRefreshTimer = null;
/** Coalesce bursts (one version bump per appended record) into one fetch. */
function scheduleEmailRefresh() {
  if (emailRefreshTimer) {return;}
  emailRefreshTimer = setTimeout(() => {
    emailRefreshTimer = null;
    refreshEmails();
  }, 120);
}

/** Copy every unique email, one per line. */
async function handleEmailCopy() {
  const emails = emailConsole.all;
  if (!emails.length) {return;}
  const text = emails.join('\n');
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    // Fallback for clipboard-permission edge cases in popup contexts.
    const textarea = $('email-list');
    textarea.focus();
    textarea.select();
    try {copied = document.execCommand('copy');} catch {copied = false;}
    textarea.setSelectionRange(0, 0);
  }
  if (copied) {
    showSuccess(`Copied ${emails.length} unique email${emails.length === 1 ? '' : 's'} to clipboard.`);
  } else {
    showError('Could not copy emails to the clipboard.');
  }
}

/** Export the unique clean list via the service worker. */
async function handleEmailExport(kind) {
  const response = await sendToWorker({ type: `EXPORT_EMAILS_${kind}` });
  if (!response.ok) {
    showError(response.error || 'Email export failed.');
    return;
  }
  showSuccess(`${kind} export started - check your downloads folder.`);
}

/** Clear the email console and the stored email payloads (posts stay intact). */
async function handleEmailClear() {
  if (!emailConsole.all.length) {return;}
  const confirmed = window.confirm(
    'Clear the clean email list and remove all stored emails? Extracted post records are kept.'
  );
  if (!confirmed) {return;}
  const response = await sendToWorker({ type: 'CLEAR_EMAILS' });
  if (!response.ok) {
    showError(response.error || 'Could not clear the email list.');
    return;
  }
  emailConsole.all = [];
  renderEmails();
  showSuccess('Email list cleared.');
}

/** Collapse/expand the console, optionally persisting the preference. */
function setEmailCollapsed(collapsed, persist = true) {
  $('email-body').classList.toggle('collapsed', collapsed);
  $('email-toggle').setAttribute('aria-expanded', String(!collapsed));
  if (persist) {
    try {chrome.storage.local.set({ [EMAIL_COLLAPSE_KEY]: collapsed });} catch { /* ignore */ }
  }
}

function initEmailConsole() {
  // Restore the collapsed preference (best effort).
  try {
    chrome.storage.local.get({ [EMAIL_COLLAPSE_KEY]: false }, (data) => {
      if (chrome.runtime.lastError) {return;}
      if (data && data[EMAIL_COLLAPSE_KEY]) {setEmailCollapsed(true, false);}
    });
  } catch { /* storage unavailable */ }

  $('email-toggle').addEventListener('click', () => {
    const expanded = $('email-toggle').getAttribute('aria-expanded') === 'true';
    setEmailCollapsed(expanded); // collapse when currently expanded
  });

  $('email-search').addEventListener('input', (event) => {
    emailConsole.query = event.target.value || '';
    renderEmails(); // view-only: master list is untouched
  });

  $('btn-email-copy').addEventListener('click', handleEmailCopy);
  $('btn-email-txt').addEventListener('click', () => handleEmailExport('TXT'));
  $('btn-email-csv').addEventListener('click', () => handleEmailExport('CSV'));
  $('btn-email-json').addEventListener('click', () => handleEmailExport('JSON'));
  $('btn-email-clear').addEventListener('click', handleEmailClear);

  // Live sync: the results version key bumps on every append/clear, which is
  // exactly when a new email could have been stored. (State is written far
  // more often, so watching it would only add noise.)
  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') {return;}
      if (changes[RESULTS_VERSION_KEY]) {
        scheduleEmailRefresh();
      }
    });
  } catch { /* onChanged unavailable - manual refresh on init/actions still works */ }

  renderEmails(); // paints empty state + disabled buttons before first fetch
  refreshEmails();
}

/** Start extraction with current settings. */
async function handleStart() {
  const settings = readSettings();
  const response = await sendToWorker({ type: 'START_EXTRACTION', options: settings });
  if (!response.ok) {
    showError(response.error || 'Could not start extraction.');
    return;
  }
  // Response has no counters - pull a full status instead of rendering it.
  pollStatus();
}

/** Pause / Resume / Stop actions. */
async function handleControl(type) {
  const response = await sendToWorker({ type });
  if (!response.ok) {
    showError(response.error || `Could not ${type.toLowerCase()}.`);
    return;
  }
  pollStatus();
}

/** Clear stored results and reset state. */
async function handleClear() {
  const confirmed = window.confirm(
    'Clear all extracted results and stop any running scan? This cannot be undone.'
  );
  if (!confirmed) {return;}
  const response = await sendToWorker({ type: 'CLEAR_RESULTS' });
  if (!response.ok) {
    showError(response.error || 'Could not clear results.');
    return;
  }
  showSuccess('Results cleared.');
  const next = { ...(await sendToWorker({ type: 'GET_STATUS' })), uniqueRecords: 0, postsFound: 0, postsProcessed: 0, emailsFound: 0, currentAuthor: '', scrollCount: 0, scrollLimit: 0 };
  renderStatus(next);
  // Wipes every stored record, which wipes their emails too.
  emailConsole.all = [];
  renderEmails();
  refreshEmails();
}

/** Trigger an export through the service worker. */
async function handleExport(type) {
  const hiringOnly = $('export-hiring-only').checked;
  const batchAll = $('export-batch-all').checked;
  const response = await sendToWorker({ type, hiringOnly, batchAll });
  if (!response.ok) {
    showError(response.error || 'Export failed.');
    return;
  }
  if (batchAll && response.files > 0) {
    showSuccess(`Exported ${response.files} file(s) — one per keyword.`);
  } else {
    showSuccess('Export started — check your downloads folder.');
  }
}

/**
 * Transient feedback (export results, validation errors).
 * Kept in its own element so the 800ms status poll cannot wipe it:
 * renderStatus() only ever touches #error-box (stored scan errors).
 */
let noticeTimer = null;
function showNotice(message, kind) {
  const box = $('notice-box');
  box.dataset.kind = kind === 'success' ? 'success' : 'error';
  box.textContent = message;
  box.hidden = false;
  if (noticeTimer) {clearTimeout(noticeTimer);}
  noticeTimer = setTimeout(() => {
    box.hidden = true;
    noticeTimer = null;
  }, kind === 'success' ? 6000 : 12000);
}

function showError(message) {
  showNotice(message, 'error');
}

function showSuccess(message) {
  showNotice(message, 'success');
}

function persistSettings() {
  const settings = readSettings();
  sendToWorker({ type: 'SAVE_SETTINGS', settings });
}

/* ================================================================== */
/* ANALYTICS + SESSIONS + BACKUP (v3.2.0)                             */
/* ================================================================== */

const analyticsState = { data: null, lastFetch: 0 };

async function refreshAnalytics() {
  const now = Date.now();
  if (analyticsState.data && (now - analyticsState.lastFetch) < 2000) { return; }
  const response = await sendToWorker({ type: 'GET_ANALYTICS' });
  if (response && response.ok && response.analytics) {
    analyticsState.data = response.analytics;
    analyticsState.lastFetch = now;
    renderAnalytics(analyticsState.data);
  }
}

function renderAnalytics(a) {
  if (!a) { return; }
  $('an-total-posts').textContent = formatNumber(a.totalPosts || 0);
  $('an-total-emails').textContent = formatNumber(a.totalEmails || 0);
  $('an-total-authors').textContent = formatNumber(a.totalAuthors || 0);
  $('an-total-hiring').textContent = formatNumber(a.totalHiring || 0);
  $('an-total-sessions').textContent = formatNumber(a.totalSessions || 0);
  $('an-today').textContent = formatNumber(a.todayCount || 0);
  $('an-week').textContent = formatNumber(a.weekCount || 0);
  $('an-completed').textContent = formatNumber(a.completedSessions || 0);
  $('analytics-total-posts').textContent = formatNumber(a.totalPosts || 0);
  $('analytics-keywords').textContent = (a.keywordStats || []).length + ' keyword' + ((a.keywordStats || []).length === 1 ? '' : 's');

  drawBarChart('analytics-chart', (a.dailyActivity || []).map(function(d) { return d.count; }), (a.dailyActivity || []).map(function(d) { return d.date.slice(5); }));

  sendToWorker({ type: 'GET_STORAGE_USAGE' }).then(function(resp) {
    if (resp && resp.ok && resp.usage) {
      $('analytics-storage').textContent = resp.usage.estimatedMB + ' MB';
      $('analytics-storage').hidden = false;
      $('backup-storage').textContent = resp.usage.estimatedMB + ' MB';
    }
  });
}

function drawBarChart(canvasId, values, labels) {
  const canvas = $(canvasId);
  if (!canvas) { return; }
  const ctx = canvas.getContext('2d');
  if (!ctx) { return; }
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (!values || values.length === 0) { return; }
  const max = Math.max(1, Math.max.apply(null, values));
  const barW = Math.max(2, (w - 20) / values.length);
  const gap = 1;
  ctx.fillStyle = '#0a66c2';
  for (let i = 0; i < values.length; i++) {
    const barH = (values[i] / max) * (h - 20);
    const x = 10 + i * (barW + gap);
    const y = h - 10 - barH;
    ctx.fillRect(x, y, barW - gap, barH);
  }
  ctx.fillStyle = '#5c6b7a';
  ctx.font = '8px sans-serif';
  ctx.textAlign = 'center';
  for (let i = 0; i < labels.length; i += 2) {
    const x = 10 + i * (barW + gap) + (barW - gap) / 2;
    ctx.fillText(labels[i], x, h - 1);
  }
}

const sessionsState = { list: [], filter: '' };

async function refreshSessions() {
  const response = await sendToWorker({ type: 'GET_SESSIONS' });
  if (response && response.ok) {
    sessionsState.list = response.sessions || [];
    renderSessions();
  }
}

function renderSessions() {
  const container = $('sessions-list');
  const query = sessionsState.filter.trim().toLowerCase();
  let filtered = sessionsState.list;
  if (query) {
    filtered = filtered.filter(function(s) { return (s.keyword || '').toLowerCase().includes(query); });
  }
  container.innerHTML = '';
  if (filtered.length === 0) {
    container.innerHTML = '<div class="session-item"><span class="session-meta">No sessions found.</span></div>';
  } else {
    for (const s of filtered.slice(0, 20)) {
      const div = document.createElement('div');
      div.className = 'session-item';
      div.innerHTML = '<span class="session-kw">' + escapeHtmlSimple(s.keyword || 'unknown') + '</span>' +
        '<span class="session-status ' + (s.status || 'COMPLETED') + '">' + (s.status || 'COMPLETED') + '</span>' +
        '<div class="session-meta">' + (s.startedAt ? new Date(s.startedAt).toLocaleString() : '') +
        ' | Posts: ' + (s.postsProcessed || 0) + ' | Emails: ' + (s.emailsFound || 0) +
        (s.duration ? ' | ' + Math.round(s.duration / 1000) + 's' : '') + '</div>';
      container.appendChild(div);
    }
  }
  $('sessions-count').textContent = formatNumber(sessionsState.list.length);
  $('sessions-info').textContent = sessionsState.list.length + ' session' + (sessionsState.list.length === 1 ? '' : 's');
  $('btn-sessions-clear').disabled = sessionsState.list.length === 0;
}

function escapeHtmlSimple(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function handleBackup() {
  const response = await sendToWorker({ type: 'EXPORT_BACKUP' });
  if (!response.ok) { showError(response.error || 'Backup failed.'); return; }
  const blob = new Blob([response.backup], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'omnimind-backup-' + new Date().toISOString().slice(0, 10) + '.json';
  a.click();
  URL.revokeObjectURL(url);
  showSuccess('Backup downloaded.');
  refreshStorageUsage();
}

async function handleRestore(file) {
  if (!file) { return; }
  const reader = new FileReader();
  reader.onload = async function(e) {
    try {
      const backup = e.target.result;
      const response = await sendToWorker({ type: 'IMPORT_BACKUP', backup: backup });
      if (response.ok) {
        showSuccess('Restored: ' + (response.added || 0) + ' records added, ' + (response.skipped || 0) + ' skipped.');
        refreshAnalytics();
        refreshSessions();
        refreshEmails();
        pollStatus();
      } else {
        showError(response.error || 'Restore failed.');
      }
    } catch (err) {
      showError('Restore failed: ' + String(err?.message || err));
    }
  };
  reader.readAsText(file);
}

async function refreshStorageUsage() {
  const response = await sendToWorker({ type: 'GET_STORAGE_USAGE' });
  if (response && response.ok && response.usage) {
    $('backup-storage').textContent = response.usage.estimatedMB + ' MB';
  }
}

function initAnalytics() {
  const analyticsToggle = $('analytics-toggle');
  if (analyticsToggle) {
    analyticsToggle.addEventListener('click', function() {
      const expanded = analyticsToggle.getAttribute('aria-expanded') === 'true';
      $('analytics-body').classList.toggle('collapsed', expanded);
      analyticsToggle.setAttribute('aria-expanded', String(!expanded));
      if (!expanded) { refreshAnalytics(); }
    });
  }

  const sessionsToggle = $('sessions-toggle');
  if (sessionsToggle) {
    sessionsToggle.addEventListener('click', function() {
      const expanded = sessionsToggle.getAttribute('aria-expanded') === 'true';
      $('sessions-body').classList.toggle('collapsed', expanded);
      sessionsToggle.setAttribute('aria-expanded', String(!expanded));
      if (!expanded) { refreshSessions(); }
    });
  }

  const backupToggle = $('backup-toggle');
  if (backupToggle) {
    backupToggle.addEventListener('click', function() {
      const expanded = backupToggle.getAttribute('aria-expanded') === 'true';
      $('backup-body').classList.toggle('collapsed', expanded);
      backupToggle.setAttribute('aria-expanded', String(!expanded));
      if (!expanded) { refreshStorageUsage(); }
    });
  }

  const sessionsSearch = $('sessions-search');
  if (sessionsSearch) {
    sessionsSearch.addEventListener('input', function(e) {
      sessionsState.filter = e.target.value || '';
      renderSessions();
    });
  }

  const btnClearSessions = $('btn-sessions-clear');
  if (btnClearSessions) {
    btnClearSessions.addEventListener('click', async function() {
      if (!window.confirm('Clear all session history? Extracted records are kept.')) { return; }
      await sendToWorker({ type: 'CLEAR_SESSIONS' });
      sessionsState.list = [];
      renderSessions();
      showSuccess('Session history cleared.');
      refreshAnalytics();
    });
  }

  const btnBackup = $('btn-backup');
  if (btnBackup) { btnBackup.addEventListener('click', handleBackup); }

  const btnRestore = $('btn-restore');
  const backupFile = $('backup-file');
  if (btnRestore && backupFile) {
    btnRestore.addEventListener('click', function() { backupFile.click(); });
    backupFile.addEventListener('change', function(e) {
      if (e.target.files && e.target.files[0]) {
        handleRestore(e.target.files[0]);
        e.target.value = '';
      }
    });
  }

  refreshAnalytics();
}

/* ================================================================== */
/* EMAIL MANAGER (v3.3.0)                                             */
/* ================================================================== */

const mgrState = {
  emails: [],
  selected: new Set(),
  filter: '',
  sort: 'alpha',
  domainFilter: 'all',
};

const GMAIL_DOMAINS = ['gmail.com', 'googlemail.com'];
const OUTLOOK_DOMAINS = ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'];
const YAHOO_DOMAINS = ['yahoo.com', 'yahoo.co.in', 'ymail.com', 'rocketmail.com'];

function getDomain(email) {
  return (email.split('@')[1] || '').toLowerCase();
}

function classifyDomain(email) {
  const d = getDomain(email);
  if (GMAIL_DOMAINS.includes(d)) { return 'gmail'; }
  if (OUTLOOK_DOMAINS.includes(d)) { return 'outlook'; }
  if (YAHOO_DOMAINS.includes(d)) { return 'yahoo'; }
  return 'corp';
}

async function refreshMgr() {
  const response = await sendToWorker({ type: 'GET_EMAILS_WITH_SOURCES' });
  if (response && response.ok) {
    mgrState.emails = response.emails || [];
    renderMgr();
  }
}

function getFilteredMgrEmails() {
  let list = mgrState.emails.slice();
  const q = mgrState.filter.trim().toLowerCase();
  if (q) {
    list = list.filter(function(e) {
      return e.email.includes(q) || getDomain(e.email).includes(q);
    });
  }
  if (mgrState.domainFilter === 'gmail') { list = list.filter(function(e) { return classifyDomain(e.email) === 'gmail'; }); }
  else if (mgrState.domainFilter === 'outlook') { list = list.filter(function(e) { return classifyDomain(e.email) === 'outlook'; }); }
  else if (mgrState.domainFilter === 'yahoo') { list = list.filter(function(e) { return classifyDomain(e.email) === 'yahoo'; }); }
  else if (mgrState.domainFilter === 'corp') { list = list.filter(function(e) { return classifyDomain(e.email) === 'corp'; }); }
  else if (mgrState.domainFilter === 'hiring') { list = list.filter(function(e) { return e.hiring; }); }

  if (mgrState.sort === 'alpha') { list.sort(function(a, b) { return a.email.localeCompare(b.email); }); }
  else if (mgrState.sort === 'domain') { list.sort(function(a, b) { return getDomain(a.email).localeCompare(getDomain(b.email)) || a.email.localeCompare(b.email); }); }
  else if (mgrState.sort === 'count') { list.sort(function(a, b) { return (b.count || 0) - (a.count || 0); }); }

  return list;
}

function renderMgr() {
  const container = $('mgr-list');
  const filtered = getFilteredMgrEmails();
  container.innerHTML = '';
  if (filtered.length === 0) {
    container.innerHTML = '<div class="session-item"><span class="session-meta">No emails match.</span></div>';
  } else {
    for (const e of filtered) {
      const div = document.createElement('div');
      div.className = 'session-item';
      const checked = mgrState.selected.has(e.email) ? 'checked' : '';
      const domain = getDomain(e.email);
      div.innerHTML = '<label style="display:flex;align-items:center;gap:6px;cursor:pointer;">' +
        '<input type="checkbox" class="mgr-cb" data-email="' + escapeHtmlSimple(e.email) + '" ' + checked + '>' +
        '<span class="session-kw">' + escapeHtmlSimple(e.email) + '</span>' +
        '</label>' +
        '<div class="session-meta">' + domain + ' | ' + e.count + ' post' + (e.count === 1 ? '' : 's') +
        (e.hiring ? ' | Hiring' : '') +
        (e.authors.length ? ' | ' + escapeHtmlSimple(e.authors[0]) : '') +
        (e.keywords.length ? ' | ' + escapeHtmlSimple(e.keywords.join(', ')) : '') +
        '</div>';
      container.appendChild(div);
    }
    container.querySelectorAll('.mgr-cb').forEach(function(cb) {
      cb.addEventListener('change', function() {
        const email = cb.getAttribute('data-email');
        if (cb.checked) { mgrState.selected.add(email); } else { mgrState.selected.delete(email); }
        updateMgrSelectionUI();
      });
    });
  }
  $('mgr-count').textContent = formatNumber(mgrState.emails.length);
  $('mgr-info').textContent = filtered.length + ' of ' + mgrState.emails.length + ' emails';
  updateMgrSelectionUI();
}

function updateMgrSelectionUI() {
  const sel = mgrState.selected.size;
  const label = $('mgr-selected');
  if (sel > 0) {
    label.textContent = sel + ' selected';
    label.hidden = false;
  } else {
    label.hidden = true;
  }
  $('mgr-export-sel').disabled = sel === 0;
  $('mgr-remove-sel').disabled = sel === 0;
}

function initEmailManager() {
  const toggle = $('mgr-toggle');
  if (toggle) {
    toggle.addEventListener('click', function() {
      const expanded = toggle.getAttribute('aria-expanded') === 'true';
      $('mgr-body').classList.toggle('collapsed', expanded);
      toggle.setAttribute('aria-expanded', String(!expanded));
      if (!expanded) { refreshMgr(); }
    });
  }

  const search = $('mgr-search');
  if (search) {
    search.addEventListener('input', function(e) {
      mgrState.filter = e.target.value || '';
      renderMgr();
    });
  }

  const sort = $('mgr-sort');
  if (sort) {
    sort.addEventListener('change', function(e) {
      mgrState.sort = e.target.value;
      renderMgr();
    });
  }

  const filterMap = { 'mgr-filter-all': 'all', 'mgr-filter-gmail': 'gmail', 'mgr-filter-outlook': 'outlook', 'mgr-filter-yahoo': 'yahoo', 'mgr-filter-corp': 'corp', 'mgr-filter-hiring': 'hiring' };
  for (const id in filterMap) {
    const btn = $(id);
    if (btn) {
      btn.addEventListener('click', function() {
        mgrState.domainFilter = filterMap[id];
        renderMgr();
      });
    }
  }

  $('mgr-select-all').addEventListener('click', function() {
    const filtered = getFilteredMgrEmails();
    for (const e of filtered) { mgrState.selected.add(e.email); }
    renderMgr();
  });

  $('mgr-deselect-all').addEventListener('click', function() {
    mgrState.selected.clear();
    renderMgr();
  });

  $('mgr-export-sel').addEventListener('click', async function() {
    const selected = Array.from(mgrState.selected);
    if (selected.length === 0) { return; }
    const response = await sendToWorker({ type: 'EXPORT_SELECTED_EMAILS', emails: selected });
    if (response.ok) { showSuccess('Exported ' + selected.length + ' selected emails.'); }
    else { showError(response.error || 'Export failed.'); }
  });

  $('mgr-export-all').addEventListener('click', async function() {
    const filtered = getFilteredMgrEmails().map(function(e) { return e.email; });
    const response = await sendToWorker({ type: 'EXPORT_SELECTED_EMAILS', emails: filtered });
    if (response.ok) { showSuccess('Exported ' + filtered.length + ' emails.'); }
    else { showError(response.error || 'Export failed.'); }
  });

  $('mgr-remove-sel').addEventListener('click', async function() {
    const selected = Array.from(mgrState.selected);
    if (selected.length === 0) { return; }
    if (!window.confirm('Remove ' + selected.length + ' email(s) from stored records? Posts are kept.')) { return; }
    const response = await sendToWorker({ type: 'REMOVE_EMAILS', emails: selected });
    if (response.ok) {
      showSuccess('Removed ' + (response.removed || 0) + ' email(s).');
      mgrState.selected.clear();
      refreshMgr();
      refreshEmails();
      refreshAnalytics();
    } else {
      showError(response.error || 'Remove failed.');
    }
  });

  $('mgr-remove-invalid').addEventListener('click', async function() {
    if (!window.confirm('Remove all invalid email payloads from stored records?')) { return; }
    const response = await sendToWorker({ type: 'REMOVE_INVALID_EMAILS' });
    if (response.ok) {
      showSuccess('Removed ' + (response.removed || 0) + ' invalid email(s).');
      refreshMgr();
      refreshEmails();
      refreshAnalytics();
    } else {
      showError(response.error || 'Remove failed.');
    }
  });

  $('mgr-restore').addEventListener('click', async function() {
    if (!window.confirm('Restore emails from stored post text?')) { return; }
    const response = await sendToWorker({ type: 'RESTORE_EMAILS' });
    if (response.ok) {
      showSuccess('Restored ' + (response.restored || 0) + ' email(s).');
      refreshMgr();
      refreshEmails();
      refreshAnalytics();
    } else {
      showError(response.error || 'Restore failed.');
    }
  });
}

/* ================================================================== */
/* GLOBAL SEARCH & DATA INTELLIGENCE (v3.4.0)                        */
/* ================================================================== */

const gsState = { query: '', filters: {}, results: [], saved: [] };

function escapeHtmlSimple2(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function refreshSearch() {
  const response = await sendToWorker({ type: 'SEARCH_RECORDS', query: gsState.query, filters: gsState.filters });
  if (response && response.ok) {
    gsState.results = response.records || [];
    renderSearchResults();
  }
}

function renderSearchResults() {
  const container = $('gs-results');
  container.innerHTML = '';
  if (gsState.results.length === 0) {
    container.innerHTML = '<div class="session-item"><span class="session-meta">No results.</span></div>';
  } else {
    for (const r of gsState.results.slice(0, 30)) {
      const div = document.createElement('div');
      div.className = 'session-item';
      div.innerHTML = '<span class="session-kw">' + escapeHtmlSimple2(r.authorName || 'Unknown') + '</span>' +
        (r.isHiring ? '<span class="session-status COMPLETED">Hiring</span>' : '') +
        '<div class="session-meta">' + escapeHtmlSimple2((r.postText || '').slice(0, 80)) + '</div>' +
        '<div class="session-meta">' + (r.emails && r.emails.length ? r.emails.join(', ') : 'No email') + ' | ' + (r.searchKeyword || '') + '</div>';
      container.appendChild(div);
    }
  }
  $('search-count').textContent = formatNumber(gsState.results.length);
  $('gs-info').textContent = gsState.results.length + ' result' + (gsState.results.length === 1 ? '' : 's');
  $('gs-export').disabled = gsState.results.length === 0;
}

async function refreshSavedSearches() {
  const response = await sendToWorker({ type: 'LIST_SAVED_SEARCHES' });
  if (response && response.ok) {
    gsState.saved = response.searches || [];
    renderSavedSearches();
  }
}

function renderSavedSearches() {
  const container = $('gs-saved');
  container.innerHTML = '';
  if (gsState.saved.length === 0) {
    container.innerHTML = '<div class="session-item"><span class="session-meta">No saved searches.</span></div>';
    return;
  }
  for (const s of gsState.saved) {
    const div = document.createElement('div');
    div.className = 'session-item';
    div.style.cursor = 'pointer';
    div.innerHTML = '<span class="session-kw">' + escapeHtmlSimple2(s.name) + '</span>' +
      '<button class="btn btn-ghost" style="float:right;font-size:9px;padding:2px 6px;" data-id="' + s.id + '">Del</button>' +
      '<div class="session-meta">' + (s.query || '(no query)') + ' | ' + JSON.stringify(s.filters || {}) + '</div>';
    div.addEventListener('click', function(e) {
      if (e.target.tagName === 'BUTTON') { return; }
      gsState.query = s.query || '';
      gsState.filters = s.filters || {};
      $('gs-query').value = gsState.query;
      refreshSearch();
    });
    const delBtn = div.querySelector('button');
    if (delBtn) {
      delBtn.addEventListener('click', async function() {
        await sendToWorker({ type: 'DELETE_SAVED_SEARCH', id: s.id });
        refreshSavedSearches();
      });
    }
    container.appendChild(div);
  }
}

async function refreshIntelligence() {
  const response = await sendToWorker({ type: 'GET_DATA_INTELLIGENCE' });
  if (response && response.ok && response.intel) {
    renderIntelligence(response.intel);
  }
}

function renderIntelligence(intel) {
  const container = $('intel-content');
  if (!container) { return; }
  let html = '';
  html += '<b>Top Domains:</b><br>';
  for (const d of (intel.topDomains || []).slice(0, 5)) {
    html += d.domain + ' (' + d.count + ')<br>';
  }
  html += '<br><b>Top Hiring Keywords:</b><br>';
  for (const k of (intel.topHiringKeywords || []).slice(0, 5)) {
    html += k.keyword + ' (' + k.count + ')<br>';
  }
  html += '<br><b>Authors with Multiple Posts:</b><br>';
  for (const a of (intel.multiPostAuthors || []).slice(0, 5)) {
    html += a.author + ' (' + a.count + ')<br>';
  }
  html += '<br><b>Keywords → Most Emails:</b><br>';
  for (const k of (intel.topEmailKeywords || []).slice(0, 5)) {
    html += k.keyword + ' (' + k.uniqueEmails + ' emails)<br>';
  }
  container.innerHTML = html;
  $('intel-domains').textContent = (intel.topDomains || []).length;
}

function initGlobalSearch() {
  const toggle = $('search-toggle');
  if (toggle) {
    toggle.addEventListener('click', function() {
      const expanded = toggle.getAttribute('aria-expanded') === 'true';
      $('search-body').classList.toggle('collapsed', expanded);
      toggle.setAttribute('aria-expanded', String(!expanded));
      if (!expanded) { refreshSearch(); refreshSavedSearches(); }
    });
  }

  const intelToggle = $('intel-toggle');
  if (intelToggle) {
    intelToggle.addEventListener('click', function() {
      const expanded = intelToggle.getAttribute('aria-expanded') === 'true';
      $('intel-body').classList.toggle('collapsed', expanded);
      intelToggle.setAttribute('aria-expanded', String(!expanded));
      if (!expanded) { refreshIntelligence(); }
    });
  }

  const query = $('gs-query');
  if (query) {
    let debounceTimer = null;
    query.addEventListener('input', function(e) {
      gsState.query = e.target.value || '';
      if (debounceTimer) { clearTimeout(debounceTimer); }
      debounceTimer = setTimeout(refreshSearch, 300);
    });
  }

  // Date/keyword filters
  const filterBtns = { 'gs-filter-today': 'today', 'gs-filter-week': 'week', 'gs-filter-month': 'month', 'gs-filter-hiring': 'hiring', 'gs-filter-emails': 'emails', 'gs-filter-noemails': 'noemails' };
  for (const id in filterBtns) {
    const btn = $(id);
    if (btn) {
      btn.addEventListener('click', function() {
        const now = new Date();
        if (filterBtns[id] === 'today') {
          const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
          const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString();
          gsState.filters.startDate = start;
          gsState.filters.endDate = end;
        } else if (filterBtns[id] === 'week') {
          gsState.filters.startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
          delete gsState.filters.endDate;
        } else if (filterBtns[id] === 'month') {
          gsState.filters.startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
          delete gsState.filters.endDate;
        } else if (filterBtns[id] === 'hiring') {
          gsState.filters.hiringOnly = true;
        } else if (filterBtns[id] === 'emails') {
          gsState.filters.withEmails = true;
        } else if (filterBtns[id] === 'noemails') {
          gsState.filters.withEmails = false;
        }
        refreshSearch();
      });
    }
  }

  // Export search results
  const gsExport = $('gs-export');
  if (gsExport) {
    gsExport.addEventListener('click', async function() {
      const response = await sendToWorker({ type: 'EXPORT_SEARCH_RESULTS', records: gsState.results, format: 'json' });
      if (response.ok) { showSuccess('Search results exported.'); }
      else { showError(response.error || 'Export failed.'); }
    });
  }

  // Save search
  const gsSave = $('gs-save');
  if (gsSave) {
    gsSave.addEventListener('click', async function() {
      const name = ($('gs-save-name').value || '').trim();
      if (!name) { showError('Enter a name for the saved search.'); return; }
      const search = { name: name, query: gsState.query, filters: Object.assign({}, gsState.filters) };
      const response = await sendToWorker({ type: 'SAVE_SEARCH', search: search });
      if (response.ok) {
        showSuccess('Search saved.');
        $('gs-save-name').value = '';
        refreshSavedSearches();
      } else {
        showError(response.error || 'Save failed.');
      }
    });
  }
}

function init() {






  // Version label comes from the manifest so it never drifts.
  try {
    $('app-version').textContent = `v${chrome.runtime.getManifest().version}`;
  } catch {
    /* manifest unavailable */
  }

  // Restore saved settings from storage.
  (async () => {
    const settings = await sendToWorker({ type: 'GET_SETTINGS' });
    if (settings.ok && settings.settings) {applySettings(settings.settings);}
  })();

  // Keep settings saved when the user edits them (not only on Start).
  $('scroll-limit').addEventListener('change', persistSettings);
  $('scroll-delay').addEventListener('change', persistSettings);
  const ocrEl2 = $('ocr-images');
  if (ocrEl2) {ocrEl2.addEventListener('change', persistSettings);}
  const capEl2 = $('daily-cap');
  if (capEl2) {capEl2.addEventListener('change', persistSettings);}

  // Initial status render, then poll while open. Poll faster while a scan is
  // active (live counters), slower when idle to cut service-worker wake-ups.
  pollStatus();
  let pollTimer = null;
  const schedulePoll = (delay) => {
    if (pollTimer) {clearTimeout(pollTimer);}
    pollTimer = setTimeout(async () => {
      try {await pollStatus();} catch { /* ignore transient poll failures */ }
      const badge = $('status-badge');
      const active = badge && (badge.dataset.status === 'RUNNING' || badge.dataset.status === 'PAUSED');
      schedulePoll(active ? 800 : 2000);
    }, delay);
  };
  schedulePoll(800);

  $('btn-start').addEventListener('click', handleStart);
  $('btn-pause').addEventListener('click', () => handleControl('PAUSE_EXTRACTION'));
  $('btn-resume').addEventListener('click', () => handleControl('RESUME_EXTRACTION'));
  $('btn-stop').addEventListener('click', () => handleControl('STOP_EXTRACTION'));
  $('btn-clear').addEventListener('click', handleClear);
  $('btn-export-csv').addEventListener('click', () => handleExport('EXPORT_CSV'));
  $('btn-export-json').addEventListener('click', () => handleExport('EXPORT_JSON'));
  $('btn-export-html').addEventListener('click', () => handleExport('EXPORT_HTML'));

  // Wire up the CLEAN EMAIL LIST console and paint it.
  initEmailConsole();

  // Wire up analytics, sessions, and backup.
  initAnalytics();

  // Wire up global search and data intelligence.
  initGlobalSearch();

  // Wire up the Email Manager.
  initEmailManager();
}

document.addEventListener('DOMContentLoaded', init);
