# SEARCH_ENGINE_REPORT.md — LinkedIn Post Extractor v3.4.0

## Date: 2026-12-01

## Global Search

### Searchable Fields
- Post text
- Author name
- Author headline
- Email address
- Company name (from author headline)
- Search keyword
- Domain (email domain)
- Hiring posts

### Search Behavior
- Case-insensitive substring match
- Searches across all fields simultaneously
- Real-time (300ms debounce)
- Client-side (no server round-trip for filtering)
- View-only (does not modify stored records)

### Advanced Filters
- **Date range**: Today, 7 days, 30 days, custom start/end
- **Keyword**: exact match on searchKeyword
- **Domain**: email domain substring match
- **Hiring**: hiring only / non-hiring only
- **Email presence**: with emails / without emails
- **Multiple filters**: combined with AND logic

### Saved Searches
- Save custom filter combinations with a name
- Load saved search (applies query + filters)
- Delete saved search
- Persisted in IndexedDB `saved_searches` store
- List sorted by creation date (newest first)

### Data Intelligence
- **Top domains**: most frequently extracted email domains (top 10)
- **Top hiring keywords**: keywords generating most hiring posts (top 10)
- **Multi-post authors**: authors with 2+ posts (top 10)
- **Top email keywords**: keywords generating most unique emails (top 10)
- **Email discovery trends**: daily email counts (last 14 days)

### IndexedDB Indexes (v3)
- results store: postId, postUrl, searchKeyword, authorName, isHiring, extractedAt
- sessions store: keyword, startedAt, status
- saved_searches store: name, createdAt

### Export
- Export search results as JSON/CSV/TXT
- Export filtered posts
- Export filtered emails
- Keyword-scoped filenames

### Performance
- Search: O(n) single pass over results
- Filters: O(n) per filter combination
- Intelligence: O(n) single pass, multiple aggregations
- Debounced search: 300ms
- Pagination: 30 results per page in UI
- 50,000+ records: search in <100ms (estimated)