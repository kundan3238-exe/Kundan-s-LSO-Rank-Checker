# Kundan's LSO Rank Checker

A Chrome extension that checks where your business appears in Google's Local Pack across multiple search keywords.

Designed for Local SEO professionals who want to monitor business visibility across location-based search queries without manually checking each keyword.

## Features

- **Bulk Keyword Checking** – Check multiple keywords in a single run.
- **Local Pack Rank Detection** – Identify business positions in Google's local search results.
- **Top 3 Ranking Identification** – Detect businesses appearing in the Local Pack.
- **Expanded Results Extraction** – Read expanded local results beyond the initial three listings.
- **Exact Business Matching** – Match business names while ignoring case, punctuation, and spacing differences.
- **Sponsored Listing Filtering** – Skip sponsored results when determining organic positions.
- **Google Sheets Export** – Copy ranking data in tab-separated format for easy spreadsheet use.
- **Chrome Side Panel** – Access the extension through Chrome's side panel.

## How It Works

1. Enter the exact business name.
2. Add multiple search keywords, one per line.
3. Start the ranking check.
4. The extension processes each keyword sequentially.
5. It reads Google's expanded local results and identifies the matching business.
6. View the ranking results and copy them into Google Sheets.

The extension checks the expanded local results list rather than relying on the map interface.

## Installation

### Requirements
- Google Chrome 116 or later.
- Active internet connection.

### Install Manually

1. Download or clone this repository.
2. Extract the ZIP file if downloaded.
3. Open Google Chrome.
4. Navigate to `chrome://extensions`.
5. Enable **Developer mode**.
6. Click **Load unpacked**.
7. Select the extracted `kundans-lso-rank-checker` folder.

The extension should now appear in your Chrome toolbar.

## Usage

1. Click the extension icon to open the side panel.
2. Enter your business name.
3. Paste your target keywords, one per line.
4. Click **Check Rankings**.
5. Keep the side panel open while the process runs.
6. Review the results.
7. Use **Copy for Google Sheets** to export the data.

## Results

The extension provides ranking information in the following format:

| Field | Description |
|---|---|
| Maps Link | Link to the relevant Google Maps result |
| Business Name | Name of the matching business |
| Keyword | Search keyword being checked |
| Local Pack Rank | Position in the local results |

## Permissions

The extension requests the following Chrome permissions:

| Permission | Purpose |
|---|---|
| `sidePanel` | Displays the extension interface in Chrome's side panel. |
| `scripting` | Executes scripts required for result extraction. |
| `storage` | Stores extension data locally. |
| `clipboardWrite` | Allows copying ranking results. |

Host access is limited to the relevant Google search and consent domains.

## Technology Stack

- JavaScript
- HTML5
- CSS3
- Chrome Extensions API
- Manifest V3

## Limitations

- Google search results can vary based on location, personalization, and search conditions.
- Google may change its page structure, which can affect extraction.
- CAPTCHA and consent challenges may interrupt automated checks.
- Ranking results represent the extracted Google local results at the time of checking, not guaranteed universal rankings.
- Keep the extension panel open while checks are running.

## Project Structure

```text
kundans-lso-rank-checker/
│
├── manifest.json
├── README.md
│
├── icons/
│   ├── icon16.png
│   ├── icon32.png
│   ├── icon48.png
│   └── icon128.png
│
└── src/
    ├── background.js
    │
    ├── content/
    │   └── rank.js
    │
    └── panel/
        ├── panel.css
        ├── panel.html
        └── panel.js
```

## Version

**Current Version:** 1.8.2

## Author

**Kundan Atel**

GitHub: [@kundan3238-exe](https://github.com/kundan3238-exe)

---

If you find this project useful, consider giving the repository a ⭐.


