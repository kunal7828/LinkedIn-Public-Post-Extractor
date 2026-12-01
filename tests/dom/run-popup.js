'use strict';

/**
 * DOM-level smoke tests for the popup + CLEAN EMAIL LIST console.
 *
 * Runs the REAL popup.html against a mocked chrome.* environment via jsdom:
 * the service worker is faked behind chrome.runtime.sendMessage, IndexedDB
 * does not exist in this context (the popup only talks to the worker), and
 * storage.onChanged listeners can be fired manually to simulate live appends.
 *
 * Run with:  node tests/dom/run-popup.js   (or via `npm test`)
 */
const { JSDOM, VirtualConsole } = require('jsdom');
const path = require('path');
const { pathToFileURL } = require('url');

const root = path.join(__dirname, '..', '..');
const popupPath = path.join(root, 'popup', 'popup.html');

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  // ---------- Mocked service worker state ----------
  const worker = {
    emails: [],
    status: {
      ok: true,
      status: 'IDLE',
      postsFound: 0,
      postsProcessed: 0,
      uniqueRecords: 0,
      emailsFound: 0,
      currentAuthor: '',
      error: '',
      scrollCount: 0,
      scrollLimit: 0
    }
  };

  const sentMessages = [];
  const storageSets = [];
  const changeListeners = [];
  let clipboardText = null;

  const chromeShim = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: '3.0.7' }),
      sendMessage: async (message) => {
        sentMessages.push(message);
        switch (message && message.type) {
          case 'GET_STATUS':
            return { ...worker.status };
          case 'GET_SETTINGS':
            return { ok: true, settings: { scrollLimit: 50, scrollDelay: 1500 } };
          case 'SAVE_SETTINGS':
            return { ok: true, settings: {} };
          case 'GET_EMAILS':
            return { ok: true, emails: [...worker.emails], count: worker.emails.length };
          case 'CLEAR_EMAILS':
            worker.emails = [];
            return { ok: true, emailsFound: 0 };
          case 'EXPORT_EMAILS_TXT':
          case 'EXPORT_EMAILS_CSV':
          case 'EXPORT_EMAILS_JSON':
            return worker.emails.length
              ? { ok: true }
              : { ok: false, error: 'No emails to export yet. Run an extraction first.' };
          case 'CLEAR_RESULTS':
            return { ok: true };
          default:
            return { ok: true };
        }
      }
    },
    storage: {
      local: {
        get: (defaults, callback) => {
          const out = defaults && typeof defaults === 'object' ? { ...defaults } : {};
          if (typeof callback === 'function') {callback(out);}
          return Promise.resolve(out);
        },
        set: (obj) => {
          storageSets.push(obj);
          return Promise.resolve();
        }
      },
      onChanged: {
        addListener: (fn) => changeListeners.push(fn)
      }
    }
  };

  // ---------- Build the DOM ----------
  const consoleErrors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => consoleErrors.push(String(error && error.message)));
  virtualConsole.on('error', (msg) => consoleErrors.push(String(msg)));

  const dom = await JSDOM.fromFile(popupPath, {
    url: pathToFileURL(popupPath).href,
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      window.chrome = chromeShim;
      window.confirm = () => true;
      window.alert = () => {};
      // Clipboard shim (jsdom does not implement it).
      Object.defineProperty(window.navigator, 'clipboard', {
        value: {
          writeText: async (text) => { clipboardText = text; }
        },
        configurable: true
      });
    }
  });

  const { window } = dom;
  const { document } = window;

  // Wait for DOMContentLoaded + the popup's async init (GET_SETTINGS/GET_EMAILS).
  await new Promise((resolve) => {
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
      resolve();
    } else {
      window.addEventListener('DOMContentLoaded', resolve, { once: true });
    }
  });
  await sleep(150);

  const $ = (id) => document.getElementById(id);
  const textarea = $('email-list');
  const lines = () => (textarea.value ? textarea.value.split('\n') : []);

  /** Simulate the storage version bump an email append triggers. */
  function fireResultsVersionBump() {
    for (const listener of changeListeners) {
      try {
        listener({ llpe_results_version_v30: { oldValue: 1, newValue: 2 } }, 'local');
      } catch { /* listener errors are captured via consoleErrors */ }
    }
  }

  // ---------- Assertions ----------

  await test('empty state renders when no emails exist', () => {
    assert($('email-empty'), 'empty state element present');
    assert(!$('email-console-wrap').classList.contains('has-items'), 'wrap must not claim items');
    assertEqual(textarea.value, '', 'textarea starts empty');
    assertEqual($('email-count-pill').textContent, '0', 'pill shows zero');
    assert($('email-meta-row').hidden, 'meta row hidden when empty (empty state carries the message)');
    assert($('btn-email-copy').disabled, 'Copy All disabled when empty');
    assert($('btn-email-clear').disabled, 'Clear List disabled when empty');
  });

  // Simulate a scan discovering emails (runtime message + storage bump).
  worker.emails = ['HR@X.com', 'a@x.com', 'hr@x.com', 'bad email!!@', 'B@x.com', 'a@x.com '];
  fireResultsVersionBump();
  await sleep(400); // refresh is debounced by 120ms

  await test('new emails render live, one per line, cleaned and deduped', () => {
    assertEqual(lines(), ['hr@x.com', 'a@x.com', 'b@x.com'], 'unique clean emails only');
    assertEqual($('email-count-pill').textContent, '3', 'pill updated');
    assert(!$('email-meta-row').hidden, 'meta row visible with items');
    assertEqual($('email-unique-label').textContent, '3 unique emails', 'label updated');
    assert($('email-console-wrap').classList.contains('has-items'), 'empty state hidden');
    assert(!$('btn-email-copy').disabled, 'Copy All enabled');
    assert(!$('btn-email-txt').disabled, 'Export TXT enabled');
    assert(!$('btn-email-csv').disabled, 'Export CSV enabled');
    assert(!$('btn-email-json').disabled, 'Export JSON enabled');
    assert(!$('btn-email-clear').disabled, 'Clear List enabled');
  });

  await test('search filters by address fragment without mutating master list', () => {
    const search = $('email-search');
    search.value = 'a@x';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    assertEqual(lines(), ['a@x.com'], 'only matching line shown');
    assertEqual($('email-filter-label').textContent, '1 shown', 'filter label');
    assert(!$('email-filter-label').hidden, 'filter label visible');
    search.value = 'X.COM';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    assertEqual(lines().length, 3, 'domain search is case-insensitive substring match');
    search.value = '';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    assertEqual(lines().length, 3, 'master list intact after clearing search');
    assert($('email-filter-label').hidden, 'filter label hidden when query empty');
  });

  await test('search narrows to a domain only', () => {
    const search = $('email-search');
    search.value = 'x.com';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    assertEqual(lines(), ['hr@x.com', 'a@x.com', 'b@x.com'], 'all x.com shown');
    search.value = '';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
  });

  await test('Copy All copies unique emails joined with LF', async () => {
    $('btn-email-copy').click();
    await sleep(50);
    assertEqual(clipboardText, 'hr@x.com\na@x.com\nb@x.com', 'LF-joined, no numbering or bullets');
  });

  await test('Export buttons dispatch EXPORT_EMAILS_* messages', () => {
    $('btn-email-txt').click();
    $('btn-email-csv').click();
    $('btn-email-json').click();
    const types = sentMessages.map((m) => m && m.type);
    assert(types.includes('EXPORT_EMAILS_TXT'), 'TXT export requested');
    assert(types.includes('EXPORT_EMAILS_CSV'), 'CSV export requested');
    assert(types.includes('EXPORT_EMAILS_JSON'), 'JSON export requested');
  });

  await test('collapse toggle hides body, persists preference, keeps aria in sync', () => {
    const toggle = $('email-toggle');
    const body = $('email-body');
    assertEqual(toggle.getAttribute('aria-expanded'), 'true', 'starts expanded');
    toggle.click();
    assert(body.classList.contains('collapsed'), 'body collapsed');
    assertEqual(toggle.getAttribute('aria-expanded'), 'false', 'aria-expanded false');
    toggle.click();
    assert(!body.classList.contains('collapsed'), 'body expanded again');
    assert(storageSets.some((obj) => obj && obj.llpe_email_console_collapsed === true), 'preference persisted');
    assert(storageSets.some((obj) => obj && obj.llpe_email_console_collapsed === false), 'preference re-persisted');
  });

  await test('Clear List confirms, calls CLEAR_EMAILS, wipes view + storage state', async () => {
    $('btn-email-clear').click();
    await sleep(100);
    assert(sentMessages.some((m) => m && m.type === 'CLEAR_EMAILS'), 'CLEAR_EMAILS dispatched');
    assertEqual(textarea.value, '', 'console cleared');
    assertEqual($('email-count-pill').textContent, '0', 'count reset');
    assert($('btn-email-copy').disabled, 'Copy All disabled again');
    assert(!$('email-console-wrap').classList.contains('has-items'), 'empty state back');
  });

  await test('large dataset renders efficiently (1500 emails)', async () => {
    const big = [];
    for (let i = 0; i < 1500; i++) {big.push(`person${i}@company${i % 50}.com`);}
    worker.emails = big;
    fireResultsVersionBump();
    await sleep(400);
    assertEqual(lines().length, 1500, 'all unique emails rendered');
    assertEqual($('email-count-pill').textContent, Number(1500).toLocaleString(), 'pill shows 1,500');
    const ta = $('email-list');
    assert(ta.scrollHeight >= ta.clientHeight, 'console scrolls');
    // Cleanup for any later tests.
    worker.emails = [];
    fireResultsVersionBump();
    await sleep(400);
  });

  await test('no uncaught jsdom errors were logged', () => {
    assertEqual(consoleErrors, [], 'console must stay clean');
  });

  window.close();

  if (failures.length) {
    console.error(`\n${failures.length} popup test(s) FAILED:\n`);
    failures.forEach((f) => console.error(`  ✗ ${f}`));
    process.exit(1);
  }
  console.log(`\n✓ ${passed} popup DOM tests passed`);
}

main().catch((error) => {
  console.error('Popup test harness failed:', error);
  process.exit(1);
});
