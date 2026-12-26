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
        getPreviewableSiblings: getPreviewableSiblings
    };
});
