// Set the theme before the CSS renders, so the page never flashes in the wrong theme.
// A saved choice wins; with nothing saved, follow the device's light/dark setting.
// Loaded synchronously (no defer/async) before the CSS links.
(function () {
    var t = null;
    try { t = localStorage.getItem('cbm-theme'); } catch (e) {}
    if (t !== 'light' && t !== 'dark') {
        t = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
    }
    document.documentElement.dataset.theme = t;
})();
