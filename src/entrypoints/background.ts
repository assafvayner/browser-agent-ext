export default defineBackground(() => {
  // Open the side panel when the toolbar action is clicked.
  chrome.runtime.onInstalled.addListener(() => {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {
      // sidePanel API unavailable (e.g. older Chrome) — panel can still be opened manually.
    });
  });

  // Also set on startup: SW restarts are routine in MV3 and behavior must persist.
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});