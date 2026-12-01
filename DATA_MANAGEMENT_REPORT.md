# DATA_MANAGEMENT_REPORT.md — LinkedIn Post Extractor v3.5.0

## Date: 2026-12-01

## Collections

### CRUD Operations
- **Create**: `createCollection(name, description)` — generates unique ID, stores in IndexedDB `collections` store
- **Read**: `listCollections()`, `getCollection(id)`
- **Update**: `renameCollection(id, newName)`, `addToCollection(id, postIds)`, `removeFromCollection(id, postIds)`
- **Delete**: `deleteCollection(id)` — removes collection metadata only, posts preserved

### Collection Stats
- `getCollectionStats(id)` — returns post count, unique emails, hiring posts, post IDs
- Computed on-demand from results store

### Data Quality
- `getDataQuality()` — detects duplicates, missing authors, missing permalinks, invalid emails, incomplete records
- Returns quality score (0-100) based on problem count
- Returns up to 50 issues for review
- Never auto-deletes records

### Duplicate Detection
- `findDuplicates()` — groups records by dedupe key, returns groups with 2+ entries
- Uses existing `Deduplicator.buildDedupeKey` (postUrl > postId > content hash)

### Bulk Operations
- `bulkRemoveRecords(postIds)` — removes records by postId (cursor-based, in-place)
- Confirmation required in UI before execution

### Archive Sessions
- `archiveSession(sessionId)` — moves session to archived_sessions store, removes from active
- `listArchivedSessions()` — returns archived sessions sorted by archive date
- `restoreArchivedSession(sessionId)` — moves back to active sessions
- `deleteArchivedSession(sessionId)` — permanently removes archived session
- Archiving session metadata does NOT delete extracted posts

### Storage Usage
- `getStorageUsage()` — result count, session count, estimated bytes/MB

### Performance
- Cursor-based processing for bulk operations
- Collections stored in separate IndexedDB store (no impact on results store)
- Data quality computed on-demand (not cached)