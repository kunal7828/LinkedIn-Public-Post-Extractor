/**
 * LLPE - Storage
 * -----------------------------------------------
 * Results are stored in IndexedDB (object store `results`) for
 * scalable, append-only persistence. Scanner state and settings
 * remain in chrome.storage.local (small, frequently patched).
 *
 * Cross-context consistency:
 *   Each context keeps an in-memory cache. A version counter in
 *   chrome.storage.local (`llpe_results_version_v30`) is bumped on
 *   every append/clear so other contexts (service worker, other tabs)
 *   re-read from IndexedDB instead of serving stale data.
 *
 * One-time migration:
 *   Records previously saved to chrome.storage.local
 *   (`llpe_results_v30`) are imported into IndexedDB on first load.
 *
 * Namespace:
 *   globalThis.LLPE.Storage
 */
(function registerStorage(global) {
  'use strict';

  const NS = (global.LLPE = global.LLPE || {});

  const DB_NAME = 'llpe';
  const DB_VERSION = 4;
  const STORE = 'results';
  const SESSIONS_STORE = 'sessions';
  const SAVED_SEARCHES_STORE = 'saved_searches';
  const COLLECTIONS_STORE = 'collections';
  const ARCHIVED_SESSIONS_STORE = 'archived_sessions';
  const RESULTS_KEY_LEGACY = 'llpe_results_v30';
  const STATE_KEY = 'llpe_state_v30';
  const SETTINGS_KEY = 'llpe_settings_v30';
  const VERSION_KEY = 'llpe_results_version_v30';

  const DEFAULT_SETTINGS = {
    scrollLimit: 100,
    scrollDelay: 2000,
    ocrImages: false,
    dailyCap: 0
  };

  const DEFAULT_STATE = {
    status: 'IDLE',
    postsFound: 0,
    postsProcessed: 0,
    uniqueRecords: 0,
    emailsFound: 0,
    currentAuthor: '',
    searchUrl: '',
    startedAt: '',
    completedAt: '',
    error: '',
    processedIds: [],
    scanTabId: null,
    scrollCount: 0,
    scrollLimit: 0,
    inFlightRecord: null,
    dailyScanDate: '',
    dailyScanCount: 0
  };

  function hasChromeStorage() {
    return typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
  }

  function hasIndexedDB() {
    return typeof indexedDB !== 'undefined';
  }

  function logError(...args) {
    if (NS.Logger) {NS.Logger.error(...args);} else {console.error(...args);}
  }

  /* ------------------------------------------------------------------ */
  /* IndexedDB helpers                                                   */
  /* ------------------------------------------------------------------ */
  /** Open IndexedDB with retry + exponential backoff (R-7). */
  function openDBWithRetry(attempt) {
    attempt = attempt || 0;
    return new Promise((resolve, reject) => {
      if (!hasIndexedDB()) {reject(new Error('IndexedDB unavailable')); return;}
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
          store.createIndex('postId', 'postId', { unique: false });
          store.createIndex('postUrl', 'postUrl', { unique: false });
          store.createIndex('searchKeyword', 'searchKeyword', { unique: false });
          store.createIndex('authorName', 'authorName', { unique: false });
          store.createIndex('isHiring', 'isHiring', { unique: false });
          store.createIndex('extractedAt', 'extractedAt', { unique: false });
        } else {
          // v3: add indexes for search/filter performance on existing stores
          try {
            const store = req.transaction.objectStore(STORE);
            if (!store.indexNames.contains('authorName')) { store.createIndex('authorName', 'authorName', { unique: false }); }
            if (!store.indexNames.contains('isHiring')) { store.createIndex('isHiring', 'isHiring', { unique: false }); }
            if (!store.indexNames.contains('extractedAt')) { store.createIndex('extractedAt', 'extractedAt', { unique: false }); }
          } catch (_e) { /* index creation may fail on some browsers; non-fatal */ }
        }
        // v2: sessions store for extraction history
        if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
          const sStore = db.createObjectStore(SESSIONS_STORE, { keyPath: 'sessionId' });
          sStore.createIndex('keyword', 'keyword', { unique: false });
          sStore.createIndex('startedAt', 'startedAt', { unique: false });
          sStore.createIndex('status', 'status', { unique: false });
        }
        // v3: saved searches store
        if (!db.objectStoreNames.contains(SAVED_SEARCHES_STORE)) {
          const ssStore = db.createObjectStore(SAVED_SEARCHES_STORE, { keyPath: 'id' });
          ssStore.createIndex('name', 'name', { unique: false });
          ssStore.createIndex('createdAt', 'createdAt', { unique: false });
        }
        // v4: collections store
        if (!db.objectStoreNames.contains(COLLECTIONS_STORE)) {
          const cStore = db.createObjectStore(COLLECTIONS_STORE, { keyPath: 'id' });
          cStore.createIndex('name', 'name', { unique: false });
          cStore.createIndex('createdAt', 'createdAt', { unique: false });
        }
        // v4: archived sessions store
        if (!db.objectStoreNames.contains(ARCHIVED_SESSIONS_STORE)) {
          const aStore = db.createObjectStore(ARCHIVED_SESSIONS_STORE, { keyPath: 'sessionId' });
          aStore.createIndex('keyword', 'keyword', { unique: false });
          aStore.createIndex('startedAt', 'startedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((error) => {
      if (attempt >= 2) {throw error;}
      const delay = 50 * Math.pow(2, attempt);
      logError(`[Storage] openDB attempt ${attempt + 1} failed:`, error?.message || error);
      return new Promise((resolve) => setTimeout(resolve, delay)).then(() => openDBWithRetry(attempt + 1));
    });
  }

  function openDB() {
    return openDBWithRetry(0);
  }

  /** Retry wrapper for IndexedDB operations (R-7). */
  function withRetry(label, fn, attempts) {
    attempts = attempts || 3;
    return new Promise((resolve, reject) => {
      let lastError = null;
      const tryOnce = (n) => {
        fn().then(resolve).catch((error) => {
          lastError = error;
          if (n >= attempts - 1) {
            logError(`[Storage] ${label} failed after ${attempts} attempts:`, error?.message || error);
            reject(lastError);
            return;
          }
          const delay = 50 * Math.pow(2, n);
          logError(`[Storage] ${label} attempt ${n + 1} failed, retrying in ${delay}ms:`, error?.message || error);
          setTimeout(() => tryOnce(n + 1), delay);
        });
      };
      tryOnce(0);
    });
  }

  function idbGetAll() {
    return withRetry('idbGetAll', () => openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const store = tx.objectStore(STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    })));
  }

  function idbAdd(record) {
    return withRetry('idbAdd', () => openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const req = store.add(record);
      let result = null;
      req.onsuccess = () => { result = req.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('add transaction aborted'));
    })));
  }

  function idbClear() {
    return withRetry('idbClear', () => openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const req = store.clear();
      req.onsuccess = () => { /* wait for tx.oncomplete */ };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('clear transaction aborted'));
    })));
  }

  /** Cheap count without loading records (IndexedDB count query). */
  function idbCount() {
    return withRetry('idbCount', () => openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const store = tx.objectStore(STORE);
      const req = store.count();
      req.onsuccess = () => resolve(Number(req.result) || 0);
      req.onerror = () => reject(req.error);
    })));
  }

  /**
   * Strip email data from every stored record, in place.
   * Used by the email console "Clear List" action: post records,
   * dedupe keys and all other fields are preserved - only the
   * `email` / `emails` payloads are removed. A version bump makes
   * other contexts (service worker, popup) re-read from IndexedDB.
   */
  function idbStripEmails() {
    return withRetry('idbStripEmails', () => openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const req = store.openCursor();
      req.onsuccess = (event) => {
        const cursor = event.target.result;
        if (!cursor) {return;}
        const value = cursor.value || {};
        const hadEmail = (Array.isArray(value.emails) && value.emails.length > 0) || !!value.email;
        if (hadEmail) {
          cursor.update({ ...value, email: '', emails: [] });
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('strip transaction aborted'));
    })));
  }

  /* ------------------------------------------------------------------ */
  /* Results cache + version sync                                        */
  /* ------------------------------------------------------------------ */
  const cache = { loaded: false, records: [], version: 0, dedupeKeys: null, degraded: false };

  async function getStoredVersion() {
    if (!hasChromeStorage()) {return cache.version;}
    const data = await chrome.storage.local.get({ [VERSION_KEY]: 0 });
    return Number(data[VERSION_KEY]) || 0;
  }

  async function bumpVersion() {
    const next = (await getStoredVersion()) + 1;
    cache.version = next;
    cache.loaded = true;
    if (hasChromeStorage()) {
      await chrome.storage.local.set({ [VERSION_KEY]: next });
    }
  }

  async function migrateLegacy() {
    if (!hasChromeStorage()) {return;}
    const data = await chrome.storage.local.get({ [RESULTS_KEY_LEGACY]: [] });
    const legacy = Array.isArray(data[RESULTS_KEY_LEGACY]) ? data[RESULTS_KEY_LEGACY] : [];
    if (legacy.length === 0) {return;}
    const existing = await idbGetAll();
    if (existing.length > 0) {return;} // already migrated
    for (const record of legacy) {
      try {await idbAdd(record);} catch (error) {logError('[Storage] migration add failed:', error?.message || error);}
    }
    // drop legacy key after successful migration
    try {await chrome.storage.local.remove(RESULTS_KEY_LEGACY);} catch { /* ignore */ }
  }

  async function getResults() {
    const storedVer = await getStoredVersion();
    if (cache.loaded && cache.version === storedVer) {
      return cache.records;
    }
    // migrate legacy data on first read
    try {
      const existing = await idbGetAll();
      if (existing.length === 0) {await migrateLegacy();}
    } catch (error) {
      logError('[Storage] idb read/migrate failed:', error?.message || error);
    }
    const records = await idbGetAll().catch((error) => {
      logError('[Storage] getResults failed after retries:', error?.message || error);
      cache.degraded = true;
      return cache.records.length ? cache.records : [];
    });
    cache.records = Array.isArray(records) ? records : [];
    cache.loaded = true;
    cache.version = storedVer;
    cache.degraded = false;
    // Build a dedupe-key Set for O(1) duplicate checks in appendResult.
    const deduper = NS.Deduplicator;
    cache.dedupeKeys = new Set();
    if (deduper) {
      for (const r of cache.records) {
        const k = deduper.buildDedupeKey(r);
        if (k) {cache.dedupeKeys.add(k);}
      }
    } else {
      for (const r of cache.records) {
        if (r.postId) {cache.dedupeKeys.add(`id:${String(r.postId).trim().toLowerCase()}`);}
      }
    }
    return cache.records;
  }

  /**
   * Return only the number of stored results, without loading the records.
   * Used by status builders where only the count matters (avoids pulling
   * potentially large record payloads into memory on the hot path).
   */
  async function getResultsCount() {
    const storedVer = await getStoredVersion();
    if (cache.loaded && cache.version === storedVer) {
      return cache.records.length;
    }
    try {
      return await idbCount();
    } catch (error) {
      logError('[Storage] idb count failed:', error?.message || error);
      return 0;
    }
  }

  function isDegraded() {
    return !!cache.degraded;
  }

  async function getState() {
    if (!hasChromeStorage()) {return { ...DEFAULT_STATE };}
    const data = await chrome.storage.local.get({ [STATE_KEY]: DEFAULT_STATE });
    return { ...DEFAULT_STATE, ...(data[STATE_KEY] || {}) };
  }

  async function getSettings() {
    if (!hasChromeStorage()) {return { ...DEFAULT_SETTINGS };}
    const data = await chrome.storage.local.get({ [SETTINGS_KEY]: DEFAULT_SETTINGS });
    return { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] || {}) };
  }

  async function saveState(patch) {
    if (!hasChromeStorage()) {return;}
    const current = await getState();
    const next = { ...current, ...patch };
    await chrome.storage.local.set({ [STATE_KEY]: next });
    return next;
  }

  async function saveSettings(patch) {
    if (!hasChromeStorage()) {return;}
    const current = await getSettings();
    const next = { ...current, ...patch };
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    return next;
  }

  async function appendResult(record) {
    const results = await getResults();
    const deduper = NS.Deduplicator;
    const dedupeKey = deduper ? deduper.buildDedupeKey(record) : null;
    // O(1) duplicate check via cached Set instead of O(n) results.some().
    let duplicate = false;
    if (dedupeKey) {
      if (!cache.dedupeKeys) {
        cache.dedupeKeys = new Set(results.map((r) => (deduper ? deduper.buildDedupeKey(r) : null)).filter(Boolean));
      }
      duplicate = cache.dedupeKeys.has(dedupeKey);
    } else {
      duplicate = results.some((r) => r.postId === record.postId);
    }
    if (duplicate) {return { added: false, results };}
    try {
      await idbAdd(record);
    } catch (error) {
      logError('[Storage] idb add failed:', error?.message || error);
      return { added: false, results };
    }
    results.push(record);
    cache.records = results;
    if (dedupeKey && cache.dedupeKeys) {cache.dedupeKeys.add(dedupeKey);}
    await bumpVersion();
    return { added: true, results };
  }

  async function flushResults() {
    // IndexedDB writes are durable on append; nothing to flush.
    // Kept for API compatibility with content script / service worker.
    return true;
  }

  function scheduleFlush() {
    // no-op: appends are durable
  }

  async function clearEmails() {
    try {
      await idbStripEmails();
    } catch (error) {
      logError('[Storage] strip emails failed:', error?.message || error);
    }
    // Keep the in-memory cache consistent with what IndexedDB now holds.
    if (cache.loaded) {
      cache.records = cache.records.map((record) => ({ ...record, email: '', emails: [] }));
    }
    try {
      await saveState({ emailsFound: 0 });
    } catch { /* state patch is best-effort */ }
    await bumpVersion();
    return true;
  }

  async function clearAll() {
    let cleared = false;
    try {
      await idbClear();
      const remaining = await idbCount().catch(() => -1);
      if (remaining > 0) {
        logError('[Storage] idbClear reported success but store still has', remaining, 'records');
        throw new Error('IndexedDB clear verification failed: ' + remaining + ' records remain');
      }
      cleared = true;
    } catch (error) {
      logError('[Storage] idb clear failed:', error?.message || error);
    }
    if (!cleared) {
      logError('[Storage] clearAll aborted: IndexedDB deletion did not complete');
      return false;
    }
    cache.records = [];
    cache.loaded = true;
    cache.version = 0;
    cache.dedupeKeys = new Set();
    cache.degraded = false;
    if (hasChromeStorage()) {
      await chrome.storage.local.set({ [VERSION_KEY]: 0 });
      await chrome.storage.local.remove([STATE_KEY, RESULTS_KEY_LEGACY]);
    }
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Sessions (extraction history)                                      */
  /* ------------------------------------------------------------------ */
  function idbSessionsGetAll() {
    return openDB().then((db) => new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(SESSIONS_STORE)) {resolve([]); return;}
      const tx = db.transaction(SESSIONS_STORE, 'readonly');
      const store = tx.objectStore(SESSIONS_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    }));
  }

  function idbSessionPut(session) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(SESSIONS_STORE, 'readwrite');
      const store = tx.objectStore(SESSIONS_STORE);
      const req = store.put(session);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    }));
  }

  function idbSessionDelete(sessionId) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(SESSIONS_STORE)) {resolve(); return;}
      const tx = db.transaction(SESSIONS_STORE, 'readwrite');
      const store = tx.objectStore(SESSIONS_STORE);
      const req = store.delete(sessionId);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    }));
  }

  function idbSessionsClear() {
    return openDB().then((db) => new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(SESSIONS_STORE)) {resolve(); return;}
      const tx = db.transaction(SESSIONS_STORE, 'readwrite');
      const store = tx.objectStore(SESSIONS_STORE);
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    }));
  }

  async function createSession(session) {
    const s = Object.assign({}, session, { sessionId: session.sessionId || ('ses-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)) });
    try { await idbSessionPut(s); } catch (e) { logError('[Storage] createSession failed:', e?.message || e); }
    await bumpVersion();
    return s;
  }

  async function updateSession(sessionId, patch) {
    const sessions = await idbSessionsGetAll().catch(() => []);
    const existing = sessions.find((s) => s.sessionId === sessionId);
    if (!existing) {return null;}
    const updated = Object.assign({}, existing, patch, { updatedAt: new Date().toISOString() });
    try { await idbSessionPut(updated); } catch (e) { logError('[Storage] updateSession failed:', e?.message || e); }
    await bumpVersion();
    return updated;
  }

  async function getSession(sessionId) {
    const sessions = await idbSessionsGetAll().catch(() => []);
    return sessions.find((s) => s.sessionId === sessionId) || null;
  }

  async function listSessions() {
    return (await idbSessionsGetAll().catch(() => [])).sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  }

  async function deleteSession(sessionId) {
    try { await idbSessionDelete(sessionId); } catch (e) { logError('[Storage] deleteSession failed:', e?.message || e); }
    await bumpVersion();
    return true;
  }

  async function clearSessions() {
    try { await idbSessionsClear(); } catch (e) { logError('[Storage] clearSessions failed:', e?.message || e); }
    await bumpVersion();
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Analytics aggregation                                               */
  /* ------------------------------------------------------------------ */
  async function getAnalytics() {
    const results = await getResults();
    const sessions = await listSessions();
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const uniqueEmails = new Set();
    const uniqueAuthors = new Set();
    let hiringCount = 0;
    let todayCount = 0;
    let weekCount = 0;

    for (const r of results) {
      if (Array.isArray(r.emails)) { r.emails.forEach((e) => { if (e) uniqueEmails.add(String(e).toLowerCase()); }); }
      if (r.email) { uniqueEmails.add(String(r.email).toLowerCase()); }
      if (r.authorName) { uniqueAuthors.add(r.authorName); }
      if (r.isHiring === true || (typeof r.isHiring === 'undefined' && /hiring/i.test(r.postText || ''))) { hiringCount++; }
      const extracted = r.extractedAt ? new Date(r.extractedAt) : null;
      if (extracted && !isNaN(extracted.getTime())) {
        if (extracted.toISOString().slice(0, 10) === todayStr) { todayCount++; }
        if (extracted >= weekAgo) { weekCount++; }
      }
    }

    // Keyword aggregation
    const keywordMap = {};
    for (const r of results) {
      const kw = String(r.searchKeyword || 'unknown').trim() || 'unknown';
      if (!keywordMap[kw]) { keywordMap[kw] = { keyword: kw, posts: 0, emails: 0, hiring: 0 }; }
      keywordMap[kw].posts++;
      const recEmails = new Set([...(Array.isArray(r.emails) ? r.emails : []), ...(r.email ? [r.email] : [])].map((e) => String(e).toLowerCase())).size;
      keywordMap[kw].emails += recEmails;
      if (r.isHiring === true) { keywordMap[kw].hiring++; }
    }

    // Daily activity (last 14 days)
    const dailyMap = {};
    for (let i = 13; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      dailyMap[d.toISOString().slice(0, 10)] = 0;
    }
    for (const r of results) {
      if (r.extractedAt) {
        const day = String(r.extractedAt).slice(0, 10);
        if (dailyMap[day] !== undefined) { dailyMap[day]++; }
      }
    }

    return {
      totalPosts: results.length,
      totalEmails: uniqueEmails.size,
      totalAuthors: uniqueAuthors.size,
      totalHiring: hiringCount,
      totalSessions: sessions.length,
      todayCount,
      weekCount,
      keywordStats: Object.values(keywordMap).sort((a, b) => b.posts - a.posts),
      dailyActivity: Object.entries(dailyMap).map(([date, count]) => ({ date, count })),
      completedSessions: sessions.filter((s) => s.status === 'COMPLETED').length,
      runningSessions: sessions.filter((s) => s.status === 'RUNNING').length,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Backup / Restore                                                    */
  /* ------------------------------------------------------------------ */
  async function exportBackup() {
    const results = await getResults();
    const sessions = await listSessions();
    const state = await getState();
    const settings = await getSettings();
    return JSON.stringify({
      version: '3.2.0',
      exportedAt: new Date().toISOString(),
      results,
      sessions,
      state: { postsFound: state.postsFound, postsProcessed: state.postsProcessed, emailsFound: state.emailsFound, uniqueRecords: state.uniqueRecords },
      settings,
    }, null, 2);
  }

  async function importBackup(jsonStr) {
    let data;
    try { data = JSON.parse(jsonStr); } catch (e) { throw new Error('Invalid JSON: ' + (e?.message || e)); }
    if (!data || typeof data !== 'object') { throw new Error('Backup must be a JSON object'); }
    if (!Array.isArray(data.results)) { throw new Error('Backup missing results array'); }
    // Validate each result has at least postId or postUrl
    for (const r of data.results) {
      if (!r || typeof r !== 'object') { throw new Error('Invalid result record'); }
      if (!r.postId && !r.postUrl) { throw new Error('Result record missing postId/postUrl'); }
    }
    // Merge: add results that don't already exist (by dedupe key)
    const existing = await getResults();
    const deduper = NS.Deduplicator;
    let added = 0, skipped = 0;
    for (const r of data.results) {
      const key = deduper ? deduper.buildDedupeKey(r) : r.postId;
      const isDup = deduper
        ? existing.some((e) => deduper.buildDedupeKey(e) === key)
        : existing.some((e) => e.postId === r.postId);
      if (isDup) { skipped++; continue; }
      try { await idbAdd(r); existing.push(r); added++; } catch (e) { logError('[Storage] importBackup add failed:', e?.message || e); }
    }
    cache.records = existing;
    cache.loaded = true;
    await bumpVersion();
    // Restore sessions if present
    if (Array.isArray(data.sessions)) {
      for (const s of data.sessions) {
        if (s && s.sessionId) {
          const sessions = await idbSessionsGetAll().catch(() => []);
          if (!sessions.some((x) => x.sessionId === s.sessionId)) {
            try { await idbSessionPut(s); } catch (e) { logError('[Storage] importBackup session failed:', e?.message || e); }
          }
        }
      }
      await bumpVersion();
    }
    // Restore settings if present
    if (data.settings && typeof data.settings === 'object') {
      try { await saveSettings(data.settings); } catch (e) { logError('[Storage] importBackup settings failed:', e?.message || e); }
    }
    return { added, skipped, total: data.results.length };
  }

  async function getStorageUsage() {
    const results = await getResults();
    const sessions = await listSessions();
    const bytes = JSON.stringify(results).length + JSON.stringify(sessions).length;
    return {
      resultCount: results.length,
      sessionCount: sessions.length,
      estimatedBytes: bytes,
      estimatedMB: (bytes / (1024 * 1024)).toFixed(2),
    };
  }

  /* ------------------------------------------------------------------ */
  /* Email management (v3.3.0)                                          */
  /* ------------------------------------------------------------------ */

  /** Get source records for a specific email address. */
  async function getEmailDetails(email) {
    const target = String(email || '').trim().toLowerCase();
    if (!target) { return []; }
    const results = await getResults();
    const out = [];
    for (const r of results) {
      const emails = [];
      if (Array.isArray(r.emails)) { emails.push(...r.emails); }
      if (r.email) { emails.push(r.email); }
      const cleaned = emails.map((e) => String(e).trim().toLowerCase());
      if (cleaned.includes(target)) {
        out.push({
          email: target,
          authorName: r.authorName || '',
          authorProfileUrl: r.authorProfileUrl || '',
          postUrl: r.postUrl || '',
          postId: r.postId || '',
          searchKeyword: r.searchKeyword || '',
          extractedAt: r.extractedAt || '',
          postText: r.postText || '',
          isHiring: !!r.isHiring,
        });
      }
    }
    return out;
  }

  /** Get all emails with their source record counts. */
  async function getEmailsWithSources() {
    const results = await getResults();
    const map = new Map();
    for (const r of results) {
      const emails = [];
      if (Array.isArray(r.emails)) { emails.push(...r.emails); }
      if (r.email) { emails.push(r.email); }
      const seen = new Set();
      for (const raw of emails) {
        const e = String(raw || '').trim().toLowerCase();
        if (!e || seen.has(e)) { continue; }
        seen.add(e);
        if (!map.has(e)) {
          map.set(e, {
            email: e,
            count: 0,
            authors: new Set(),
            keywords: new Set(),
            hiring: false,
            firstSeen: r.extractedAt || '',
            postUrls: [],
          });
        }
        const entry = map.get(e);
        entry.count++;
        if (r.authorName) { entry.authors.add(r.authorName); }
        if (r.searchKeyword) { entry.keywords.add(r.searchKeyword); }
        if (r.isHiring) { entry.hiring = true; }
        if (r.postUrl) { entry.postUrls.push(r.postUrl); }
        if (r.extractedAt && (!entry.firstSeen || r.extractedAt < entry.firstSeen)) {
          entry.firstSeen = r.extractedAt;
        }
      }
    }
    // Convert Sets to arrays for serialization
    return Array.from(map.values()).map((e) => ({
      email: e.email,
      count: e.count,
      authors: Array.from(e.authors),
      keywords: Array.from(e.keywords),
      hiring: e.hiring,
      firstSeen: e.firstSeen,
      postUrls: e.postUrls,
    })).sort((a, b) => a.email.localeCompare(b.email));
  }

  /** Remove specific email payloads from records. */
  async function removeEmails(emailsToRemove) {
    const targets = new Set((emailsToRemove || []).map((e) => String(e).trim().toLowerCase()));
    if (targets.size === 0) { return { removed: 0 }; }
    let removed = 0;
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const req = store.openCursor();
        req.onsuccess = (event) => {
          const cursor = event.target.result;
          if (!cursor) { return; }
          const value = cursor.value || {};
          let changed = false;
          if (Array.isArray(value.emails)) {
            const before = value.emails.length;
            value.emails = value.emails.filter((e) => !targets.has(String(e).trim().toLowerCase()));
            if (value.emails.length !== before) { changed = true; removed += (before - value.emails.length); }
          }
          if (value.email && targets.has(String(value.email).trim().toLowerCase())) {
            value.email = value.emails && value.emails.length ? value.emails[0] : '';
            changed = true;
            removed++;
          }
          if (changed) { cursor.update(value); }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('abort'));
      });
    } catch (error) {
      logError('[Storage] removeEmails failed:', error?.message || error);
    }
    // Update cache
    if (cache.loaded) {
      cache.records = cache.records.map((r) => {
        if (Array.isArray(r.emails)) {
          r.emails = r.emails.filter((e) => !targets.has(String(e).trim().toLowerCase()));
        }
        if (r.email && targets.has(String(r.email).trim().toLowerCase())) {
          r.email = (r.emails && r.emails.length) ? r.emails[0] : '';
        }
        return r;
      });
    }
    // Update emailsFound in state
    try {
      const results = await getResults();
      await saveState({ emailsFound: results.filter((r) => (Array.isArray(r.emails) && r.emails.length) || r.email).length });
    } catch (_e) { /* best effort */ }
    await bumpVersion();
    return { removed };
  }

  /** Restore email payloads from stored post text (re-extract). */
  async function restoreEmails() {
    let restored = 0;
    const deduper = NS.EmailExtractor;
    if (!deduper || !deduper.extractEmails) { return { restored: 0, error: 'EmailExtractor not available' }; }
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const req = store.openCursor();
        req.onsuccess = (event) => {
          const cursor = event.target.result;
          if (!cursor) { return; }
          const value = cursor.value || {};
          if ((!Array.isArray(value.emails) || value.emails.length === 0) && !value.email) {
            const emails = deduper.extractEmails((value.postText || '') + '\n' + (value.authorHeadline || ''));
            if (emails.length > 0) {
              value.emails = emails;
              value.email = emails[0];
              cursor.update(value);
              restored++;
            }
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (error) {
      logError('[Storage] restoreEmails failed:', error?.message || error);
    }
    if (cache.loaded) { cache.loaded = false; }
    await bumpVersion();
    return { restored };
  }

  /** Remove invalid email payloads from records. */
  async function removeInvalidEmails() {
    const cleaner = NS.EmailCleaner;
    if (!cleaner || !cleaner.isValidEmail) { return { removed: 0 }; }
    let removed = 0;
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const req = store.openCursor();
        req.onsuccess = (event) => {
          const cursor = event.target.result;
          if (!cursor) { return; }
          const value = cursor.value || {};
          let changed = false;
          if (Array.isArray(value.emails)) {
            const before = value.emails.length;
            value.emails = value.emails.filter((e) => cleaner.isValidEmail(e));
            if (value.emails.length !== before) { changed = true; removed += (before - value.emails.length); }
          }
          if (value.email && !cleaner.isValidEmail(value.email)) {
            value.email = (value.emails && value.emails.length) ? value.emails[0] : '';
            changed = true;
            removed++;
          }
          if (changed) { cursor.update(value); }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (error) {
      logError('[Storage] removeInvalidEmails failed:', error?.message || error);
    }
    if (cache.loaded) { cache.loaded = false; }
    await bumpVersion();
    return { removed };
  }

  /* ------------------------------------------------------------------ */
  /* Saved searches (v3.4.0)                                            */
  /* ------------------------------------------------------------------ */
  function idbSavedSearchesGetAll() {
    return openDB().then((db) => new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(SAVED_SEARCHES_STORE)) {resolve([]); return;}
      const tx = db.transaction(SAVED_SEARCHES_STORE, 'readonly');
      const store = tx.objectStore(SAVED_SEARCHES_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    }));
  }

  function idbSavedSearchPut(ss) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(SAVED_SEARCHES_STORE, 'readwrite');
      const store = tx.objectStore(SAVED_SEARCHES_STORE);
      const req = store.put(ss);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    }));
  }

  function idbSavedSearchDelete(id) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(SAVED_SEARCHES_STORE)) {resolve(); return;}
      const tx = db.transaction(SAVED_SEARCHES_STORE, 'readwrite');
      const store = tx.objectStore(SAVED_SEARCHES_STORE);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    }));
  }

  async function saveSearch(search) {
    const s = Object.assign({}, search, { id: search.id || ('ss-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)), createdAt: search.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() });
    try { await idbSavedSearchPut(s); } catch (e) { logError('[Storage] saveSearch failed:', e?.message || e); }
    await bumpVersion();
    return s;
  }

  async function listSavedSearches() {
    return (await idbSavedSearchesGetAll().catch(() => [])).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }

  async function getSavedSearch(id) {
    const all = await idbSavedSearchesGetAll().catch(() => []);
    return all.find((s) => s.id === id) || null;
  }

  async function deleteSavedSearch(id) {
    try { await idbSavedSearchDelete(id); } catch (e) { logError('[Storage] deleteSavedSearch failed:', e?.message || e); }
    await bumpVersion();
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Search & filtering (v3.4.0)                                        */
  /* ------------------------------------------------------------------ */
  async function searchRecords(query, filters) {
    const q = String(query || '').trim().toLowerCase();
    const f = filters || {};
    const results = await getResults();
    const out = [];
    for (const r of results) {
      // Text search across multiple fields
      if (q) {
        const haystack = [
          r.postText, r.authorName, r.authorHeadline, r.searchKeyword,
          r.postUrl, r.postId,
          ...(Array.isArray(r.emails) ? r.emails : []),
          r.email || '',
        ].join(' ').toLowerCase();
        if (!haystack.includes(q)) { continue; }
      }
      // Date range filter
      if (f.startDate) {
        const d = r.extractedAt ? new Date(r.extractedAt) : null;
        if (!d || isNaN(d.getTime()) || d < new Date(f.startDate)) { continue; }
      }
      if (f.endDate) {
        const d = r.extractedAt ? new Date(r.extractedAt) : null;
        if (!d || isNaN(d.getTime()) || d > new Date(f.endDate)) { continue; }
      }
      // Keyword filter
      if (f.keyword) {
        if (String(r.searchKeyword || '').toLowerCase() !== String(f.keyword).toLowerCase()) { continue; }
      }
      // Domain filter (email domain)
      if (f.domain) {
        const emails = [...(Array.isArray(r.emails) ? r.emails : []), ...(r.email ? [r.email] : [])];
        const hasDomain = emails.some((e) => String(e).toLowerCase().includes('@' + String(f.domain).toLowerCase()));
        if (!hasDomain) { continue; }
      }
      // Hiring filter
      if (f.hiringOnly === true && !r.isHiring) { continue; }
      if (f.hiringOnly === false && r.isHiring) { continue; }
      // Email presence filter
      if (f.withEmails === true && !((Array.isArray(r.emails) && r.emails.length) || r.email)) { continue; }
      if (f.withEmails === false && ((Array.isArray(r.emails) && r.emails.length) || r.email)) { continue; }
      out.push(r);
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Data intelligence (v3.4.0)                                         */
  /* ------------------------------------------------------------------ */
  async function getDataIntelligence() {
    const results = await getResults();
    const sessions = await listSessions();

    // Top domains
    const domainMap = {};
    for (const r of results) {
      const emails = [...(Array.isArray(r.emails) ? r.emails : []), ...(r.email ? [r.email] : [])];
      const seen = new Set();
      for (const e of emails) {
        const domain = String(e).split('@')[1];
        if (!domain) { continue; }
        const d = domain.toLowerCase();
        if (seen.has(d)) { continue; }
        seen.add(d);
        if (!domainMap[d]) { domainMap[d] = { domain: d, count: 0, emails: 0 }; }
        domainMap[d].count++;
        domainMap[d].emails += emails.filter((x) => String(x).toLowerCase().endsWith('@' + d)).length;
      }
    }
    const topDomains = Object.values(domainMap).sort((a, b) => b.count - a.count).slice(0, 10);

    // Top hiring keywords
    const hiringKwMap = {};
    for (const r of results) {
      if (!r.isHiring) { continue; }
      const kw = String(r.searchKeyword || 'unknown').trim() || 'unknown';
      if (!hiringKwMap[kw]) { hiringKwMap[kw] = { keyword: kw, count: 0 }; }
      hiringKwMap[kw].count++;
    }
    const topHiringKeywords = Object.values(hiringKwMap).sort((a, b) => b.count - a.count).slice(0, 10);

    // Authors with multiple posts
    const authorMap = {};
    for (const r of results) {
      if (!r.authorName) { continue; }
      if (!authorMap[r.authorName]) { authorMap[r.authorName] = { author: r.authorName, count: 0, profileUrl: r.authorProfileUrl || '' }; }
      authorMap[r.authorName].count++;
    }
    const multiPostAuthors = Object.values(authorMap).filter((a) => a.count > 1).sort((a, b) => b.count - a.count).slice(0, 10);

    // Keywords generating most unique emails
    const kwEmailMap = {};
    for (const r of results) {
      const kw = String(r.searchKeyword || 'unknown').trim() || 'unknown';
      if (!kwEmailMap[kw]) { kwEmailMap[kw] = { keyword: kw, emails: new Set(), posts: 0 }; }
      kwEmailMap[kw].posts++;
      const emails = [...(Array.isArray(r.emails) ? r.emails : []), ...(r.email ? [r.email] : [])];
      emails.forEach((e) => kwEmailMap[kw].emails.add(String(e).toLowerCase()));
    }
    const topEmailKeywords = Object.values(kwEmailMap).map((k) => ({ keyword: k.keyword, uniqueEmails: k.emails.size, posts: k.posts })).sort((a, b) => b.uniqueEmails - a.uniqueEmails).slice(0, 10);

    // Email discovery trends (daily, last 14 days)
    const now = new Date();
    const dailyEmails = {};
    for (let i = 13; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      dailyEmails[d.toISOString().slice(0, 10)] = 0;
    }
    for (const r of results) {
      if (r.extractedAt) {
        const day = String(r.extractedAt).slice(0, 10);
        if (dailyEmails[day] !== undefined) {
          const ec = (Array.isArray(r.emails) ? r.emails.length : 0) + (r.email ? 1 : 0);
          dailyEmails[day] += ec;
        }
      }
    }
    const emailTrends = Object.entries(dailyEmails).map(([date, count]) => ({ date, count }));

    return {
      topDomains,
      topHiringKeywords,
      multiPostAuthors,
      topEmailKeywords,
      emailTrends,
      totalResults: results.length,
      totalSessions: sessions.length,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Export search results (v3.4.0)                                     */
  /* ------------------------------------------------------------------ */
  async function exportSearchResults(records, format) {
    const fmt = (format || 'json').toLowerCase();
    if (fmt === 'csv') {
      const header = 'Post ID,Post URL,Author Name,Author Headline,Hiring Post,Post Text,Email,All Emails,Search Keyword,Extracted At';
      const rows = (records || []).map((r) => {
        const esc = (v) => '"' + String(v || '').replace(/"/g, '""') + '"';
        return [esc(r.postId), esc(r.postUrl), esc(r.authorName), esc(r.authorHeadline), r.isHiring ? 'Yes' : 'No', esc(r.postText), esc(r.email || ''), esc(Array.isArray(r.emails) ? r.emails.join('; ') : ''), esc(r.searchKeyword), esc(r.extractedAt)].join(',');
      });
      return '\uFEFF' + [header, ...rows].join('\r\n');
    }
    if (fmt === 'txt') {
      return (records || []).map((r) => r.postText || '').join('\r\n\r\n---\r\n\r\n');
    }
    // default json
    return JSON.stringify(records || [], null, 2);
  }

  /* ------------------------------------------------------------------ */
  /* Collections (v3.5.0)                                               */
  /* ------------------------------------------------------------------ */
  function idbCollectionsGetAll() {
    return openDB().then((db) => new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(COLLECTIONS_STORE)) {resolve([]); return;}
      const tx = db.transaction(COLLECTIONS_STORE, 'readonly');
      const store = tx.objectStore(COLLECTIONS_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    }));
  }

  function idbCollectionPut(col) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(COLLECTIONS_STORE, 'readwrite');
      const store = tx.objectStore(COLLECTIONS_STORE);
      const req = store.put(col);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    }));
  }

  function idbCollectionDelete(id) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(COLLECTIONS_STORE)) {resolve(); return;}
      const tx = db.transaction(COLLECTIONS_STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    }));
  }

  async function createCollection(name, description) {
    const col = { id: 'col-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), name: String(name || '').trim(), description: String(description || '').trim(), postIds: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    try { await idbCollectionPut(col); } catch (e) { logError('[Storage] createCollection failed:', e?.message || e); }
    await bumpVersion();
    return col;
  }

  async function listCollections() {
    return (await idbCollectionsGetAll().catch(() => [])).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }

  async function getCollection(id) {
    const all = await idbCollectionsGetAll().catch(() => []);
    return all.find((c) => c.id === id) || null;
  }

  async function renameCollection(id, newName) {
    const col = await getCollection(id);
    if (!col) { return null; }
    col.name = String(newName || '').trim();
    col.updatedAt = new Date().toISOString();
    try { await idbCollectionPut(col); } catch (e) { logError('[Storage] renameCollection failed:', e?.message || e); }
    await bumpVersion();
    return col;
  }

  async function deleteCollection(id) {
    try { await idbCollectionDelete(id); } catch (e) { logError('[Storage] deleteCollection failed:', e?.message || e); }
    await bumpVersion();
    return true;
  }

  async function addToCollection(collectionId, postIds) {
    const col = await getCollection(collectionId);
    if (!col) { return null; }
    const ids = Array.isArray(postIds) ? postIds : [postIds];
    const set = new Set(col.postIds || []);
    for (const id of ids) { set.add(id); }
    col.postIds = Array.from(set);
    col.updatedAt = new Date().toISOString();
    try { await idbCollectionPut(col); } catch (e) { logError('[Storage] addToCollection failed:', e?.message || e); }
    await bumpVersion();
    return col;
  }

  async function removeFromCollection(collectionId, postIds) {
    const col = await getCollection(collectionId);
    if (!col) { return null; }
    const ids = new Set(Array.isArray(postIds) ? postIds : [postIds]);
    col.postIds = (col.postIds || []).filter((id) => !ids.has(id));
    col.updatedAt = new Date().toISOString();
    try { await idbCollectionPut(col); } catch (e) { logError('[Storage] removeFromCollection failed:', e?.message || e); }
    await bumpVersion();
    return col;
  }

  async function getCollectionStats(collectionId) {
    const col = await getCollection(collectionId);
    if (!col) { return null; }
    const results = await getResults();
    const posts = results.filter((r) => (col.postIds || []).includes(r.postId));
    const emails = new Set();
    let hiring = 0;
    for (const r of posts) {
      if (Array.isArray(r.emails)) { r.emails.forEach((e) => { if (e) emails.add(String(e).toLowerCase()); }); }
      if (r.email) { emails.add(String(r.email).toLowerCase()); }
      if (r.isHiring) { hiring++; }
    }
    return { collectionId, name: col.name, totalPosts: posts.length, uniqueEmails: emails.size, hiringPosts: hiring, postIds: col.postIds || [] };
  }

  /* ------------------------------------------------------------------ */
  /* Archive sessions (v3.5.0)                                           */
  /* ------------------------------------------------------------------ */
  function idbArchivedGetAll() {
    return openDB().then((db) => new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(ARCHIVED_SESSIONS_STORE)) {resolve([]); return;}
      const tx = db.transaction(ARCHIVED_SESSIONS_STORE, 'readonly');
      const store = tx.objectStore(ARCHIVED_SESSIONS_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    }));
  }

  function idbArchivedPut(s) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(ARCHIVED_SESSIONS_STORE, 'readwrite');
      const store = tx.objectStore(ARCHIVED_SESSIONS_STORE);
      const req = store.put(s);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    }));
  }

  function idbArchivedDelete(id) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(ARCHIVED_SESSIONS_STORE)) {resolve(); return;}
      const tx = db.transaction(ARCHIVED_SESSIONS_STORE, 'readwrite');
      const store = tx.objectStore(ARCHIVED_SESSIONS_STORE);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    }));
  }

  async function archiveSession(sessionId) {
    const session = await getSession(sessionId);
    if (!session) { return null; }
    const archived = Object.assign({}, session, { archivedAt: new Date().toISOString(), originalStatus: session.status });
    try { await idbArchivedPut(archived); } catch (e) { logError('[Storage] archiveSession failed:', e?.message || e); }
    await deleteSession(sessionId);
    return archived;
  }

  async function listArchivedSessions() {
    return (await idbArchivedGetAll().catch(() => [])).sort((a, b) => String(b.archivedAt || '').localeCompare(String(a.archivedAt || '')));
  }

  async function restoreArchivedSession(sessionId) {
    const all = await idbArchivedGetAll().catch(() => []);
    const session = all.find((s) => s.sessionId === sessionId);
    if (!session) { return null; }
    const restored = Object.assign({}, session);
    delete restored.archivedAt;
    delete restored.originalStatus;
    restored.status = restored.originalStatus || 'COMPLETED';
    try { await idbSessionPut(restored); } catch (e) { logError('[Storage] restoreArchivedSession failed:', e?.message || e); }
    await idbArchivedDelete(sessionId);
    await bumpVersion();
    return restored;
  }

  async function deleteArchivedSession(sessionId) {
    try { await idbArchivedDelete(sessionId); } catch (e) { logError('[Storage] deleteArchivedSession failed:', e?.message || e); }
    await bumpVersion();
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Data quality (v3.5.0)                                              */
  /* ------------------------------------------------------------------ */
  async function getDataQuality() {
    const results = await getResults();
    const total = results.length;
    if (total === 0) {
      return { total: 0, duplicates: 0, missingAuthor: 0, missingPermalink: 0, invalidEmails: 0, incomplete: 0, score: 100, issues: [] };
    }
    const issues = [];
    // Duplicate detection
    const seen = new Set();
    let duplicates = 0;
    const deduper = NS.Deduplicator;
    for (const r of results) {
      const key = deduper ? deduper.buildDedupeKey(r) : (r.postId || r.postUrl);
      if (seen.has(key)) { duplicates++; issues.push({ type: 'duplicate', postId: r.postId, key }); }
      else { seen.add(key); }
    }
    // Missing author
    let missingAuthor = 0;
    for (const r of results) {
      if (!r.authorName || !r.authorName.trim()) { missingAuthor++; issues.push({ type: 'missing_author', postId: r.postId }); }
    }
    // Missing permalink
    let missingPermalink = 0;
    for (const r of results) {
      if (!r.postUrl || !r.postUrl.trim()) { missingPermalink++; issues.push({ type: 'missing_permalink', postId: r.postId }); }
    }
    // Invalid emails
    const cleaner = NS.EmailCleaner;
    let invalidEmails = 0;
    for (const r of results) {
      const emails = [...(Array.isArray(r.emails) ? r.emails : []), ...(r.email ? [r.email] : [])];
      for (const e of emails) {
        if (cleaner && !cleaner.isValidEmail(e)) { invalidEmails++; issues.push({ type: 'invalid_email', postId: r.postId, email: e }); }
      }
    }
    // Incomplete records (missing postText)
    let incomplete = 0;
    for (const r of results) {
      if (!r.postText || r.postText.trim().length < 10) { incomplete++; issues.push({ type: 'incomplete', postId: r.postId }); }
    }

    const problemCount = duplicates + missingAuthor + missingPermalink + invalidEmails + incomplete;
    const score = Math.max(0, Math.round(100 - (problemCount / total) * 100));

    return { total, duplicates, missingAuthor, missingPermalink, invalidEmails, incomplete, score, issues: issues.slice(0, 50) };
  }

  /* ------------------------------------------------------------------ */
  /* Bulk operations (v3.5.0)                                           */
  /* ------------------------------------------------------------------ */
  async function bulkRemoveRecords(postIds) {
    const ids = new Set(Array.isArray(postIds) ? postIds : [postIds]);
    if (ids.size === 0) { return { removed: 0 }; }
    let removed = 0;
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const req = store.openCursor();
        req.onsuccess = (event) => {
          const cursor = event.target.result;
          if (!cursor) { return; }
          const value = cursor.value || {};
          if (ids.has(value.postId) || ids.has(value.id)) {
            cursor.delete();
            removed++;
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (error) {
      logError('[Storage] bulkRemoveRecords failed:', error?.message || error);
    }
    if (cache.loaded) { cache.loaded = false; }
    await bumpVersion();
    return { removed };
  }

  async function findDuplicates() {
    const results = await getResults();
    const groups = {};
    const deduper = NS.Deduplicator;
    for (const r of results) {
      const key = deduper ? deduper.buildDedupeKey(r) : (r.postId || r.postUrl);
      if (!groups[key]) { groups[key] = []; }
      groups[key].push(r);
    }
    const dupes = Object.values(groups).filter((g) => g.length > 1);
    return { groups: dupes, totalDuplicates: dupes.reduce((sum, g) => sum + g.length - 1, 0) };
  }

  function watchExternalChanges() {
    if (!hasChromeStorage() || global.__llpeStorageWatched) {return;}
    global.__llpeStorageWatched = true;
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[VERSION_KEY]) {return;}
      // invalidate cache so next getResults re-reads from IndexedDB
      cache.loaded = false;
    });
  }

  watchExternalChanges();

  NS.Storage = {
    RESULTS_KEY: RESULTS_KEY_LEGACY,
    STATE_KEY,
    SETTINGS_KEY,
    VERSION_KEY,
    DEFAULT_SETTINGS,
    DEFAULT_STATE,
    getResults,
    getResultsCount,
    isDegraded,
    getState,
    getSettings,
    saveState,
    saveSettings,
    appendResult,
    flushResults,
    scheduleFlush,
    clearAll,
    clearEmails,
    getEmailDetails,
    getEmailsWithSources,
    removeEmails,
    removeInvalidEmails,
    restoreEmails,
    createCollection,
    listCollections,
    getCollection,
    renameCollection,
    deleteCollection,
    addToCollection,
    removeFromCollection,
    getCollectionStats,
    archiveSession,
    listArchivedSessions,
    restoreArchivedSession,
    deleteArchivedSession,
    getDataQuality,
    bulkRemoveRecords,
    findDuplicates,
    createSession,
    updateSession,
    getSession,
    listSessions,
    deleteSession,
    clearSessions,
    getAnalytics,
    exportBackup,
    importBackup,
    getStorageUsage,
    saveSearch,
    listSavedSearches,
    getSavedSearch,
    deleteSavedSearch,
    searchRecords,
    getDataIntelligence,
    exportSearchResults
  };
})(globalThis);
