/**
 * ZevSafe Shared Responsive Navigation & Theme Shell (js/nav-shell.js)
 * Zero-dependency, strict CSP compliant (no dynamic eval, no inline styles, no raw HTML injection, no external calls).
 * Exposes window.ZevNavShell.
 */
(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(root);
    } else {
        root.ZevNavShell = factory(root);
    }
})(typeof window !== 'undefined' ? window : globalThis, function (win) {
    'use strict';

    var THEME_KEY = 'zevsafe_theme';
    var DESKTOP_BREAKPOINT = 900;
    var HIDE_SCROLL_THRESHOLD = 80;
    var SCROLL_DELTA_MIN = 8;

    var doc = win && win.document ? win.document : null;
    var boundThemeButtons = typeof WeakSet === 'function' ? new WeakSet() : null;
    var state = {
        initialized: false,
        drawerOpen: false,
        lastTrigger: null,
        lastScrollY: 0,
        scrollTicking: false,
        rootPrefix: null
    };

    function getRootPrefix() {
        if (!doc) return './';
        var html = doc.documentElement;
        var body = doc.body;
        var explicit = (html && html.getAttribute('data-zs-root')) ||
                       (body && body.getAttribute('data-zs-root'));
        if (explicit) {
            return explicit.charAt(explicit.length - 1) === '/' ? explicit : explicit + '/';
        }
        var scriptEl = doc.querySelector('script[src*="nav-shell.js"]');
        if (scriptEl) {
            var src = scriptEl.getAttribute('src') || '';
            var idx = src.indexOf('js/nav-shell.js');
            if (idx >= 0) {
                return idx === 0 ? './' : src.slice(0, idx);
            }
        }
        return './';
    }

    function readSavedTheme() {
        try {
            var saved = win.localStorage ? win.localStorage.getItem(THEME_KEY) : null;
            return saved === 'light' ? 'light' : 'dark';
        } catch (err) {
            return 'dark';
        }
    }

    function writeSavedTheme(theme) {
        try {
            if (win.localStorage) {
                win.localStorage.setItem(THEME_KEY, theme);
            }
        } catch (err) {
            // Storage may be unavailable in restricted contexts.
        }
    }

    function isThemeExternal() {
        if (!doc) return false;
        var html = doc.documentElement;
        var body = doc.body;
        return (html && html.getAttribute('data-nav-shell-theme') === 'external') ||
               (body && body.getAttribute('data-nav-shell-theme') === 'external');
    }

    function isMenuExternal() {
        if (!doc) return false;
        var html = doc.documentElement;
        var body = doc.body;
        return (html && html.getAttribute('data-nav-shell-menu') === 'external') ||
               (body && body.getAttribute('data-nav-shell-menu') === 'external');
    }

    function isReducedMotion() {
        if (!win || typeof win.matchMedia !== 'function') return false;
        return win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    function getCurrentIsLight() {
        if (!doc) return false;
        return doc.documentElement.classList.contains('light-theme') ||
               (doc.body && doc.body.classList.contains('light-theme')) ||
               doc.documentElement.getAttribute('data-theme') === 'light';
    }

    function syncThemeButtons(isLight) {
        if (!doc) return;
        var themeName = isLight ? 'light' : 'dark';
        var labelText = isLight ? 'Light mode' : 'Dark mode';
        var ariaText = isLight ? 'Switch to dark theme' : 'Switch to light theme';
        var buttons = doc.querySelectorAll(
            '.zs-theme-btn, [data-zs-theme-toggle], #btn-theme-toggle, #btn-theme-toggle-mobile'
        );

        for (var i = 0; i < buttons.length; i++) {
            var btn = buttons[i];
            btn.setAttribute('aria-pressed', isLight ? 'true' : 'false');
            btn.setAttribute('data-theme-state', themeName);
            btn.setAttribute('title', ariaText);

            var labelNode = btn.querySelector('.zs-theme-label');
            if (labelNode) {
                labelNode.textContent = labelText;
            }
        }

        var mobileBadge = doc.getElementById('mn-theme-badge');
        if (mobileBadge) {
            mobileBadge.textContent = isLight ? 'Light' : 'Dark';
        }
    }

    function applyTheme(isLight, persist) {
        if (!doc) return;
        var light = Boolean(isLight);
        var themeName = light ? 'light' : 'dark';

        doc.documentElement.classList.toggle('light-theme', light);
        doc.documentElement.setAttribute('data-theme', themeName);
        if (doc.body) {
            doc.body.classList.toggle('light-theme', light);
        }

        if (persist) {
            writeSavedTheme(themeName);
        }
        syncThemeButtons(light);
    }

    function toggleTheme() {
        applyTheme(!getCurrentIsLight(), true);
    }

    function initTheme() {
        if (!doc) return;
        var external = isThemeExternal();

        if (!external) {
            applyTheme(readSavedTheme() === 'light', false);
        } else {
            // Keep document & buttons synchronized without hijacking external handlers.
            var initialLight = readSavedTheme() === 'light' || getCurrentIsLight();
            if (doc.body && doc.documentElement.classList.contains('light-theme')) {
                doc.body.classList.add('light-theme');
            }
            doc.documentElement.setAttribute('data-theme', initialLight ? 'light' : 'dark');
            syncThemeButtons(initialLight);

            if (typeof win.MutationObserver === 'function') {
                var observer = new win.MutationObserver(function () {
                    var lightNow = doc.documentElement.classList.contains('light-theme');
                    if (doc.body) {
                        doc.body.classList.toggle('light-theme', lightNow);
                    }
                    doc.documentElement.setAttribute('data-theme', lightNow ? 'light' : 'dark');
                    syncThemeButtons(lightNow);
                });
                observer.observe(doc.documentElement, {
                    attributes: true,
                    attributeFilter: ['class']
                });
            }
            return;
        }

        var buttons = doc.querySelectorAll(
            '.zs-theme-btn, [data-zs-theme-toggle], #btn-theme-toggle, #btn-theme-toggle-mobile'
        );
        for (var i = 0; i < buttons.length; i++) {
            var btn = buttons[i];
            if (boundThemeButtons && boundThemeButtons.has(btn)) continue;
            if (boundThemeButtons) boundThemeButtons.add(btn);
            btn.setAttribute('data-zs-theme-managed', 'true');
            btn.addEventListener('click', toggleTheme);
        }
    }

    function getFocusableElements(container) {
        if (!container) return [];
        var selector = [
            'a[href]',
            'button:not([disabled])',
            'input:not([disabled]):not([type="hidden"])',
            'select:not([disabled])',
            'textarea:not([disabled])',
            '[tabindex]:not([tabindex="-1"])'
        ].join(', ');
        var nodes = container.querySelectorAll(selector);
        var list = [];
        for (var i = 0; i < nodes.length; i++) {
            var node = nodes[i];
            if (node.offsetParent !== null || node === doc.activeElement) {
                list.push(node);
            }
        }
        return list;
    }

    function setHeaderVisible(visible) {
        if (!doc) return;
        var header = doc.querySelector('.zs-header');
        if (!header) return;
        header.classList.toggle('zs-header--hidden', !visible);
    }

    function initDrawer() {
        if (!doc || isMenuExternal()) return;
        var drawer = doc.querySelector('.zs-drawer');
        if (!drawer) return;

        var panel = drawer.querySelector('.zs-drawer-panel') || drawer;
        var openButtons = doc.querySelectorAll('[data-zs-menu-open]');
        var closeButtons = drawer.querySelectorAll('[data-zs-menu-close], .zs-drawer-backdrop');
        var navLinks = drawer.querySelectorAll('.zs-drawer-link');

        function setTriggersExpanded(expanded) {
            for (var i = 0; i < openButtons.length; i++) {
                openButtons[i].setAttribute('aria-expanded', expanded ? 'true' : 'false');
            }
        }

        function openDrawer(trigger) {
            if (state.drawerOpen) return;
            state.drawerOpen = true;
            state.lastTrigger = trigger || doc.activeElement;
            drawer.classList.add('is-open');
            drawer.setAttribute('aria-hidden', 'false');
            if (doc.body) {
                doc.body.classList.add('zs-nav-open');
            }
            setTriggersExpanded(true);
            setHeaderVisible(true);

            var closeBtn = drawer.querySelector('.zs-drawer-close');
            if (closeBtn && typeof closeBtn.focus === 'function') {
                closeBtn.focus();
            } else {
                var focusables = getFocusableElements(panel);
                if (focusables.length > 0 && typeof focusables[0].focus === 'function') {
                    focusables[0].focus();
                }
            }
        }

        function closeDrawer(restoreFocus) {
            if (!state.drawerOpen) return;
            state.drawerOpen = false;
            if (!restoreFocus && drawer.contains(doc.activeElement) && typeof doc.activeElement.blur === 'function') {
                doc.activeElement.blur();
            }
            drawer.classList.remove('is-open');
            drawer.setAttribute('aria-hidden', 'true');
            if (doc.body) {
                doc.body.classList.remove('zs-nav-open');
            }
            setTriggersExpanded(false);

            if (restoreFocus && state.lastTrigger && typeof state.lastTrigger.focus === 'function') {
                state.lastTrigger.focus();
            }
            state.lastTrigger = null;
        }

        for (var i = 0; i < openButtons.length; i++) {
            (function (btn) {
                btn.addEventListener('click', function () {
                    if (state.drawerOpen) {
                        closeDrawer(true);
                    } else {
                        openDrawer(btn);
                    }
                });
            })(openButtons[i]);
        }

        for (var j = 0; j < closeButtons.length; j++) {
            closeButtons[j].addEventListener('click', function () {
                closeDrawer(true);
            });
        }

        for (var k = 0; k < navLinks.length; k++) {
            navLinks[k].addEventListener('click', function () {
                closeDrawer(false);
            });
        }

        doc.addEventListener('keydown', function (event) {
            if (!state.drawerOpen) return;
            if (event.key === 'Escape' || event.key === 'Esc') {
                event.preventDefault();
                closeDrawer(true);
                return;
            }
            if (event.key === 'Tab') {
                var focusables = getFocusableElements(panel);
                if (focusables.length === 0) return;
                var first = focusables[0];
                var last = focusables[focusables.length - 1];
                if (!panel.contains(doc.activeElement)) {
                    event.preventDefault();
                    (event.shiftKey ? last : first).focus();
                    return;
                }
                if (event.shiftKey && doc.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && doc.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }
        });

        win.addEventListener('resize', function () {
            if (state.drawerOpen && win.innerWidth > DESKTOP_BREAKPOINT) {
                closeDrawer(false);
            }
        }, { passive: true });
    }

    function initAutoHideHeader() {
        if (!doc) return;
        var header = doc.querySelector('.zs-header');
        if (!header) return;

        header.addEventListener('focusin', function () {
            header.classList.remove('zs-header--hidden');
        });

        state.lastScrollY = win.scrollY || win.pageYOffset || 0;

        function update() {
            state.scrollTicking = false;
            var currentY = win.scrollY || win.pageYOffset || 0;
            var maxScroll = Math.max(0, doc.documentElement.scrollHeight - win.innerHeight);
            if (currentY < 0) currentY = 0;
            if (currentY > maxScroll) currentY = maxScroll;

            if (state.drawerOpen || isReducedMotion() || currentY <= HIDE_SCROLL_THRESHOLD) {
                header.classList.remove('zs-header--hidden');
                state.lastScrollY = currentY;
                return;
            }

            var delta = currentY - state.lastScrollY;
            if (delta > SCROLL_DELTA_MIN) {
                header.classList.add('zs-header--hidden');
                state.lastScrollY = currentY;
            } else if (delta < -SCROLL_DELTA_MIN) {
                header.classList.remove('zs-header--hidden');
                state.lastScrollY = currentY;
            }
        }

        win.addEventListener('scroll', function () {
            if (!state.scrollTicking) {
                state.scrollTicking = true;
                if (typeof win.requestAnimationFrame === 'function') {
                    win.requestAnimationFrame(update);
                } else {
                    update();
                }
            }
        }, { passive: true });
    }

    function enhanceScrollContainers() {
        if (!doc) return;
        var containers = doc.querySelectorAll('.zs-table-scroll, pre');
        for (var i = 0; i < containers.length; i++) {
            var el = containers[i];
            if (!el.hasAttribute('tabindex')) {
                el.setAttribute('tabindex', '0');
            }
            if (el.classList.contains('zs-table-scroll') && !el.hasAttribute('role')) {
                el.setAttribute('role', 'region');
            }
        }
    }

    function isSwExternal() {
        if (!doc) return false;
        var html = doc.documentElement;
        var body = doc.body;
        return (html && html.getAttribute('data-nav-shell-sw') === 'external') ||
               (body && body.getAttribute('data-nav-shell-sw') === 'external');
    }

    function showUpdateBanner(waitingWorker) {
        if (!doc || !doc.body || !waitingWorker) return;
        if (doc.getElementById('zs-update-banner')) return;

        var banner = doc.createElement('div');
        banner.id = 'zs-update-banner';
        banner.className = 'zs-update-banner';
        banner.setAttribute('role', 'status');
        banner.setAttribute('aria-live', 'polite');

        var message = doc.createElement('span');
        message.className = 'zs-update-banner-text';
        message.textContent = 'A new version of ZevSafe is available.';

        var actions = doc.createElement('div');
        actions.className = 'zs-update-banner-actions';

        var updateBtn = doc.createElement('button');
        updateBtn.type = 'button';
        updateBtn.className = 'zs-update-btn zs-update-btn--primary';
        updateBtn.textContent = 'Update Now';

        var dismissBtn = doc.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'zs-update-btn zs-update-btn--dismiss';
        dismissBtn.setAttribute('aria-label', 'Dismiss update notification');
        dismissBtn.textContent = 'Dismiss';

        var reloading = false;
        updateBtn.addEventListener('click', function () {
            if (reloading) return;
            reloading = true;
            updateBtn.disabled = true;
            updateBtn.textContent = 'Updating...';
            try {
                if (win.navigator && win.navigator.serviceWorker) {
                    win.navigator.serviceWorker.addEventListener('controllerchange', function () {
                        win.location.reload();
                    }, { once: true });
                }
                waitingWorker.postMessage({ type: 'SKIP_WAITING' });
            } catch (err) {
                win.location.reload();
            }
        });

        dismissBtn.addEventListener('click', function () {
            if (banner.parentNode) {
                banner.parentNode.removeChild(banner);
            }
        });

        actions.appendChild(updateBtn);
        actions.appendChild(dismissBtn);
        banner.appendChild(message);
        banner.appendChild(actions);
        doc.body.appendChild(banner);
    }

    function initServiceWorkerUpdateBanner() {
        if (!doc || !win || isSwExternal()) return;
        if (win.location && win.location.protocol === 'file:') return;
        var sw = win.navigator && win.navigator.serviceWorker;
        if (!sw || typeof sw.getRegistration !== 'function') return;

        function bindRegistration(reg) {
            if (!reg) return;
            if (reg.waiting) {
                showUpdateBanner(reg.waiting);
            }
            reg.addEventListener('updatefound', function () {
                var installing = reg.installing;
                if (!installing) return;
                installing.addEventListener('statechange', function () {
                    if (installing.state === 'installed' && sw.controller) {
                        showUpdateBanner(reg.waiting || installing);
                    }
                });
            });
        }

        try {
            sw.getRegistration('/').then(bindRegistration).catch(function () {
                // Ignore cleanly when no SW registration exists or scope differs.
            });
        } catch (err) {
            // Ignore cleanly in restricted contexts.
        }
    }

    function init() {
        if (!doc || state.initialized) return;
        state.initialized = true;
        state.rootPrefix = getRootPrefix();
        initTheme();
        initDrawer();
        initAutoHideHeader();
        enhanceScrollContainers();
        initServiceWorkerUpdateBanner();
    }

    if (doc) {
        if (doc.readyState === 'loading') {
            doc.addEventListener('DOMContentLoaded', init);
        } else {
            init();
        }
    }

    return {
        THEME_KEY: THEME_KEY,
        init: init,
        applyTheme: applyTheme,
        toggleTheme: toggleTheme,
        getRootPrefix: getRootPrefix,
        isThemeExternal: isThemeExternal,
        isSwExternal: isSwExternal
    };
});
