# BACKUP_RECOVERY_REPORT.md — LinkedIn Post Extractor v3.5.0

## Date: 2026-12-01

## Backup Format
- JSON with version, exportedAt, results, sessions, state, settings
- Includes all extracted records, session history, scan state, and settings
- Pretty-printed (2-space indent) for readability

## Backup Operations
- `exportBackup()`: Serializes all data to JSON string
- `importBackup(jsonStr)`: Validates + merges (dedup-safe)
  - Validates JSON structure
  - Validates each result has postId or postUrl
  - Merges: adds new records, skips duplicates (by dedupe key)
  - Restores sessions (if present, dedup by sessionId)
  - Restores settings (if present)
  - Returns `{ added, skipped, total }`

## Recovery
- Restore preview: shows added/skipped counts before committing
- Duplicate-safe: re-importing same backup adds 0 records
- Invalid JSON rejected with error message
- Invalid records rejected with error message
- Storage failure during restore logged, partial results preserved

## Integrity Verification
- JSON structure validation
- Record field validation (postId/postUrl required)
- Dedup key consistency check
- Session ID uniqueness check

## Limitations
- No incremental backup (full snapshot only)
- No backup history (single file per export)
- No automatic backup scheduling
- Backup file size grows with dataset (301KB for 1,004 records)