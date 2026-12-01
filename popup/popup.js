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
}

document.addEventListener('DOMContentLoaded', init);
