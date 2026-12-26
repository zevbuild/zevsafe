/**
 * ZevSafe Shared File Explorer Core Helpers (js/explorer-core.js)
 * Zero-dependency, strict CSP compliant (no dynamic eval, no inline styles, no raw HTML injection, no external calls).
 * Exposes window.ZevExplorerCore (UMD/IIFE).
 */
(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(root);
    } else {
        root.ZevExplorerCore = factory(root);
    }
})(typeof window !== 'undefined' ? window : globalThis, function (win) {
    'use strict';

    var PAGE_SIZE = 200;
    var MAX_HASH_BYTES = 104857600; // 100 MiB

    // Bidi override/isolate markers + BOM + ASCII control chars + filesystem illegal chars
    var BIDI_AND_CONTROL_RE = /[\u0000-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
    var ILLEGAL_CHARS_RE = /[<>:"/\\|?*]/g;
    var RESERVED_WINDOWS_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

    var siblingState = {
        items: [],
        opener: null
    };

    var activeMenuState = null;

    function sanitizeName(name) {
        if (typeof name !== 'string') return '';
        var cleaned = name
            .replace(BIDI_AND_CONTROL_RE, '')
            .replace(ILLEGAL_CHARS_RE, '')
            .trim()
            .replace(/[. ]+$/, '')
            .trim();

        if (!cleaned || cleaned === '.' || cleaned === '..') {
            return '';
        }
        if (RESERVED_WINDOWS_RE.test(cleaned)) {
            return '';
        }
        return cleaned;
    }

    function isFolderEntry(entry) {
        if (!entry || typeof entry !== 'object') return false;
        return Boolean(
            entry.isFolder === true ||
            entry.isDir === true ||
            entry.type === 'folder' ||
            entry.type === 'dir'
        );
    }

    function getEntryName(entry) {
        if (!entry || typeof entry !== 'object') return '';
        return String(entry.name || entry.path || '');
    }

    function getEntryExtension(entry) {
        var name = getEntryName(entry);
        var dot = name.lastIndexOf('.');
        if (dot <= 0 || dot === name.length - 1) return '';
        return name.slice(dot + 1).toLowerCase();
    }

    function compareNames(a, b) {
        return getEntryName(a).localeCompare(getEntryName(b), undefined, {
            numeric: true,
            sensitivity: 'base'
        });
    }

    function sortEntries(entries, mode) {
        if (!Array.isArray(entries)) return [];
        var sortMode = typeof mode === 'string' ? mode : 'name-asc';
        var copy = entries.slice();

        copy.sort(function (a, b) {
            var aFolder = isFolderEntry(a);
            var bFolder = isFolderEntry(b);
            if (aFolder !== bFolder) {
                return aFolder ? -1 : 1;
            }

            if (sortMode === 'name-desc') {
                return compareNames(b, a);
            }
            if (sortMode === 'size-desc') {
                var diffDesc = (Number(b && b.size) || 0) - (Number(a && a.size) || 0);
                return diffDesc !== 0 ? diffDesc : compareNames(a, b);
            }
            if (sortMode === 'size-asc') {
                var diffAsc = (Number(a && a.size) || 0) - (Number(b && b.size) || 0);
                return diffAsc !== 0 ? diffAsc : compareNames(a, b);
            }
            if (sortMode === 'type') {
                var extA = getEntryExtension(a);
                var extB = getEntryExtension(b);
                if (extA !== extB) {
                    if (!extA) return 1;
                    if (!extB) return -1;
                    return extA.localeCompare(extB);
                }
                return compareNames(a, b);
            }
            return compareNames(a, b);
        });

        return copy;
    }

    function computeRangeSelection(orderedPaths, anchorPath, targetPath) {
        if (!Array.isArray(orderedPaths) || orderedPaths.length === 0) return [];
        var targetIdx = orderedPaths.indexOf(targetPath);
        if (targetIdx === -1) return [];
        var anchorIdx = orderedPaths.indexOf(anchorPath);
        if (anchorIdx === -1) return [orderedPaths[targetIdx]];
        var start = Math.min(anchorIdx, targetIdx);
        var end = Math.max(anchorIdx, targetIdx);
        return orderedPaths.slice(start, end + 1);
    }

    function paginateEntries(entries, limit) {
        var list = Array.isArray(entries) ? entries : [];
        var total = list.length;
        var cap = (typeof limit === 'number' && isFinite(limit) && limit > 0)
            ? Math.floor(limit)
            : PAGE_SIZE;
        var visible = list.slice(0, cap);
        return {
            visible: visible,
            remaining: Math.max(0, total - visible.length),
            total: total
        };
    }

    function getSubtleCrypto() {
        if (win && win.crypto && win.crypto.subtle) return win.crypto.subtle;
        if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) {
            return globalThis.crypto.subtle;
        }
        return null;
    }

    function computeSha256Hex(bytes) {
        var subtle = getSubtleCrypto();
        if (!subtle) {
            return Promise.reject(new Error('WebCrypto SHA-256 is unavailable.'));
        }

        var source;
        if (bytes instanceof Uint8Array) {
            source = bytes;
        } else if (bytes instanceof ArrayBuffer) {
            source = new Uint8Array(bytes);
        } else {
            return Promise.reject(new TypeError('Input must be a Uint8Array or ArrayBuffer.'));
        }

        if (source.byteLength > MAX_HASH_BYTES) {
            return Promise.reject(new Error('File exceeds 100 MB SHA-256 limit.'));
        }

        var tempCopy = new Uint8Array(source.byteLength);
        tempCopy.set(source);

        return subtle.digest('SHA-256', tempCopy).then(function (digestBuffer) {
            var digestBytes = new Uint8Array(digestBuffer);
            var hex = '';
            for (var i = 0; i < digestBytes.length; i++) {
                var byteHex = digestBytes[i].toString(16);
                hex += byteHex.length === 1 ? '0' + byteHex : byteHex;
            }
            return hex;
        }).finally(function () {
            tempCopy.fill(0);
        });
    }

    function formatExactSize(bytes) {
        var n = Number(bytes);
        if (!isFinite(n) || n < 0) n = 0;
        var exact = Math.floor(n);
        var exactLabel = exact.toLocaleString('en-US') + (exact === 1 ? ' byte' : ' bytes');
        if (exact < 1024) {
            return exact + ' B (' + exactLabel + ')';
        }
        var units = ['KB', 'MB', 'GB', 'TB'];
        var value = exact / 1024;
        var unitIdx = 0;
        while (value >= 1024 && unitIdx < units.length - 1) {
            value /= 1024;
            unitIdx++;
        }
        return value.toFixed(1) + ' ' + units[unitIdx] + ' (' + exactLabel + ')';
    }

    function setPreviewableSiblings(items, openerFn) {
        if (!Array.isArray(items)) {
            siblingState.items = [];
        } else {
            var normalized = [];
            for (var i = 0; i < items.length; i++) {
                var item = items[i];
                if (!item || typeof item.path !== 'string') continue;
                normalized.push({
                    path: item.path,
                    name: typeof item.name === 'string' ? item.name : item.path
                });
            }
            siblingState.items = normalized;
        }
        siblingState.opener = typeof openerFn === 'function' ? openerFn : null;
    }

    function getPreviewableSiblings() {
        var cloned = [];
        for (var i = 0; i < siblingState.items.length; i++) {
            cloned.push({
                path: siblingState.items[i].path,
                name: siblingState.items[i].name
            });
        }
        return {
            items: cloned,
            opener: siblingState.opener
        };
    }

    function getDocument() {
        return (win && win.document) ? win.document : null;
    }

    function getEnabledMenuButtons(menuEl) {
        if (!menuEl || typeof menuEl.querySelectorAll !== 'function') return [];
        var nodes = menuEl.querySelectorAll('.zs-action-menu-item');
        var enabled = [];
        for (var i = 0; i < nodes.length; i++) {
            if (!nodes[i].disabled) enabled.push(nodes[i]);
        }
        return enabled;
    }

    function closeActionMenu(restoreFocus) {
        if (!activeMenuState) return false;
        var st = activeMenuState;
        activeMenuState = null;

        var doc = getDocument();
        if (doc && typeof doc.removeEventListener === 'function' && st.onKeydown) {
            doc.removeEventListener('keydown', st.onKeydown);
        }
        if (st.backdrop && st.backdrop.parentNode && typeof st.backdrop.parentNode.removeChild === 'function') {
            st.backdrop.parentNode.removeChild(st.backdrop);
        }
        if (st.anchorEl && typeof st.anchorEl.setAttribute === 'function') {
            st.anchorEl.setAttribute('aria-expanded', 'false');
        }
        if (restoreFocus && st.anchorEl && typeof st.anchorEl.focus === 'function') {
            st.anchorEl.focus();
        }
        return true;
    }

    function showActionMenu(anchorEl, items, title) {
        closeActionMenu(false);
        var doc = getDocument();
        if (!doc || !doc.body || !Array.isArray(items)) return null;

        var visibleItems = [];
        for (var i = 0; i < items.length; i++) {
            var raw = items[i];
            if (!raw || raw.hidden) continue;
            visibleItems.push(raw);
        }
        if (visibleItems.length === 0) return null;

        var isMobile = (typeof win.innerWidth === 'number') && win.innerWidth <= 768;
        var backdrop = doc.createElement('div');
        backdrop.className = 'zs-action-menu-backdrop';
        backdrop.setAttribute('role', 'presentation');

        var menu = doc.createElement('div');
        menu.className = 'zs-action-menu ' + (isMobile ? 'zs-action-menu--sheet' : 'zs-action-menu--popover');
        menu.setAttribute('role', 'menu');
        if (typeof title === 'string' && title.trim()) {
            menu.setAttribute('aria-label', title.trim());
            var titleEl = doc.createElement('div');
            titleEl.className = 'zs-action-menu-title';
            titleEl.textContent = title.trim();
            menu.appendChild(titleEl);
        } else {
            menu.setAttribute('aria-label', 'Actions');
        }

        for (var j = 0; j < visibleItems.length; j++) {
            (function (item) {
                var btn = doc.createElement('button');
                btn.type = 'button';
                btn.className = 'zs-action-menu-item' + (item.danger ? ' zs-action-menu-item--danger' : '');
                btn.setAttribute('role', 'menuitem');
                btn.disabled = Boolean(item.disabled);

                if (typeof item.icon === 'string' && item.icon) {
                    var iconEl = doc.createElement('span');
                    iconEl.className = 'zs-action-menu-icon';
                    iconEl.setAttribute('aria-hidden', 'true');
                    iconEl.textContent = item.icon;
                    btn.appendChild(iconEl);
                }

                var labelEl = doc.createElement('span');
                labelEl.className = 'zs-action-menu-label';
                labelEl.textContent = typeof item.label === 'string' ? item.label : '';
                btn.appendChild(labelEl);

                btn.addEventListener('click', function (ev) {
                    if (ev && typeof ev.stopPropagation === 'function') {
                        ev.stopPropagation();
                    }
                    if (btn.disabled) return;
                    closeActionMenu(false);
                    if (typeof item.onClick === 'function') {
                        item.onClick();
                    }
                });

                menu.appendChild(btn);
            })(visibleItems[j]);
        }

        backdrop.addEventListener('click', function (ev) {
            if (!ev || ev.target === backdrop) {
                closeActionMenu(true);
            }
        });

        menu.addEventListener('click', function (ev) {
            if (ev && typeof ev.stopPropagation === 'function') {
                ev.stopPropagation();
            }
        });

        function onKeydown(ev) {
            if (!activeMenuState) return;
            var key = ev && ev.key;
            if (key === 'Escape' || key === 'Esc') {
                if (ev.preventDefault) ev.preventDefault();
                closeActionMenu(true);
                return;
            }
            if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
                var enabled = getEnabledMenuButtons(menu);
                if (enabled.length === 0) return;
                if (ev.preventDefault) ev.preventDefault();
                var idx = enabled.indexOf(doc.activeElement);
                var nextIdx = 0;
                if (key === 'ArrowDown') nextIdx = idx < 0 ? 0 : (idx + 1) % enabled.length;
                else if (key === 'ArrowUp') nextIdx = idx < 0 ? enabled.length - 1 : (idx - 1 + enabled.length) % enabled.length;
                else if (key === 'Home') nextIdx = 0;
                else if (key === 'End') nextIdx = enabled.length - 1;
                if (typeof enabled[nextIdx].focus === 'function') {
                    enabled[nextIdx].focus();
                }
            }
        }

        backdrop.appendChild(menu);
        doc.body.appendChild(backdrop);

        if (typeof doc.addEventListener === 'function') {
            doc.addEventListener('keydown', onKeydown);
        }
        if (anchorEl && typeof anchorEl.setAttribute === 'function') {
            anchorEl.setAttribute('aria-expanded', 'true');
        }

        activeMenuState = {
            backdrop: backdrop,
            menu: menu,
            anchorEl: anchorEl || null,
            onKeydown: onKeydown
        };

        var initialButtons = getEnabledMenuButtons(menu);
        if (initialButtons.length > 0 && typeof initialButtons[0].focus === 'function') {
            initialButtons[0].focus();
        }

        return {
            backdrop: backdrop,
            menu: menu
        };
    }

    return {
        PAGE_SIZE: PAGE_SIZE,
        MAX_HASH_BYTES: MAX_HASH_BYTES,
        sanitizeName: sanitizeName,
        sortEntries: sortEntries,
        computeRangeSelection: computeRangeSelection,
        paginateEntries: paginateEntries,
        computeSha256Hex: computeSha256Hex,
        formatExactSize: formatExactSize,
        setPreviewableSiblings: setPreviewableSiblings,
        getPreviewableSiblings: getPreviewableSiblings,
        showActionMenu: showActionMenu,
        closeActionMenu: closeActionMenu
    };
});
