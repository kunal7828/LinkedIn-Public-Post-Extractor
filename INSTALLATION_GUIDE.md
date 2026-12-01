# Installation Guide — LinkedIn Post Extractor v3.1.0

## Prerequisites
- Google Chrome 120+ (or Chromium-based browser: Edge, Brave, Opera)
- A LinkedIn account (for accessing search results)

## Installation (Developer Mode)

### Step 1: Extract the ZIP
1. Download `LinkedIn-Post-Extractor-v3.1.0.zip`
2. Extract to a folder (e.g., `C:\Extensions\LinkedIn-Post-Extractor`)

### Step 2: Load in Chrome
1. Open Chrome and navigate to `chrome://extensions/`
2. Enable **Developer mode** (toggle in top-right corner)
3. Click **Load unpacked**
4. Select the extracted folder (containing `manifest.json`)
5. The extension icon appears in the toolbar

### Step 3: Verify Installation
1. Click the extension icon — popup should open
2. Version should show **v3.1.0**
3. Status badge should show **Idle**
4. All buttons should be in correct initial state

## Usage

### Basic Workflow
1. Navigate to a LinkedIn search results page (e.g., `https://www.linkedin.com/search/results/content/?keywords=...`)
2. Click the extension icon to open the popup
3. Configure settings (scroll limit, delay, OCR, daily cap)
4. Click **Start** to begin extraction
5. Monitor progress via stats, progress bar, and email console
6. Click **Pause** / **Resume** / **Stop** as needed
7. Export results via **CSV**, **JSON**, or **HTML Report**
8. Use the **CLEAN EMAIL LIST** console for email management

### Email Console
- **Copy All**: Copies unique emails (one per line) to clipboard
- **Export TXT**: Downloads emails as plain text (one per line)
- **Export CSV**: Downloads emails as single-column CSV (header: `email`)
- **Export JSON**: Downloads emails as JSON array of strings
- **Clear List**: Removes stored emails (posts preserved)
- **Search**: Filter by email address or domain (view-only)

## Updating the Extension

### From previous version (v3.0.x)
1. Extract the new ZIP to a **new folder** (do not overwrite the old one)
2. Go to `chrome://extensions/`
3. Click **Remove** on the old version
4. Click **Load unpacked** and select the new folder
5. Your data (IndexedDB results, settings) will be preserved (same origin if same folder path)

### Important: Folder Path
- Always use the **same folder path** when updating to preserve IndexedDB data.
- If you change the folder path, Chrome treats it as a new extension (new storage).
- The nested `LinkedIn-Public-Post-Extractor/` v3.0.6 folder should be deleted to avoid confusion.

## Data Backup and Recovery

### What is stored
- **Results**: IndexedDB (`llpe` database, `results` store) — posts, emails, metadata
- **State**: `chrome.storage.local` (`llpe_state_v30`) — scan status, counters, processed IDs
- **Settings**: `chrome.storage.local` (`llpe_settings_v30`) — scroll limit, delay, OCR, daily cap

### Backup
1. Open Chrome DevTools on the extension popup (right-click → Inspect)
2. Go to **Application** → **IndexedDB** → **llpe** → **results**
3. Right-click → **Export** (Chrome 120+ supports IndexedDB export)
4. For settings: **Application** → **Local Storage** → `chrome-extension://<id>` → copy values

### Recovery
- If data is lost (e.g., extension reinstalled from different folder), re-run extraction to re-collect.
- `processedIds` in state enables crash recovery (scan resumes from last position).
- `inFlightRecord` recovers records extracted but not yet persisted.

### Clearing Data
- **Clear Results button**: Wipes all results + state (posts, emails, counters). Settings preserved.
- **Clear List button** (email console): Strips email payloads only. Posts and counters preserved.

## Known Limitations

See `KNOWN_LIMITATIONS.md` for details.

## Troubleshooting

| Issue | Solution |
|---|---|
| Extension not loading | Check `chrome://extensions/` for errors; ensure Developer mode is on |
| "No active tab" error | Open a LinkedIn search results page first |
| Empty results after scan | Check if LinkedIn changed their DOM (selectors may need updating) |
| Emails not showing | Emails are derived from stored results; if results store is empty, console shows 0 |
| OCR not working | Enable "OCR images for emails" in settings; requires network for Tesseract assets |
| Daily cap reached | Raise the cap in settings or wait until next day |
| Popup too tall | Collapse the Clean Email List console |