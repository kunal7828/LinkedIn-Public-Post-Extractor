/**
 * LLPE - Email Cleaner
 * -----------------------------------------------
 * Shared, context-agnostic email cleaning pipeline.
 * Consumed by the service worker (GET_EMAILS / email
 * exports), the popup (live console rendering) and the
 * unit tests.
 *
 * Cleaning contract (per raw value):
 *  - String coercion, zero-width/bidi control removal
 *  - Leading/trailing whitespace removal
 *  - Surrounding punctuation removal (sentence brackets,
 *    quotes, asterisks, trailing periods, ...)
 *  - Lowercase normalization
 *  - Format validation (exactly one @, valid labels, alpha TLD)
 *  - Case-insensitive duplicate handling happens in the
 *    collect and unique helpers (first-seen order preserved)
 *
 * Namespace:
 *   globalThis.LLPE.EmailCleaner
 */
(function registerEmailCleaner(global) {
  'use strict';

  const NS = (global.LLPE = global.LLPE || {});

  // Zero-width spaces, bidi embedding controls, BOM and invisible joiners.
  const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

  // Punctuation that commonly "surrounds" an email in prose or markup.
  // Applied repeatedly from both edges until stable. Underscore, hyphen,
  // percent, plus and dot are included on purpose: none of them can
  // legally open an email address, and trailing duplicates/periods are
  // never part of a deliverable address either.
  const EDGE_CHARS = '\\s.,;:!?()\\[\\]{}<>"\'`*~|/\\\\_^«»‹›„“”‘’—–…\\-+%@.';
  const EDGE_LEAD_RE = new RegExp('^[' + EDGE_CHARS + ']+', 'u');
  const EDGE_TRAIL_RE = new RegExp('[' + EDGE_CHARS + ']+$', 'u');

  // Domains that can never be a real mailbox (same spirit as EmailExtractor).
  const KNOWN_NON_EMAIL_DOMAINS = [
    'linkedin.com',
    'linkedin.cn',
    'www',
    'wix.com',
    'wordpress.com',
    'blogspot.com',
    'example.com'
  ];

  const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
  const TLD_RE = /^([a-z]{2,24}|xn--[a-z0-9-]{2,59})$/;
  const LOCAL_RE = /^[a-z0-9][a-z0-9._%+-]{0,63}$/;

  /** Strip surrounding punctuation/whitespace from both edges until stable. */
  function stripEdges(value) {
    let out = value;
    for (;;) {
      const next = out.replace(EDGE_LEAD_RE, '').replace(EDGE_TRAIL_RE, '');
      if (next === out) {return out;}
      out = next;
    }
  }

  /**
   * Validate a normalized (lowercased, trimmed) email address.
   * Returns true only for deliverable-looking, non-placeholder addresses.
   */
  function isValidEmail(email) {
    if (typeof email !== 'string') {return false;}
    const e = email.trim().toLowerCase();
    if (e.length < 6 || e.length > 254) {return false;}

    const atIndex = e.indexOf('@');
    if (atIndex <= 0 || e.indexOf('@', atIndex + 1) !== -1) {return false;}

    const local = e.slice(0, atIndex);
    const domain = e.slice(atIndex + 1);

    // Local part: starts alnum, allowed charset, no consecutive/trailing dots.
    if (!LOCAL_RE.test(local)) {return false;}
    if (local.includes('..') || local.endsWith('.')) {return false;}

    // Domain: >=2 labels, each 1-63 chars, alnum + interior hyphens.
    if (!domain || domain.includes('..')) {return false;}
    const labels = domain.split('.');
    if (labels.length < 2) {return false;}
    for (const label of labels) {
      if (!LABEL_RE.test(label)) {return false;}
    }
    if (!TLD_RE.test(labels[labels.length - 1])) {return false;}

    // Reject placeholders and non-mailbox domains.
    if (KNOWN_NON_EMAIL_DOMAINS.includes(domain)) {return false;}

    return true;
  }

  /**
   * Clean a single raw value.
   * Returns the cleaned, valid lowercase email - or null.
   */
  function cleanEmail(raw) {
    if (raw === null || raw === undefined) {return null;}
    let s = String(raw);
    if (!s) {return null;}

    s = s.replace(INVISIBLE_RE, '');
    s = s.replace(/\u00a0/g, ' '); // NBSP -> space
    s = s.replace(/[\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' '); // exotic spaces
    s = s.trim();
    if (!s) {return null;}

    s = stripEdges(s).trim();
    if (!s) {return null;}

    s = s.toLowerCase();
    if (!isValidEmail(s)) {return null;}
    return s;
  }

  /**
   * Clean an arbitrary list of raw values and de-duplicate
   * (case-insensitive, first-seen order preserved).
   */
  function uniqueEmails(list) {
    const out = [];
    const seen = new Set();
    if (!Array.isArray(list)) {return out;}
    for (const raw of list) {
      const clean = cleanEmail(raw);
      if (!clean || seen.has(clean)) {continue;}
      seen.add(clean);
      out.push(clean);
    }
    return out;
  }

  /**
   * Collect the unique clean email list from stored result records.
   * Reads both the modern `emails` array and the legacy singular `email`.
   * First-seen order makes the list stable across refreshes, which lets
   * the popup append incrementally instead of re-rendering everything.
   */
  function collectEmails(records) {
    const out = [];
    const seen = new Set();
    if (!Array.isArray(records)) {return out;}
    for (const record of records) {
      if (!record) {continue;}
      const raws = [];
      if (Array.isArray(record.emails)) {raws.push(...record.emails);}
      if (record.email) {raws.push(record.email);}
      for (const raw of raws) {
        const clean = cleanEmail(raw);
        if (!clean || seen.has(clean)) {continue;}
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }

  /** TXT export payload: exactly one email per line. */
  function buildEmailTxt(emails) {
    return (emails || []).join('\r\n');
  }

  /** RFC-4180-ish cell escaping with spreadsheet formula-injection guard. */
  function csvCell(value) {
    let s = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(s)) {s = "'" + s;}
    return '"' + s.replace(/"/g, '""') + '"';
  }

  /** CSV export payload: single column named `email`. */
  function buildEmailCsv(emails) {
    const rows = [csvCell('email')];
    for (const email of emails || []) {
      rows.push(csvCell(email));
    }
    return rows.join('\r\n');
  }

  /** Full CSV file content including UTF-8 BOM for Excel compatibility. */
  function buildEmailCsvFile(emails) {
    return '\uFEFF' + buildEmailCsv(emails);
  }

  /** JSON export payload: an array of clean email strings. */
  function buildEmailJson(emails) {
    return JSON.stringify(emails || [], null, 2);
  }

  NS.EmailCleaner = {
    cleanEmail,
    isValidEmail,
    uniqueEmails,
    collectEmails,
    buildEmailTxt,
    buildEmailCsv,
    buildEmailCsvFile,
    buildEmailJson
  };
})(globalThis);
