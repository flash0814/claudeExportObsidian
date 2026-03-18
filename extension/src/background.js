// background.js — Service worker
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'UPDATE_BADGE' && chrome.action?.setBadgeText) {
    const text = msg.count > 0 ? String(msg.count) : '';
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color: '#6B5CE7' });
  }
});
