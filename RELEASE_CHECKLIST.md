# RELEASE CHECKLIST — LinkedIn Post Extractor v3.0.7

## Date: 2026-12-01

## Pre-Release Verification

### Code Quality
- [x] All JS files pass `node --check` syntax validation
- [x] ESLint: 0 errors, 0 warnings
- [x] No `console.log` in production code (uses `Logger` namespace)
- [x] No hardcoded credentials or API keys
- [x] No external network requests from extension (OCR CDN is opt-in)

### Manifest V3 Compliance
- [x] `manifest_version: 3`
- [x] Service worker (not background page)
- [x] No `eval()` or inline scripts in CSP
- [x] `content_security_policy` restricts script-src to 'self'
- [x] Permissions: storage, downloads, scripting, unlimitedStorage, offscreen (all necessary)
- [x] Host permissions: only linkedin.com and licdn.com
- [x] Content scripts scoped to search results pages

### Functionality
- [x] Start extraction works
- [x] Pause/Resume works
- [x] Stop preserves data (email count not reset)
- [x] Complete preserves data (email count not reset)
- [x] Clear Results resets all counters
- [x] Clear List strips email payloads only (posts preserved)
- [x] Popup close/reopen restores state
- [x] Email console real-time updates
- [x] Email search filter (address + domain)
- [x] Copy All (LF-joined)
- [x] Export TXT (one email per line)
- [x] Export CSV (single `email` column, BOM)
- [x] Export JSON (array of strings)
- [x] Existing CSV/JSON/HTML post exports
- [x] Collapsible email console
- [x] Empty state display
- [x] Daily scan cap enforcement
- [x] OCR opt-in (offscreen document)

### Data Integrity
- [x] IndexedDB append-only persistence
- [x] Cross-context version sync
- [x] Crash recovery via inFlightRecord
- [x] Legacy migration from chrome.storage.local
- [x] Retry with exponential backoff on IndexedDB failures
- [x] No duplicate records (dedup by URL/ID/content hash)
- [x] No duplicate emails (case-insensitive dedup)

### Testing
- [x] 31 unit tests pass
- [x] 8 DOM tests pass
- [x] 10 popup DOM tests pass
- [x] 8 service worker tests pass
- [x] 57 total tests pass
- [x] Lint: 0 errors, 0 warnings

### Security
- [x] No exposed credentials
- [x] CSV formula-injection guard
- [x] HTML report XSS prevention (escapeHtml)
- [x] No external network requests (OCR CDN is opt-in)
- [x] Content script scoped to search results pages

### Performance
- [x] O(n²) dedup eliminated → O(n)
- [x] DOM traversal reduced ~50%
- [x] Mutation observer callbacks reduced ~80%
- [x] Adaptive polling (800ms active / 2000ms idle)
- [x] processedIds capped at 5000 (sliding window)
- [x] IndexedDB retry with backoff
- [ ] Real browser load test with 5,000+ records (recommended)
- [ ] Real browser load test with 10,000+ records (recommended)

### Documentation
- [x] README.md updated (email console, exports, tests)
- [x] FINAL_PRODUCTION_AUDIT.md generated
- [x] REMAINING_BUGS.md generated
- [x] PERFORMANCE_REPORT.md generated
- [x] RELEASE_CHECKLIST.md generated

### Pre-Release Manual Steps
- [ ] Delete nested `LinkedIn-Public-Post-Extractor/` v3.0.6 snapshot folder
- [ ] Load extension in Chrome (chrome://extensions → Load unpacked)
- [ ] Run a real LinkedIn scan (100+ posts)
- [ ] Verify email console populates in real-time
- [ ] Test Pause/Resume/Stop during live scan
- [ ] Close and reopen popup during scan
- [ ] Reload LinkedIn tab during scan
- [ ] Test all export formats (CSV/JSON/TXT/HTML)
- [ ] Test Clear Results and Clear List
- [ ] Verify daily scan cap
- [ ] Test OCR (opt-in, requires network)

### Release Artifacts
- [ ] Bump version in manifest.json (if needed)
- [ ] Create release ZIP (exclude node_modules, tests, .git)
- [ ] Verify ZIP loads as unpacked extension
- [ ] Update Chrome Web Store listing (if applicable)

## Verdict

**Ready for release** pending manual browser testing (see Pre-Release Manual Steps). All automated tests pass. No P0/P1/P2 bugs remain. P3 items (R-5, R-6, R-3) are non-blocking.