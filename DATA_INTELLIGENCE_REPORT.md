# DATA_INTELLIGENCE_REPORT.md — LinkedIn Post Extractor v3.4.0

## Date: 2026-12-01

## Data Intelligence Features

### Top Domains
- Counts email domains across all extracted records
- Deduplicates per record (same domain counted once per post)
- Sorted by count (descending), top 10
- Displayed in Data Intelligence panel

### Top Hiring Keywords
- Counts hiring posts per search keyword
- Only includes posts with isHiring=true
- Sorted by count (descending), top 10

### Multi-Post Authors
- Identifies authors appearing in 2+ extracted posts
- Sorted by post count (descending), top 10
- Includes author name and profile URL

### Top Email Keywords
- Ranks search keywords by unique emails generated
- Counts distinct emails per keyword
- Sorted by unique email count (descending), top 10

### Email Discovery Trends
- Daily email counts for last 14 days
- Rendered as bar chart in Analytics Dashboard

### Implementation
- All aggregations in `Storage.getDataIntelligence()`
- Single pass over results for all metrics
- O(n) time complexity
- No external dependencies

### Limitations
- No machine learning or NLP
- No employment/intent inference
- No contact validity verification
- Domain classification is purely syntactic (email domain extraction)