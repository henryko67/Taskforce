/* global localStorage, window, document */
(() => {
  // Apply the palette before the first paint, even when storage is blocked.
  let theme;
  try {
    theme = localStorage.getItem('taskforce-theme');
  } catch {
    // Fall back to the system preference.
  }
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.explicitTheme = 'true';
  } else {
    document.documentElement.dataset.theme = window.matchMedia?.('(prefers-color-scheme: dark)')
      .matches
      ? 'dark'
      : 'light';
  }
})();
