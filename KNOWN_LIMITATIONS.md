# Known Limitations — LinkedIn Post Extractor v3.1.0

## Date: 2026-12-01

## Platform
- **Chrome only**: Manifest V3, requires Chrome 120+. Edge/Brave/Opera (Chromium-based) expected to work. Firefox and Safari not supported.
- **Windows tested**: macOS/Linux expected to work (Chromium APIs identical) but not verified.

## Extraction
- **LinkedIn DOM changes**: Selectors are layered but LinkedIn can change markup. If extraction returns 0 results, selectors in `content/selectors.js` may need updating.
- **Rate limiting**: LinkedIn may throttle or block rapid scrolling. Use conservative scroll delay (2000ms+).
- **Public data only**: Only extracts publicly visible search results. Does not access private profiles or bypass login.
- **Single scan at a time**: Starting a scan on another tab hands off (stops) the previous scan.
- **No background scanning**: Extraction requires the LinkedIn tab to be open and visible.

## Email Console
- **Derived from results**: Email list is computed from stored post records. If results store is empty (e.g., extension reinstalled from different folder), console shows 0.
- **No standalone email storage**: Emails are not stored separately; clearing results clears emails.
- **OCR is opt-in**: Image-based email extraction requires "OCR images for emails" checkbox and network access for Tesseract assets.

## Storage
- **Folder path matters**: Chrome treats different folder paths as different extensions (separate IndexedDB). Always use the same path when updating.
- **No cloud sync**: Data is local only (IndexedDB + chrome.storage.local).
- **No export of raw IndexedDB**: Backup requires DevTools manual export.
- **Large datasets**: 10,000+ records may cause slow popup rendering (not virtualized).

## Performance
- **No virtual scrolling**: Email console textarea renders all emails at once. Tested with 1,500 emails in jsdom; 10,000+ may cause jank in real Chrome.
- **processedIds capped at 5,000**: Older processed posts may be re-extracted (but deduped by Storage.appendResult).
- **OCR is slow**: Tesseract.js processes images sequentially; large images may take seconds each.

## Permissions
- **unlimitedStorage**: Required for large datasets. Some enterprise policies may restrict this.
- **offscreen**: Required for OCR. May not be available in Chrome <110.

## Known UI Limitations
- Popup height ~1300px when fully expanded (collapsible email console mitigates).
- No dark mode.
- No keyboard shortcuts for scan controls.
- No progress notification when popup is closed.

## Data Recovery
- If IndexedDB is corrupted or cleared, data is lost (no automatic backup).
- `processedIds` enables crash recovery (scan resumes from last position).
- `inFlightRecord` recovers records extracted but not yet persisted.

## Browser-Specific
- **Chrome 120+ required** for full functionality (offscreen API).
- **Chrome 110-119**: Core extraction works; OCR disabled.
- **Chrome <110**: Not supported (MV3 service worker required).
- **Enterprise policies**: Some policies may disable extensions, restrict storage, or block CDN access (OCR).