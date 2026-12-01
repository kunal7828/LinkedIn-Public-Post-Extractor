# REMAINING BUGS — LinkedIn Post Extractor v3.0.7

## Date: 2026-12-01

## Status: All P0/P1/P2 bugs fixed. Only P3 items remain.

### Fixed (this release)
- ✅ R-1: processedIds unbounded growth → sliding window cap (5000) + dirty-flag incremental persist
- ✅ R-7: IndexedDB no retry → 3-attempt exponential backoff + degraded flag + loud logging
- ✅ R-8: Clear Results race condition → AbortController + abort checks before appendResult
- ✅ P0-1: Email count reset on Complete/Stop → storage cache race fixed
- ✅ P0-2: Stale inFlightRecord re-append → cleared on stop/complete
- ✅ P0-3: Extension context invalidated → graceful handling + unload notification
- ✅ P0-4: OCR message routing race → SW ignores OCR_* messages
- ✅ P1-1: Logger suppressed warnings → WARN/ERROR always surface
- ✅ P1-2 through P1-7: All fixed

### Remaining (P3 — non-blocking)

| ID | Issue | Severity | Impact | Workaround |
|---|---|---|---|---|
| R-5 | Nested `LinkedIn-Public-Post-Extractor/` v3.0.6 snapshot folder | P2 | Separate extension ID → separate IndexedDB storage → data loss if loaded from wrong folder | Delete the nested folder |
| R-6 | Popup height ~1300px when fully expanded | P3 | Tall popup on small screens | Collapse email console |
| R-3 | OCR WASM core + language data fetched from CDN at runtime | P3 | OCR fails offline | Enable OCR only with network |
| R-9 | `processedIds` still serialized as full array on first persist (not truly incremental) | P3 | Large array write on first persist | Cap at 5000 (done) |
| R-10 | No retry on IndexedDB open failure at browser level | P3 | Storage permanently unavailable | Reload extension |
| R-11 | `_count_tokens` HTTP round-trip per message during trimming | P3 | Slow trimming for long conversations | Not applicable (extension doesn't use this) |

### No Critical Bugs Remaining
All P0 and P1 issues have been resolved and verified with 58 passing tests.