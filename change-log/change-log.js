/* ZevSafe Changelog Page Logic (extracted for strict script-src 'self' CSP) */
(function () {
    'use strict';

    const searchInput = document.getElementById('cl-search');
    const filterChips = document.querySelectorAll('.cl-chip[data-filter]');
    const cards = document.querySelectorAll('.cl-card');
    const emptyState = document.getElementById('cl-empty');
    const resetBtn = document.getElementById('btn-cl-reset-search');
    const liveStatusEl = document.getElementById('cl-live-version-status');

    let currentFilter = 'all';

    function filterChangelog() {
        const query = searchInput ? searchInput.value.toLowerCase().trim() : '';
        let visibleCount = 0;

        cards.forEach(card => {
            const version = card.getAttribute('data-version');
            const text = card.textContent.toLowerCase();

            const matchesFilter = (currentFilter === 'all') || (version === currentFilter);
            const matchesQuery = !query || text.includes(query);

            if (matchesFilter && matchesQuery) {
                card.classList.remove('hidden');
                visibleCount++;
            } else {
                card.classList.add('hidden');
            }
        });

        if (emptyState) {
            if (visibleCount === 0) {
                emptyState.classList.add('visible');
            } else {
                emptyState.classList.remove('visible');
            }
        }
    }

    function resetSearch() {
        if (searchInput) searchInput.value = '';
        currentFilter = 'all';
        filterChips.forEach(c => {
            if (c.getAttribute('data-filter') === 'all') c.classList.add('active');
            else c.classList.remove('active');
        });
        filterChangelog();
    }

    filterChips.forEach(chip => {
        chip.addEventListener('click', () => {
            filterChips.forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            currentFilter = chip.getAttribute('data-filter');
            filterChangelog();
        });
    });

    if (searchInput) {
        searchInput.addEventListener('input', () => {
            filterChangelog();
        });
    }

    if (resetBtn) {
        resetBtn.addEventListener('click', resetSearch);
    }

    // Same-origin live release status check (fails silently offline / on file:)
    if (liveStatusEl && typeof fetch === 'function' && location.protocol !== 'file:') {
        const latestCard = document.querySelector('.cl-card[data-release-tag]');
        const localTag = latestCard ? latestCard.getAttribute('data-release-tag') : '';
        fetch('/version.json', { cache: 'no-store' })
            .then(res => (res.ok ? res.json() : null))
            .then(data => {
                if (!data || typeof data.tag !== 'string' || !data.tag.trim()) return;
                const liveTag = data.tag.trim();
                if (localTag && liveTag === localTag) {
                    liveStatusEl.textContent = 'Up to date (' + liveTag + ')';
                } else {
                    liveStatusEl.textContent = 'Live: ' + liveTag;
                }
                liveStatusEl.hidden = false;
            })
            .catch(() => {
                // Silent offline fallback
            });
    }

    // Service Worker Offline Registration
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('../sw.js', { scope: '/' })
                .then(reg => {
                    console.log('[ZevSafe PWA] SW registered on changelog page.');
                    window.addEventListener('online', () => reg.update().catch(() => {}));
                    setInterval(() => reg.update().catch(() => {}), 10 * 60 * 1000);
                })
                .catch(err => console.warn('[ZevSafe PWA] SW registration failed:', err));
        });
    }
})();
