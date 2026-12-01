# ANALYTICS_REPORT.md — LinkedIn Post Extractor v3.2.0

## Date: 2026-12-01

## Analytics Dashboard

### Metrics Displayed
1. **Total Posts Extracted** — count of all stored result records
2. **Total Unique Emails** — case-insensitive deduplicated email count
3. **Total Unique Authors** — distinct author names
4. **Total Hiring Posts** — posts flagged as hiring
5. **Total Extraction Sessions** — count of session records
6. **Today's Extraction Count** — records extracted today
7. **This Week's Extraction Count** — records extracted in last 7 days
8. **Completed Sessions** — sessions with COMPLETED status

### Visual Analytics
- **Daily activity bar chart**: 14-day extraction activity (canvas-based, no external deps)
- **Keyword-wise performance**: posts, emails, hiring per keyword
- **Storage usage**: estimated MB with result/session counts

### Data Sources
- Analytics computed from IndexedDB results store (via `Storage.getAnalytics()`)
- Sessions from IndexedDB sessions store
- Cached in popup (2s TTL, refreshed on poll)

### Performance
- Analytics aggregation: O(n) single pass over results
- Chart rendering: canvas 2D, <5ms for 14 data points
- No external chart library (pure canvas)