/* ZevSafe User Guide Page Logic (extracted for strict script-src 'self' CSP) */
(function () {
    'use strict';

    document.addEventListener('click', (event) => {
        const btn = event.target.closest('.faq-btn[data-faq-id]');
        if (!btn) return;
        const id = btn.getAttribute('data-faq-id');
        const item = id ? document.getElementById(id) : null;
        if (item) {
            item.classList.toggle('open');
        }
    });

    // Service Worker registration
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('../sw.js', { scope: '/' })
                .then(reg => {
                    window.addEventListener('online', () => reg.update().catch(() => {}));
                    setInterval(() => reg.update().catch(() => {}), 10 * 60 * 1000);
                })
                .catch(err => console.warn('[ZevSafe PWA] SW registration failed:', err));
        });
    }
})();
