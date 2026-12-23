// The whole interface lives in the side panel; clicking the toolbar icon opens it.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
