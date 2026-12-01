# SESSION_MANAGEMENT_REPORT.md — LinkedIn Post Extractor v3.2.0

## Date: 2026-12-01

## Session Tracking

### Session Record Schema
- `sessionId`: unique ID (ses-{timestamp}-{random})
- `keyword`: search keyword
- `startedAt`: ISO timestamp
- `completedAt`: ISO timestamp (set on completion)
- `status`: RUNNING / COMPLETED / STOPPED / ERROR
- `postsDiscovered`: max posts found during scan
- `postsProcessed`: number of posts processed
- `emailsFound`: unique emails found
- `duration`: milliseconds

### Features
- **Auto-creation**: Session created when scan starts
- **Auto-update**: Session updated on completion/stop with final stats
- **View history**: Collapsible panel in popup
- **Search sessions**: Filter by keyword (client-side)
- **Pagination**: Shows first 20 sessions
- **Clear all**: Removes session metadata (extracted records preserved)
- **Export**: Included in JSON backup

### Storage
- Sessions stored in IndexedDB `sessions` store (keyPath: `sessionId`)
- Indexes: keyword, startedAt, status
- Version bump on create/update/delete triggers popup refresh

### Data Integrity
- Deleting session metadata does NOT delete underlying records
- Backup/restore includes sessions
- Crash recovery: interrupted sessions marked as failed on restart (video pattern, not yet implemented for extraction sessions)