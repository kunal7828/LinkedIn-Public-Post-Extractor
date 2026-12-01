# DATA_QUALITY_REPORT.md — LinkedIn Post Extractor v3.5.0

## Date: 2026-12-01

## Data Quality Checks

### Duplicate Detection
- Groups records by dedupe key (postUrl > postId > content hash)
- Returns groups with 2+ entries
- Reports total duplicate count

### Missing Author Detection
- Records where `authorName` is empty or whitespace-only
- Reported as issue with postId

### Missing Permalink Detection
- Records where `postUrl` is empty or whitespace-only
- Reported as issue with postId

### Invalid Email Detection
- Validates all emails in `emails[]` and `email` fields
- Uses `EmailCleaner.isValidEmail` (format, domain, TLD validation)
- Reports each invalid email with postId and email

### Incomplete Record Detection
- Records where `postText` is empty or < 10 characters
- Reported as issue with postId

### Quality Score
- Formula: `100 - (problemCount / totalRecords) * 100`
- Clamped to 0-100
- problemCount = duplicates + missingAuthor + missingPermalink + invalidEmails + incomplete

### Safety
- Never automatically deletes records
- Issues list capped at 50 entries
- Quality score is informational only