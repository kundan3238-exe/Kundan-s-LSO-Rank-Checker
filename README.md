# Kundan's LSO Rank Checker (Chrome extension, Manifest V3)

Checks where YOUR business ranks in Google's local results for many keywords at once.

1. `chrome://extensions` -> Developer mode -> **Load unpacked** -> choose this folder.
2. Click the toolbar icon: the side panel opens.
3. Type your exact business name, paste keywords (one per line), press **Check rankings**.
   Keep the panel open while it runs.

For each keyword it opens Google's local results list (what "More places" opens) in a background window,
reads the businesses in ranking order (the first three are the local pack), skips sponsored entries,
ignores the map, and finds the business whose name matches exactly (case, punctuation and spacing ignored).
Keywords are checked one after another in a single tab.

Results appear in the panel (for example `dentist in ambazari - 1`) and as columns: Maps Link, Business Name, Keyword, Local Pack Rank.
**Copy for Google Sheets** copies them as tab-separated rows.
