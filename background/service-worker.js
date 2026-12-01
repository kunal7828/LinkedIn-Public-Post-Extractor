/**
 * LLPE - Service Worker
 * -----------------------------------------------
 * MV3 service worker. Routes popup commands to the
 * content script, serves status/results from storage,
 * and handles CSV/JSON/HTML exports via chrome.downloads.
 *
 * Message flow:
 *   Popup --> Service Worker --> Content Script
 *   Popup <-- Service Worker <-- Content Script
 *
 * Scan ownership:
 *   START records the target tab in state.scanTabId and hands the scan
 *   over from any previous owner, so PAUSE/RESUME/STOP/CLEAR always go
 *   to the tab that is actually scanning - never to whatever tab happens
 *   to be active when the button is clicked.
 *
 * Namespace:
 *   globalThis.LLPE
 */
importScripts(
  '../utils/logger.js',
  '../utils/helpers.js',
  '../utils/email-cleaner.js',
  '../utils/storage.js',
  '../utils/csv-exporter.js',
  '../utils/json-exporter.js',
  '../utils/html-exporter.js'
);

const NS = globalThis.LLPE;
const { Logger, Storage, Helpers, EmailCleaner, CsvExporter, JsonExporter, HtmlExporter } = NS;

const LINKEDIN_URL_RE = /^https:\/\/(www\.)?linkedin\.com\//i;
const SEARCH_RESULTS_RE = /\/search\/results\//i;

/** Clamp a number into a range with a fallback for non-finite input. */
function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) {return fallback;}
  return Math.min(max, Math.max(min, n));
}

function isSearchResultsUrl(url) {
  if (typeof url !== 'string' || !url) {return false;}
  return LINKEDIN_URL_RE.test(url) && SEARCH_RESULTS_RE.test(url);
}

/** Find the active tab that is a LinkedIn search-results page. */
async function findLinkedInTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];
  if (tab && typeof tab.id === 'number' && tab.url && isSearchResultsUrl(tab.url)) {
    return tab;
  }
  return null;
}

/**
 * Return the tab only if it still exists, is on LinkedIn and is a
 * search-results page (i.e. it could actually run a scan).
 */
async function getLiveSearchTab(tabId) {
  if (typeof tabId !== 'number') {return null;}
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab && isSearchResultsUrl(tab.url) ? tab : null;
  } catch {
    return null; // tab closed
  }
}

/** The tab a control command should be sent to (scan owner first). */
async function resolveControlTab() {
  const state = await Storage.getState();
  const owner = await getLiveSearchTab(state.scanTabId);
  if (owner) {return owner;}
  return findLinkedInTab();
}

/** Content-script files, taken from the manifest so SW and manifest stay in sync. */
const CONTENT_SCRIPT_FILES =
  (chrome.runtime.getManifest().content_scripts || []).reduce(
    (files, entry) => files.concat(entry.js || []),
    []
  );

/**
 * Inject the content script on demand. Needed when the LinkedIn tab was
 * opened BEFORE the extension was installed/reloaded - content scripts
 * only auto-inject at page load, so those tabs never had a listener.
 * Injection stays inside the declared scope (search-results pages).
 */
async function ensureContentScript(tabId) {
  if (typeof chrome.scripting === 'undefined') {return false;}
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && typeof tab.url === 'string' && tab.url && !isSearchResultsUrl(tab.url)) {
      Logger.debug('[ServiceWorker] refusing injection outside search results');
      return false;
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: CONTENT_SCRIPT_FILES
    });
    Logger.info('[ServiceWorker] content script injected on demand');
    return true;
  } catch (error) {
    Logger.warn('[ServiceWorker] content script injection failed:', error?.message || error);
    return false;
  }
}

/**
 * Send a message to a tab and resolve with the response.
 *
 * chrome.tabs.sendMessage() does NOT accept a `timeout` option — only
 * frameId/documentId are valid — so passing `{ timeout }` makes Chrome reject
 * the whole call with "Unexpected property: 'timeout'" before it ever reaches
 * the content script. Timeout is implemented manually via Promise.race.
 */
function sendMessageWithTimeout(tabId, message, timeoutMs) {
  const send = chrome.tabs.sendMessage(tabId, message);
  if (!timeoutMs || timeoutMs <= 0) {return send;}
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Content script did not respond within ${timeoutMs}ms`)),
      timeoutMs
    );
  });
  return Promise.race([send, timeout]).finally(() => clearTimeout(timer));
}

/** Send a message to the content script with timeout; auto-inject + retry once. */
async function sendToContentScript(tabId, message, timeoutMs = 5000) {
  if (typeof tabId !== 'number') {throw new Error('No active tab');}
  try {
    return await sendMessageWithTimeout(tabId, message, timeoutMs);
  } catch (error) {
    const reason = String((error && error.message) || error);
    // Only inject when there is genuinely NO content script. Other failures
    // (timeout, closed port) mean a script IS present — never duplicate it,
    // or we would register a second listener and run double scroll loops.
    if (!/Receiving end does not exist/i.test(reason)) {
      throw new Error(`Content script error: ${reason}`);
    }
    if (await ensureContentScript(tabId)) {
      return await sendMessageWithTimeout(tabId, message, timeoutMs);
    }
    throw new Error('Content script unavailable. Reload the LinkedIn page and try again.');
  }
}

/**
 * Download a text file via chrome.downloads.
 * Uses a self-contained data: URL instead of a blob: URL. Blob URLs created by
 * an MV3 service worker are tied to the worker lifetime and can fail with
 * "Failed - Network error" if the worker terminates or the blob is revoked
 * (e.g., while the Save As dialog is still open) before the downloader fetches
 * the URL. Data URLs have no lifetime dependency, so downloads always succeed.
 */
function toBase64DataUrl(content, mimeType) {
  const bytes = new TextEncoder().encode(content);
  const CHUNK_SIZE = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK_SIZE));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

async function downloadFile(content, filename, mimeType, options = {}) {
  if (typeof chrome.downloads === 'undefined') {
    throw new Error('Downloads API unavailable');
  }
  const url = toBase64DataUrl(content, mimeType);
  try {
    const id = await chrome.downloads.download({
      url,
      filename,
      saveAs: options.saveAs !== false,
      conflictAction: options.conflictAction || 'uniquify'
    });
    Logger.info(`[ServiceWorker] download started id=${id}`);
    return { ok: true, downloadId: id };
  } catch (error) {
    Logger.error('[ServiceWorker] download failed:', error?.message || error);
    throw new Error(`Download failed: ${error?.message || error}`);
  }
}

/** Build a status payload from storage (works without content script). */
async function buildStatusPayload() {
  const state = await Storage.getState();
  const results = await Storage.getResults();
  return {
    ok: true,
    status: state.status || 'IDLE',
    postsFound: state.postsFound || 0,
    postsProcessed: state.postsProcessed || 0,
    uniqueRecords: results.length,
    emailsFound: results.filter((r) => (Array.isArray(r.emails) && r.emails.length) || r.email).length,
    currentAuthor: state.currentAuthor || '',
    error: state.error || '',
    scrollCount: state.scrollCount || 0,
    scrollLimit: state.scrollLimit || 0
  };
}

/** Build the export payload (content + filename + mime type) for one result set. */
function buildExportPayload(results, type, state, keyword, contextOverrides = {}) {
  switch (type) {
    case 'EXPORT_CSV':
      return {
        content: CsvExporter.buildCsvFile(results),
        filename: `${keyword || 'linkedin'}-public-posts.csv`,
        mimeType: 'text/csv;charset=utf-8'
      };
    case 'EXPORT_JSON':
      return {
        content: JsonExporter.buildJsonFile(results),
        filename: `${keyword || 'linkedin'}-public-posts.json`,
        mimeType: 'application/json;charset=utf-8'
      };
    case 'EXPORT_HTML':
      return {
        content: HtmlExporter.buildHtmlReport(results, {
          searchKeyword: state.searchKeyword || '',
          sourcePageUrl: state.searchUrl || '',
          postsFound: state.postsFound || 0,
          ...contextOverrides
        }),
        filename: `${keyword || 'linkedin'}-public-posts-report.html`,
        mimeType: 'text/html;charset=utf-8'
      };
    default:
      return null;
  }
}

async function ensureOffscreenDocument() {
  if (typeof chrome.offscreen === 'undefined') {throw new Error('Offscreen API unavailable');}
  const hasDoc = await chrome.offscreen.hasDocument();
  if (hasDoc) {return;}
  await chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['WORKERS'],
    justification: 'Run Tesseract.js OCR for image-based email extraction'
  });
}

async function handleExport(message) {
  let results = await Storage.getResults();
  const state = await Storage.getState();
  const rawKeyword = Helpers.searchKeywordFromUrl(state.searchUrl || '');
  const keyword = Helpers.safeFilename(rawKeyword, 'linkedin');

  // Single-file exports are scoped to the keyword named in the filename so
  // multi-keyword runs never silently mix. Records without any keyword
  // (legacy data) stay included - they cannot be attributed elsewhere.
  if (!message.batchAll && rawKeyword) {
    results = results.filter((record) => {
      const recordKeyword = String(record?.searchKeyword || '').trim();
      return !recordKeyword || recordKeyword === rawKeyword;
    });
  }

  if (message.hiringOnly) {
    results = results.filter((record) => Helpers.recordIsHiring(record));
    if (results.length === 0) {
      return { ok: false, error: 'No hiring posts found to export.' };
    }
  }

  // Batch mode: one file per stored search keyword (silent downloads, no Save As dialog).
  if (message.batchAll) {
    const groups = Helpers.groupRecordsByKeyword(results);
    if (groups.size === 0) {
      return { ok: false, error: 'No stored results found to export.' };
    }
    let downloaded = 0;
    const errors = [];
    for (const [groupKeyword, groupRecords] of groups) {
      const groupName = Helpers.safeFilename(groupKeyword, 'unknown');
      const first = groupRecords[0] || {};
      const payload = buildExportPayload(groupRecords, message.type, state, groupName, {
        searchKeyword: first.searchKeyword || groupName,
        sourcePageUrl: first.sourcePageUrl || '',
        postsFound: groupRecords.length
      });
      if (!payload) {
        return { ok: false, error: `Unknown export type: ${message.type}` };
      }
      try {
        await downloadFile(payload.content, payload.filename, payload.mimeType, {
          saveAs: false,
          conflictAction: 'uniquify'
        });
        downloaded += 1;
      } catch (error) {
        errors.push(`${groupName}: ${error?.message || error}`);
      }
    }
    if (downloaded === 0) {
      return { ok: false, error: `Batch export failed: ${errors.join('; ')}` };
    }
    return {
      ok: true,
      files: downloaded,
      total: groups.size,
      ...(errors.length ? { errors } : {})
    };
  }

  if (!results.length) {
    return { ok: false, error: 'No results to export yet. Run an extraction first.' };
  }

  const payload = buildExportPayload(results, message.type, state, keyword);
  if (!payload) {
    return { ok: false, error: `Unknown export type: ${message.type}` };
  }
  return downloadFile(payload.content, payload.filename, payload.mimeType, { saveAs: true });
}

/**
 * Unique, clean email list straight from the results cache.
 * First-seen order is preserved, so the popup can append
 * incrementally instead of re-rendering everything.
 */
async function collectStoredEmails() {
  const results = await Storage.getResults();
  return EmailCleaner.collectEmails(results);
}

/** Export payload (content + filename + mime) for the clean email list. */
async function handleEmailExport(message) {
  const emails = await collectStoredEmails();
  if (!emails.length) {
    return { ok: false, error: 'No emails to export yet. Run an extraction first.' };
  }

  const state = await Storage.getState();
  const keyword = Helpers.safeFilename(Helpers.searchKeywordFromUrl(state.searchUrl || ''), 'linkedin');

  let content;
  let extension;
  let mimeType;
  switch (message.type) {
    case 'EXPORT_EMAILS_TXT':
      content = EmailCleaner.buildEmailTxt(emails);
      extension = 'txt';
      mimeType = 'text/plain;charset=utf-8';
      break;
    case 'EXPORT_EMAILS_CSV':
      // Single column named `email`, BOM-prefixed for Excel (matches CSV posts export).
      content = EmailCleaner.buildEmailCsvFile(emails);
      extension = 'csv';
      mimeType = 'text/csv;charset=utf-8';
      break;
    case 'EXPORT_EMAILS_JSON':
      content = EmailCleaner.buildEmailJson(emails);
      extension = 'json';
      mimeType = 'application/json;charset=utf-8';
      break;
    default:
      return { ok: false, error: `Unknown email export type: ${message.type}` };
  }

  return downloadFile(content, `${keyword}-emails.${extension}`, mimeType, { saveAs: true });
}

/** Hand CLEAR over to the scanning tab (so it stops first), then wipe storage. */
async function handleClear() {
  const state = await Storage.getState();
  const owner = await getLiveSearchTab(state.scanTabId);
  if (owner) {
    try {
      await sendToContentScript(owner.id, { type: 'CLEAR_RESULTS' });
    } catch (error) {
      Logger.warn('[ServiceWorker] clear handoff failed:', error?.message || error);
    }
  }
  const cleared = await Storage.clearAll();
  if (!cleared) {
    return { ok: false, error: 'Failed to clear results from storage. Please try again.' };
  }
  return { ok: true };
}

/**
 * START: enforce scope, take the single-scan lock from any previous owner,
 * register this tab as owner, then forward the command.
 */
async function handleStart(message) {
  const tab = await findLinkedInTab();
  if (!tab) {
    throw new Error('Open a LinkedIn search-results page first.');
  }

  // Daily volume cap (compliance): 0 = unlimited.
  const settings = await Storage.getSettings();
  const cap = Number(settings.dailyCap) || 0;
  if (cap > 0) {
    const state = await Storage.getState();
    const today = new Date().toISOString().slice(0, 10);
    const count = state.dailyScanDate === today ? (Number(state.dailyScanCount) || 0) : 0;
    if (count >= cap) {
      throw new Error(`Daily scan cap reached (${cap}/day). Try again tomorrow or raise the cap in settings.`);
    }
  }

  const state = await Storage.getState();
  const ownerTabId = state.scanTabId;
  if (typeof ownerTabId === 'number' && ownerTabId !== tab.id) {
    const previous = await getLiveSearchTab(ownerTabId);
    if (previous) {
      Logger.info(`[ServiceWorker] handing scan off from tab ${ownerTabId} to tab ${tab.id}`);
      try {
        await sendToContentScript(ownerTabId, { type: 'STOP_EXTRACTION' });
      } catch (error) {
        Logger.warn('[ServiceWorker] previous scan stop failed:', error?.message || error);
      }
    }
  }

  await Storage.saveState({ scanTabId: tab.id });

  const options = {
    scrollLimit: clampInt(message.options?.scrollLimit, 1, 1000, Storage.DEFAULT_SETTINGS.scrollLimit),
    scrollDelay: clampInt(message.options?.scrollDelay, 500, 10000, Storage.DEFAULT_SETTINGS.scrollDelay)
  };
  await Storage.saveSettings(options);

  const response = await sendToContentScript(tab.id, {
    type: 'START_EXTRACTION',
    options,
    tabId: tab.id
  });
  // Bump daily scan counter.
  try {
    const today = new Date().toISOString().slice(0, 10);
    const st = await Storage.getState();
    const prevCount = st.dailyScanDate === today ? (Number(st.dailyScanCount) || 0) : 0;
    await Storage.saveState({ dailyScanDate: today, dailyScanCount: prevCount + 1 });
  } catch { /* ignore */ }

  return { ok: true, ...(response || {}) };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || typeof message.type !== 'string') {
      sendResponse({ ok: false, error: 'Malformed message' });
      return;
    }

    // OCR messages are owned by the offscreen document. The service worker
    // only *forwards* them; it must not answer its own broadcast, otherwise
    // chrome.runtime.sendMessage can resolve with this "Unknown message
    // type" reply instead of the offscreen document's result.
    if (message.type.startsWith('OCR_')) {
      return; // let the offscreen listener handle it (returns its own response)
    }

    Logger.debug('[ServiceWorker] message:', message.type);

    try {
      switch (message.type) {
        case 'CONTENT_HELLO':
          sendResponse({
            ok: true,
            tabId: sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null
          });
          break;

        case 'CONTENT_UNLOADING': {
          // The scanning tab is going away; stop the scan cleanly instead of
          // leaving it RUNNING against a dead tab.
          const tabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
          const state = await Storage.getState();
          if (tabId !== null && state.scanTabId === tabId) {
            await Storage.saveState({ status: 'STOPPED', scanTabId: null });
          }
          sendResponse({ ok: true });
          break;
        }

        case 'START_EXTRACTION':
          sendResponse(await handleStart(message));
          break;

        case 'PAUSE_EXTRACTION':
        case 'RESUME_EXTRACTION':
        case 'STOP_EXTRACTION': {
          const tab = await resolveControlTab();
          if (tab) {
            const response = await sendToContentScript(tab.id, { type: message.type });
            sendResponse({ ok: true, ...(response || {}) });
            break;
          }
          if (message.type === 'STOP_EXTRACTION') {
            // No live scan tab - clear a stale RUNNING state instead of
            // leaving the popup stuck on a scan that cannot be stopped.
            const stoppedResults = await Storage.getResults();
            await Storage.saveState({
              status: 'STOPPED',
              scanTabId: null,
              uniqueRecords: stoppedResults.length,
              emailsFound: stoppedResults.filter((r) => (Array.isArray(r.emails) && r.emails.length) || r.email).length,
              inFlightRecord: null
            });
            sendResponse({ ok: true, status: 'STOPPED' });
            break;
          }
          throw new Error('Open a LinkedIn search-results page first.');
        }

        case 'CLEAR_RESULTS':
          const clearResult = await handleClear();
          sendResponse(clearResult.ok ? { ok: true } : { ok: false, error: clearResult.error });
          break;

        case 'GET_STATUS': {
          const state = await Storage.getState();
          // Probe the live scan owner (if any) for the freshest counters;
          // fall back to the storage-backed payload otherwise. Bounded
          // timeout keeps this cheap when no content script is present.
          const candidates = [await getLiveSearchTab(state.scanTabId)];
          if (!candidates[0]) {
            const active = await findLinkedInTab();
            if (active) {candidates.push(active);}
          }
          for (const tab of candidates) {
            if (!tab) {continue;}
            try {
              const response = await sendToContentScript(tab.id, { type: 'GET_STATUS' }, 1500);
              if (response && response.ok) {sendResponse(response); return;}
            } catch (error) {
              Logger.debug('[ServiceWorker] status probe failed:', error?.message || error);
            }
          }
          sendResponse(await buildStatusPayload());
          break;
        }

        case 'GET_RESULTS': {
          const results = await Storage.getResults();
          sendResponse({ ok: true, results });
          break;
        }

        case 'GET_EMAILS': {
          // Served from the in-memory results cache: cheap even when polled often.
          const emails = await collectStoredEmails();
          sendResponse({ ok: true, emails, count: emails.length });
          break;
        }

        case 'GET_SESSIONS': {
          const sessions = await Storage.listSessions();
          sendResponse({ ok: true, sessions });
          break;
        }

        case 'GET_SESSION': {
          const session = await Storage.getSession(message.sessionId);
          sendResponse({ ok: true, session });
          break;
        }

        case 'DELETE_SESSION': {
          await Storage.deleteSession(message.sessionId);
          sendResponse({ ok: true });
          break;
        }

        case 'CLEAR_SESSIONS': {
          await Storage.clearSessions();
          sendResponse({ ok: true });
          break;
        }

        case 'GET_ANALYTICS': {
          const analytics = await Storage.getAnalytics();
          sendResponse({ ok: true, analytics });
          break;
        }

        case 'EXPORT_BACKUP': {
          const backup = await Storage.exportBackup();
          sendResponse({ ok: true, backup });
          break;
        }

        case 'IMPORT_BACKUP': {
          try {
            const result = await Storage.importBackup(message.backup);
            sendResponse({ ok: true, ...result });
          } catch (error) {
            sendResponse({ ok: false, error: String(error?.message || error) });
          }
          break;
        }

        case 'GET_STORAGE_USAGE': {
          const usage = await Storage.getStorageUsage();
          sendResponse({ ok: true, usage });
          break;
        }

        case 'SAVE_SEARCH': {
          const ss = await Storage.saveSearch(message.search || {});
          sendResponse({ ok: true, search: ss });
          break;
        }

        case 'LIST_SAVED_SEARCHES': {
          const searches = await Storage.listSavedSearches();
          sendResponse({ ok: true, searches });
          break;
        }

        case 'GET_SAVED_SEARCH': {
          const ss = await Storage.getSavedSearch(message.id);
          sendResponse({ ok: true, search: ss });
          break;
        }

        case 'DELETE_SAVED_SEARCH': {
          await Storage.deleteSavedSearch(message.id);
          sendResponse({ ok: true });
          break;
        }

        case 'SEARCH_RECORDS': {
          const records = await Storage.searchRecords(message.query, message.filters);
          sendResponse({ ok: true, records, count: records.length });
          break;
        }

        case 'GET_DATA_INTELLIGENCE': {
          const intel = await Storage.getDataIntelligence();
          sendResponse({ ok: true, intel });
          break;
        }

        case 'EXPORT_SEARCH_RESULTS': {
          const content = await Storage.exportSearchResults(message.records, message.format);
          const state = await Storage.getState();
          const keyword = Helpers.safeFilename(Helpers.searchKeywordFromUrl(state.searchUrl || ''), 'linkedin');
          const ext = (message.format || 'json').toLowerCase();
          const mime = ext === 'csv' ? 'text/csv;charset=utf-8' : ext === 'txt' ? 'text/plain;charset=utf-8' : 'application/json;charset=utf-8';
          const result = await downloadFile(content, keyword + '-search-results.' + ext, mime, { saveAs: true });
          sendResponse(result);
          break;
        }

        case 'GET_COLLECTIONS': {
          const collections = await Storage.listCollections();
          sendResponse({ ok: true, collections });
          break;
        }

        case 'CREATE_COLLECTION': {
          const col = await Storage.createCollection(message.name, message.description);
          sendResponse({ ok: true, collection: col });
          break;
        }

        case 'RENAME_COLLECTION': {
          const col = await Storage.renameCollection(message.id, message.name);
          sendResponse({ ok: true, collection: col });
          break;
        }

        case 'DELETE_COLLECTION': {
          await Storage.deleteCollection(message.id);
          sendResponse({ ok: true });
          break;
        }

        case 'ADD_TO_COLLECTION': {
          const col = await Storage.addToCollection(message.id, message.postIds);
          sendResponse({ ok: true, collection: col });
          break;
        }

        case 'REMOVE_FROM_COLLECTION': {
          const col = await Storage.removeFromCollection(message.id, message.postIds);
          sendResponse({ ok: true, collection: col });
          break;
        }

        case 'GET_COLLECTION_STATS': {
          const stats = await Storage.getCollectionStats(message.id);
          sendResponse({ ok: true, stats });
          break;
        }

        case 'ARCHIVE_SESSION': {
          const archived = await Storage.archiveSession(message.sessionId);
          sendResponse({ ok: true, session: archived });
          break;
        }

        case 'LIST_ARCHIVED_SESSIONS': {
          const sessions = await Storage.listArchivedSessions();
          sendResponse({ ok: true, sessions });
          break;
        }

        case 'RESTORE_ARCHIVED_SESSION': {
          const session = await Storage.restoreArchivedSession(message.sessionId);
          sendResponse({ ok: true, session });
          break;
        }

        case 'DELETE_ARCHIVED_SESSION': {
          await Storage.deleteArchivedSession(message.sessionId);
          sendResponse({ ok: true });
          break;
        }

        case 'GET_DATA_QUALITY': {
          const quality = await Storage.getDataQuality();
          sendResponse({ ok: true, quality });
          break;
        }

        case 'BULK_REMOVE_RECORDS': {
          const result = await Storage.bulkRemoveRecords(message.postIds);
          sendResponse({ ok: true, ...result });
          break;
        }

        case 'FIND_DUPLICATES': {
          const result = await Storage.findDuplicates();
          sendResponse({ ok: true, ...result });
          break;
        }

        case 'CLEAR_EMAILS': {
          // Strip only email payloads; post records and dedupe keys are kept.
          await Storage.clearEmails();
          sendResponse({ ok: true, emailsFound: 0 });
          break;
        }

        case 'GET_EMAIL_DETAILS': {
          const details = await Storage.getEmailDetails(message.email);
          sendResponse({ ok: true, details });
          break;
        }

        case 'GET_EMAILS_WITH_SOURCES': {
          const emails = await Storage.getEmailsWithSources();
          sendResponse({ ok: true, emails });
          break;
        }

        case 'REMOVE_EMAILS': {
          const result = await Storage.removeEmails(message.emails || []);
          sendResponse({ ok: true, ...result });
          break;
        }

        case 'REMOVE_INVALID_EMAILS': {
          const result = await Storage.removeInvalidEmails();
          sendResponse({ ok: true, ...result });
          break;
        }

        case 'RESTORE_EMAILS': {
          const result = await Storage.restoreEmails();
          sendResponse({ ok: true, ...result });
          break;
        }

        case 'GET_SETTINGS': {
          const settings = await Storage.getSettings();
          sendResponse({ ok: true, settings });
          break;
        }

        case 'OCR_IMAGES': {
          const urls = Array.isArray(message.urls) ? message.urls : [];
          try {
            await ensureOffscreenDocument();
            const texts = [];
            for (const url of urls.slice(0, 4)) {
              try {
                const res = await chrome.runtime.sendMessage({ type: 'OCR_IMAGE', url, target: 'offscreen' });
                // The offscreen doc replies via the same runtime channel; but
                // chrome.runtime.sendMessage from SW to offscreen is not direct.
                // Fall back to a direct offscreen message using chrome.runtime.
                texts.push(res && res.ok ? (res.text || '') : '');
              } catch (error) {
                Logger.debug('[ServiceWorker] OCR forward failed:', error?.message || error);
                texts.push('');
              }
            }
            sendResponse({ ok: true, texts });
          } catch (error) {
            sendResponse({ ok: false, error: String(error?.message || error), texts: [] });
          }
          break;
        }

        case 'SAVE_SETTINGS': {
          const patch = {
            scrollLimit: clampInt(message.settings?.scrollLimit, 1, 1000, Storage.DEFAULT_SETTINGS.scrollLimit),
            scrollDelay: clampInt(message.settings?.scrollDelay, 500, 10000, Storage.DEFAULT_SETTINGS.scrollDelay)
          };
          if (typeof message.settings?.ocrImages === 'boolean') {
            patch.ocrImages = message.settings.ocrImages;
          }
          if (typeof message.settings?.dailyCap !== 'undefined') {
            patch.dailyCap = Math.min(100, Math.max(0, Number(message.settings.dailyCap) || 0));
          }
          const settings = await Storage.saveSettings(patch);
          sendResponse({ ok: true, settings });
          break;
        }

        case 'EXPORT_CSV':
        case 'EXPORT_JSON':
        case 'EXPORT_HTML': {
          sendResponse(await handleExport(message));
          break;
        }

        case 'EXPORT_EMAILS_TXT':
        case 'EXPORT_EMAILS_CSV':
        case 'EXPORT_EMAILS_JSON': {
          sendResponse(await handleEmailExport(message));
          break;
        }

        case 'EXPORT_SELECTED_EMAILS': {
          const selectedEmails = (message.emails || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean);
          if (selectedEmails.length === 0) {
            sendResponse({ ok: false, error: 'No emails selected.' });
            break;
          }
          const unique = [...new Set(selectedEmails)];
          const state = await Storage.getState();
          const keyword = Helpers.safeFilename(Helpers.searchKeywordFromUrl(state.searchUrl || ''), 'linkedin');
          const content = EmailCleaner.buildEmailTxt(unique);
          const result = await downloadFile(content, keyword + '-selected-emails.txt', 'text/plain;charset=utf-8', { saveAs: true });
          sendResponse(result);
          break;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
      }
    } catch (error) {
      Logger.error('[ServiceWorker] handler error:', error?.message || error);
      sendResponse({ ok: false, error: String(error?.message || error) });
    }
  })();
  // Keep the async response channel open.
  return true;
});

Logger.info('[ServiceWorker] initialized');
