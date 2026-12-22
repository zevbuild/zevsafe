/* ZevSafe Security Audit Page Logic (extracted for strict script-src 'self' CSP) */
document.addEventListener('DOMContentLoaded', () => {
    const chips = document.querySelectorAll('.sa-chip');
    const searchInput = document.getElementById('vuln-search');
    const tableRows = document.querySelectorAll('#vuln-table tbody tr');
    const cards = document.querySelectorAll('.vuln-card');

    let currentFilter = 'all';
    let currentSearch = '';

    function updateVisibility() {
        const searchLower = currentSearch.trim().toLowerCase();

        // Update Table Rows
        tableRows.forEach(row => {
            const sev = row.getAttribute('data-sev');
            const text = row.textContent.toLowerCase();
            const matchesFilter = (currentFilter === 'all') || (sev === currentFilter);
            const matchesSearch = !searchLower || text.includes(searchLower);

            row.style.display = (matchesFilter && matchesSearch) ? '' : 'none';
        });

        // Update Deep-Dive Cards
        cards.forEach(card => {
            const sev = card.getAttribute('data-sev');
            const text = card.textContent.toLowerCase();
            const matchesFilter = (currentFilter === 'all') || (sev === currentFilter);
            const matchesSearch = !searchLower || text.includes(searchLower);

            card.style.display = (matchesFilter && matchesSearch) ? '' : 'none';
        });
    }

    chips.forEach(chip => {
        chip.addEventListener('click', () => {
            chips.forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            currentFilter = chip.getAttribute('data-filter');
            updateVisibility();
        });
    });

    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            currentSearch = e.target.value;
            updateVisibility();
        });
    }

    // Smooth Active Header Tracking
    const sections = document.querySelectorAll('.sa-section');
    const navLinks = document.querySelectorAll('.sa-toc-link');

    window.addEventListener('scroll', () => {
        let current = '';
        sections.forEach(sec => {
            const secTop = sec.offsetTop - 120;
            if (window.scrollY >= secTop) {
                current = sec.getAttribute('id');
            }
        });

        navLinks.forEach(link => {
            link.classList.remove('active');
            if (link.getAttribute('href') === `#${current}`) {
                link.classList.add('active');
            }
        });
    }, { passive: true });

    // Service Worker Offline Registration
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
});
