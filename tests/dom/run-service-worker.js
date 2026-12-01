'use strict';

/**
 * Service-worker-level tests for the CLEAN EMAIL LIST backend.
 *
 * Loads the REAL background/service-worker.js with a mocked chrome.*
 * environment and a stubbed Storage layer, dispatches messages through
 * the actual chrome.runtime.onMessage listener, and decodes the data:
 * URLs handed to chrome.downloads to verify export payloads byte-for-byte.
 *
 * Run with:  node tests/dom/run-service-worker.js   (or via `npm test`)
 */
const path = require('path');

const root = path.join(__dirname, '..', '..');

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) {throw new Error(message || 'assertion failed');}
}

function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {throw new Error(`${message || 'not equal'}\n  expected: ${e}\n  actual:   ${a}`);}
}

/** Decode the payload of a base64 data: URL produced by the service worker. */
function decodeDataUrl(url) {
  const match = /^data:(.+?);base64,([\s\S]*)$/.exec(String(url || ''));
  if (!match) {throw new Error('not a base64 data URL');}
  return { mimeType: match[1], content: Buffer.from(match[2], 'base64').toString('utf8') };
}

async function main() {
  /* ---------- Mock chrome.* ---------- */
  let messageListener = null;
  const downloads = [];
  const state = {
    searchUrl: 'https://www.linkedin.com/search/results/content/?keywords=recruiting',
    status: 'IDLE',
    emailsFound: 3,
    settings: { scrollLimit: 100, scrollDelay: 2000, ocrImages: false, dailyCap: 0 }
  };
  let stripEmailsCalls = 0;
  let storedRecords = [];

  const chromeShim = {
    runtime: {
      getManifest: () => ({ content_scripts: [{ js: [] }], version: '3.0.7' }),
      onMessage: {
        addListener: (fn) => { messageListener = fn; }
      },
      lastError: null
    },
    storage: {
      local: {
        get: async (defaults) => (defaults && typeof defaults === 'object' ? { ...defaults } : {}),
        set: async () => {},
        remove: async () => {}
      },
      onChanged: { addListener: () => {} }
    },
    tabs: {
      query: async () => [],
      get: async () => { throw new Error('tab not found'); },
      sendMessage: async () => { throw new Error('no content script'); }
    },
    downloads: {
      download: async (options) => {
        downloads.push(options);
        return downloads.length;
      }
    }
  };
  globalThis.chrome = chromeShim;
  globalThis.importScripts = () => {}; // modules are loaded via require below

  /* ---------- Load modules (same order as the worker's importScripts) ---------- */
  for (const file of [
    'utils/logger.js',
    'utils/helpers.js',
    'utils/email-cleaner.js',
    'utils/storage.js',
    'utils/csv-exporter.js',
    'utils/json-exporter.js',
    'utils/html-exporter.js'
  ]) {
    require(path.join(root, file));
  }

  const NS = globalThis.LLPE;
  const { Storage } = NS;

  // Stub the stateful storage surface the worker consumes. Email cleaning
  // itself is NOT stubbed - the real pipeline runs end to end.
  storedRecords = [
    { id: 1, postId: 'urn:li:activity:1', postText: 'We are hiring', emails: ['HR@X.com', '(ops@x.com),'], email: 'hr@x.com', searchKeyword: 'recruiting' },
    { id: 2, postId: 'urn:li:activity:2', postText: 'Hiring designers', emails: ['hr@x.com', 'Team@Y.io'], email: '' },
    { id: 3, postId: 'urn:li:activity:3', postText: 'No emails here' },
    { id: 4, postId: 'urn:li:activity:4', postText: 'Legacy singular', email: 'legacy@z.org' },
    { id: 5, postId: 'urn:li:activity:5', postText: 'Junk', emails: ['not-an-email', 'team@linkedin.com'] }
  ];
  Storage.getResults = async () => storedRecords;
  Storage.getState = async () => ({ ...state });
  Storage.getSettings = async () => ({ ...state.settings });
  Storage.saveState = async (patch) => ({ ...state, ...patch });
  Storage.clearEmails = async () => { stripEmailsCalls += 1; storedRecords = storedRecords.map((r) => ({ ...r, email: '', emails: [] })); return true; };
  Storage.getResultsCacheVersion = undefined; // not part of the API

  require(path.join(root, 'background', 'service-worker.js'));

  assert(typeof messageListener === 'function', 'service worker registered its message listener');

  /** Dispatch a message through the real listener and await the response. */
  function dispatch(message) {
    return new Promise((resolve, reject) => {
      let responded = false;
      const sendResponse = (payload) => {
        responded = true;
        resolve(payload);
      };
      try {
        messageListener(message, {}, sendResponse);
      } catch (error) {
        reject(error);
        return;
      }
      setImmediate(() => {
        if (!responded) {reject(new Error('service worker never called sendResponse'));}
      });
    });
  }

  /* ---------- Tests ---------- */

  await test('GET_EMAILS returns unique clean emails from stored records', async () => {
    const res = await dispatch({ type: 'GET_EMAILS' });
    assert(res.ok, 'response ok');
    assertEqual(res.emails, ['hr@x.com', 'ops@x.com', 'team@y.io', 'legacy@z.org'], 'cleaned, deduped, first-seen order');
    assertEqual(res.count, 4, 'count matches list length');
  });

  await test('EXPORT_EMAILS_TXT emits exactly one email per line', async () => {
    downloads.length = 0;
    const res = await dispatch({ type: 'EXPORT_EMAILS_TXT' });
    assert(res.ok, 'export ok');
    assertEqual(downloads.length, 1, 'one download started');
    assertEqual(downloads[0].filename, 'recruiting-emails.txt', 'keyword-scoped filename');
    const { mimeType, content } = decodeDataUrl(downloads[0].url);
    assert(mimeType.startsWith('text/plain'), 'plain text mime');
    assertEqual(content, 'hr@x.com\r\nops@x.com\r\nteam@y.io\r\nlegacy@z.org', 'one email per line, no numbering');
  });

  await test('EXPORT_EMAILS_CSV emits a single email column', async () => {
    downloads.length = 0;
    const res = await dispatch({ type: 'EXPORT_EMAILS_CSV' });
    assert(res.ok, 'export ok');
    const { mimeType, content } = decodeDataUrl(downloads[0].url);
    assert(mimeType.startsWith('text/csv'), 'csv mime');
    assert(content.charCodeAt(0) === 0xfeff, 'BOM present');
    const rows = content.replace(/^﻿/, '').split('\r\n');
    assertEqual(rows[0], '"email"', 'header is a single column named email');
    assertEqual(rows.slice(1), ['"hr@x.com"', '"ops@x.com"', '"team@y.io"', '"legacy@z.org"'], 'one address per row');
  });

  await test('EXPORT_EMAILS_JSON emits a bare array of clean strings', async () => {
    downloads.length = 0;
    const res = await dispatch({ type: 'EXPORT_EMAILS_JSON' });
    assert(res.ok, 'export ok');
    const { mimeType, content } = decodeDataUrl(downloads[0].url);
    assert(mimeType.startsWith('application/json'), 'json mime');
    assertEqual(JSON.parse(content), ['hr@x.com', 'ops@x.com', 'team@y.io', 'legacy@z.org'], 'array of clean strings');
  });

  await test('email exports refuse to download when the list is empty', async () => {
    const saved = storedRecords;
    storedRecords = [{ id: 9, postId: 'x', postText: 'nothing' }];
    downloads.length = 0;
    const res = await dispatch({ type: 'EXPORT_EMAILS_TXT' });
    assert(!res.ok, 'error response');
    assert(/No emails/i.test(res.error), 'actionable error message');
    assertEqual(downloads.length, 0, 'no download attempted');
    storedRecords = saved;
  });

  await test('CLEAR_EMAILS strips stored emails via the storage layer', async () => {
    const before = stripEmailsCalls;
    const res = await dispatch({ type: 'CLEAR_EMAILS' });
    assert(res.ok, 'response ok');
    assertEqual(stripEmailsCalls, before + 1, 'storage clearEmails invoked');
  });

  await test('existing CSV posts export still works alongside email exports', async () => {
    downloads.length = 0;
    const res = await dispatch({ type: 'EXPORT_CSV' });
    assert(res.ok, 'posts CSV export ok');
    const { content } = decodeDataUrl(downloads[0].url);
    assert(content.includes('"Post ID"'), 'posts CSV header intact');
  });

  await test('unknown message types are rejected cleanly', async () => {
    const res = await dispatch({ type: 'DOES_NOT_EXIST' });
    assert(!res.ok, 'not ok');
    assert(/Unknown message type/.test(res.error), 'clear error');
  });

  /* ---------- Report ---------- */
  if (failures.length) {
    console.error(`\n${failures.length} service worker test(s) FAILED:\n`);
    failures.forEach((f) => console.error(`  ✗ ${f}`));
    process.exit(1);
  }
  console.log(`\n✓ ${passed} service worker tests passed`);
}

main().catch((error) => {
  console.error('Service worker test harness failed:', error);
  process.exit(1);
});
