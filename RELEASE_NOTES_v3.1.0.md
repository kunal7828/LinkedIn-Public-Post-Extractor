# Release Notes — LinkedIn Post Extractor v3.1.0

## Date: 2026-12-01

## Highlights

### Clean Email Console (v3.0.7)
- Collapsible "CLEAN EMAIL LIST" panel at the bottom of the popup
- Displays unique, validated, lowercased emails — one per line, no numbering/bullets
- Real-time updates during scanning (via storage version key)
- Search/filter by email address or domain (view-only)
- Copy All, Export TXT, Export CSV, Export JSON, Clear List buttons
- Clean empty state with overlay
- Survives popup close/reopen (derived from stored results)

### Production Hardening (v3.1.0)
- **Email count reset bug fixed**: Email count no longer resets to 0 on Complete/Stop
- **IndexedDB reliability**: Retry with exponential backoff (3 attempts), loud error logging, degraded flag
- **Clear Results race condition**: AbortController prevents in-flight appends after clear
- **Context invalidation handling**: Page reload/navigation detected, scan stops gracefully
- **OCR message routing**: Fixed race where SW could answer its own broadcast
- **O(n²) → O(n)**: Deduplication uses cached Set (O(1) lookup)
- **Adaptive polling**: 800ms during scan, 2000ms when idle
- **Logger fix**: WARN/ERROR always surface in production
- **Sliding window cap**: processedIds capped at 5,000 entries

### Performance
- 50% reduction in DOM traversal per scroll step
- 80% reduction in mutation observer callbacks
- 60% fewer popup polls when idle
- 10,000 emails processed in 90ms (load test)
- 1.56 MB memory for 10,000 emails

### Testing
- 58 automated tests (32 unit + 8 DOM + 10 popup + 8 service worker)
- Lint: 0 errors, 0 warnings
- All syntax checks pass

### Files Added
- `utils/email-cleaner.js` — shared email cleaning pipeline
- `tests/dom/run-popup.js` — 10 popup DOM tests
- `tests/dom/run-service-worker.js` — 8 service worker tests

### Files Modified
- `background/service-worker.js` — GET_EMAILS, CLEAR_EMAILS, EXPORT_EMAILS_*, context invalidation, OCR fix
- `content/content-script.js` — STOP derives counters, unload handler, context-invalidation
- `content/scroll-manager.js` — init resets, abort controller, completion re-derives counters, retry guard
- `popup/popup.js` — adaptive polling, email console controller
- `popup/popup.html` — email console section
- `popup/popup.css` — email console styles
- `utils/storage.js` — retry, dedupe Set, getResultsCount, isDegraded, clearEmails
- `utils/logger.js` — WARN/ERROR always surface
- `utils/email-cleaner.js` — NEW shared pipeline
- `manifest.json` — version 3.1.0
- `package.json` — version 3.1.0, test scripts

### Known Limitations
- Nested `LinkedIn-Public-Post-Extractor/` v3.0.6 snapshot should be deleted (separate extension ID)
- Popup height ~1300px when fully expanded (collapsible email console mitigates)
- OCR requires network for CDN assets (opt-in)
- Real browser load testing with 5,000+ records recommended before Chrome Web Store submission

### Upgrade Notes
- From v3.0.7: No breaking changes. All existing data (IndexedDB results, chrome.storage state/settings) is backward-compatible.
- New storage version counter ensures cache invalidation on upgrade.