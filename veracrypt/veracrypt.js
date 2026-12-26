/* =====================================================
   ZEVSAFE — VERACRYPT (.hc) PAGE CONTROLLER
   Zero-build Vanilla JS, strict CSP, zero inline styles,
   zero inline event handlers, XSS-safe DOM APIs only.
   ===================================================== */

(function () {
    'use strict';

    const MAX_PASSWORD_BYTES = 128;
    const KEYFILE_MAX_READ = 1048576; // 1 MiB per VeraCrypt spec
    const HEADER_OVERHEAD_BYTES = 262144; // 128 KB front + 128 KB backup
    const MIN_CONTAINER_BYTES = 524288; // 512 KB minimum
    const BYTES_PER_MB = 1048576;
    const DEFAULT_PBKDF2_ROUNDS = 500000;
    const MAX_PIM = 100000;
    const MAX_CREATE_MB = 512;
    const WARN_SIZE_MB = 128;
    const HIGH_WARN_SIZE_MB = 512;
    const THUMB_MAX_FILE_BYTES = 3 * 1024 * 1024; // 3 MB per thumbnail
    const THUMB_MAX_PER_FOLDER = 24;
    const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
    const BIDI_CHARS_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

    const encoder = new TextEncoder();

    const state = {
        mode: 'open', // 'open' | 'create'
        busy: false,
        openFile: null,
        keyfiles: [], // [{ id, name, size, truncated, bytes: Uint8Array }]
        nextKeyfileId: 1,
        session: null,
        containerFilename: 'vault.hc',
        currentDir: '/',
        currentEntries: [],
        orderedVisiblePaths: [],
        selectedPaths: new Set(),
        selectionAnchorPath: null,
        sortMode: 'name-asc',
        pageLimit: 200,
        infoItem: null,
        infoHashBusy: false,
        filtersOpen: false,
        viewMode: 'list', // 'list' | 'grid'
        activeFilter: 'all',
        searchQuery: '',
        pendingDelete: null, // { path, name, isDir } | { paths: string[], label: string }
        lastExportedUrls: [],
        thumbUrls: new Set(),
        thumbObserver: null,
        thumbLoadedCount: 0,
        swWaitingWorker: null,
        swReloading: false
    };

    // ── Bridge & Core References ────────────────────────
    function getBridge() {
        return window.ZevVeraCryptExplorer || null;
    }

    function getCore() {
        return window.ZevExplorerCore || null;
    }

    // ── DOM References ──────────────────────────────────
    const el = {};

    function cacheElements() {
        const ids = [
            'a11y-polite-region', 'a11y-alert-region',
            'vc-error', 'vc-error-title', 'vc-error-text', 'btn-dismiss-error',
            'vc-notice', 'vc-notice-text', 'btn-dismiss-notice',
            'vc-workspace', 'tab-open', 'tab-create', 'panel-open', 'panel-create', 'vc-form',
            'open-dropzone', 'open-file-input', 'btn-browse-hc', 'open-selected-file',
            'open-file-name', 'open-file-size', 'btn-clear-hc', 'open-ram-warning', 'open-ram-warning-text',
            'create-filename', 'create-label', 'create-size-mb', 'create-size-summary',
            'create-fs-type', 'create-fs-hint',
            'vc-password', 'password-byte-count', 'btn-toggle-password', 'password-toggle-icon', 'password-error-hint',
            'vc-pim', 'pim-rounds-preview',
            'btn-add-keyfiles', 'keyfile-input', 'keyfile-empty', 'keyfile-list',
            'vc-progress', 'vc-progress-label', 'vc-progress-pct', 'vc-progress-bar',
            'btn-vc-submit', 'btn-vc-submit-label',
            'vc-session', 'session-filename', 'meta-size', 'meta-fs', 'meta-readonly', 'meta-backup', 'meta-dirty',
            'btn-session-export-img', 'btn-save-hc', 'btn-lock-hc',
            'session-progress', 'session-progress-label', 'session-progress-pct', 'session-progress-bar',
            'vc-browser', 'readonly-notice', 'readonly-notice-text', 'vc-breadcrumbs',
            'vc-dirty-banner', 'vc-dirty-text', 'btn-vc-dirty-save',
            'btn-dir-up', 'btn-vc-new-note', 'btn-new-folder', 'btn-add-files', 'browser-upload-input',
            'vc-search-input', 'btn-vc-search-clear', 'vc-sort-select', 'vc-filters-toggle',
            'btn-vc-view-list', 'btn-vc-view-grid', 'vc-filter-tabs',
            'vc-count-all', 'vc-count-video', 'vc-count-audio', 'vc-count-photo', 'vc-count-doc', 'vc-count-code', 'vc-count-other',
            'vc-batch-bar', 'vc-batch-count', 'btn-vc-batch-download', 'btn-vc-batch-delete', 'btn-vc-batch-clear',
            'vc-dir-summary', 'vc-select-all',
            'new-folder-bar', 'new-folder-name', 'btn-confirm-new-folder', 'btn-cancel-new-folder',
            'delete-confirm-bar', 'delete-confirm-text', 'btn-confirm-delete', 'btn-cancel-delete',
            'vc-table-wrap', 'vc-file-table', 'vc-file-list', 'vc-file-grid', 'vc-empty-dir',
            'vc-load-more-wrap', 'btn-vc-load-more',
            'vc-info-drawer', 'btn-vc-info-close', 'vc-info-name', 'vc-info-path', 'vc-info-type',
            'vc-info-size', 'vc-info-status', 'vc-info-hash', 'btn-vc-compute-hash', 'btn-vc-copy-path',
            'vc-fallback', 'fallback-desc', 'fallback-mount-error', 'btn-export-img',
            'vc-update-banner', 'btn-vc-update-now', 'btn-vc-update-dismiss'
        ];
        for (let i = 0; i < ids.length; i++) {
            el[ids[i]] = document.getElementById(ids[i]);
        }
    }

    // ── Utilities ───────────────────────────────────────
    function formatBytes(bytes) {
        const n = Number(bytes) || 0;
        if (n < 1024) return n + ' B';
        if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
        if (n < 1073741824) return (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + ' MB';
        return (n / 1073741824).toFixed(2) + ' GB';
    }

    function setHidden(node, hidden) {
        if (!node) return;
        node.classList.toggle('is-hidden', !!hidden);
    }

    function announce(message, assertive) {
        const region = assertive ? el['a11y-alert-region'] : el['a11y-polite-region'];
        if (!region) return;
        region.textContent = '';
        window.setTimeout(function () {
            region.textContent = message;
        }, 20);
    }

    function scrollElementIntoView(node) {
        if (!node || typeof node.scrollIntoView !== 'function') return;
        try {
            node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch (_) {
            try { node.scrollIntoView(false); } catch (__) {}
        }
    }

    function showError(title, message) {
        if (el['vc-error-title']) el['vc-error-title'].textContent = title || 'Operation Failed';
        if (el['vc-error-text']) el['vc-error-text'].textContent = message || 'An unexpected error occurred.';
        setHidden(el['vc-error'], false);
        setHidden(el['vc-notice'], true);
        scrollElementIntoView(el['vc-error']);
        announce((title || 'Error') + ': ' + (message || ''), true);
    }

    function clearError() {
        setHidden(el['vc-error'], true);
    }

    function showNotice(message) {
        if (el['vc-notice-text']) el['vc-notice-text'].textContent = message || '';
        setHidden(el['vc-notice'], false);
        announce(message || '', false);
    }

    function clearNotice() {
        setHidden(el['vc-notice'], true);
    }

    function formatActionableError(err, context) {
        const raw = (err && err.message) ? String(err.message) : String(err || 'Unknown error');
        const lower = raw.toLowerCase();

        if (
            lower.includes('out of memory') ||
            lower.includes('allocation failed') ||
            lower.includes('array buffer allocation') ||
            lower.includes('cannot allocate') ||
            lower.includes('unable to allocate')
        ) {
            return 'Not enough browser RAM to process this container. Try a smaller container size (e.g. 16–128 MB) or close other browser tabs.';
        }
        if (context === 'open' && (lower.includes('invalid') || lower.includes('header') || lower.includes('crc') || lower.includes('decrypt') || lower.includes('password'))) {
            if (!lower.includes('argon2') && !lower.includes('whirlpool')) {
                return raw + ' Double-check your password, PIM, and selected keyfiles. Also verify the container does not use out-of-scope modes (Argon2id, SHA-256, Whirlpool, Streebog, BLAKE2s, Serpent, Twofish, cascades, hidden volumes, or system/boot partitions).';
            }
        }
        return raw;
    }

    function sanitizeDownloadFilename(name, forceHc) {
        let clean = String(name || 'vault.hc')
            .replace(BIDI_CHARS_RE, '')
            .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')
            .trim();
        if (!clean || clean === '.' || clean === '..') clean = 'vault.hc';
        if (WINDOWS_RESERVED_NAME_RE.test(clean)) {
            clean = '_' + clean;
        }
        if (forceHc && !/\.(hc|tc)$/i.test(clean)) {
            clean += '.hc';
        }
        return clean;
    }

    function normalizeDir(dir) {
        let p = String(dir || '/').replace(/\\/g, '/').trim();
        if (!p.startsWith('/')) p = '/' + p;
        p = p.replace(/\/+/g, '/');
        if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
        return p;
    }

    function joinPath(dir, name) {
        const base = normalizeDir(dir);
        return base === '/' ? '/' + name : base + '/' + name;
    }

    function parentDir(dir) {
        const norm = normalizeDir(dir);
        if (norm === '/') return '/';
        const idx = norm.lastIndexOf('/');
        return idx <= 0 ? '/' : norm.slice(0, idx);
    }

    function triggerDownload(data, filename, mimeType) {
        const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType || 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        state.lastExportedUrls.push(url);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.setTimeout(function () {
            try { URL.revokeObjectURL(url); } catch (_) {}
            const idx = state.lastExportedUrls.indexOf(url);
            if (idx !== -1) state.lastExportedUrls.splice(idx, 1);
        }, 15000);
    }

    function nextTick() {
        return new Promise(function (resolve) {
            window.setTimeout(resolve, 25);
        });
    }

    function closeInlineBars() {
        state.pendingDelete = null;
        if (el['new-folder-name']) el['new-folder-name'].value = '';
        setHidden(el['new-folder-bar'], true);
        setHidden(el['delete-confirm-bar'], true);
    }

    // ── Thumbnail Lifecycle (bounded & cleaned on change) ─
    function revokeAllThumbnails() {
        if (state.thumbObserver) {
            try { state.thumbObserver.disconnect(); } catch (_) {}
            state.thumbObserver = null;
        }
        state.thumbUrls.forEach(function (url) {
            try { URL.revokeObjectURL(url); } catch (_) {}
        });
        state.thumbUrls.clear();
        state.thumbLoadedCount = 0;
    }

    function getCategoryMeta(name, isDir) {
        if (isDir) {
            return { key: 'folder', filterKey: 'folder', icon: '📁', label: 'Folder', action: 'Open', previewable: false };
        }
        const bridge = getBridge();
        const cat = bridge ? bridge.getFileCategory(name) : 'other';
        if (cat === 'video') return { key: 'video', filterKey: 'video', icon: '🎬', label: 'Video', action: 'Play', previewable: true };
        if (cat === 'audio') return { key: 'audio', filterKey: 'audio', icon: '🎵', label: 'Audio', action: 'Play', previewable: true };
        if (cat === 'photo') return { key: 'photo', filterKey: 'photo', icon: '🖼️', label: 'Photo', action: 'View', previewable: true };
        if (bridge && bridge.isPdfFile(name)) return { key: 'doc', filterKey: 'doc', icon: '📕', label: 'PDF', action: 'Read', previewable: true };
        if (cat === 'code') {
            return { key: 'code', filterKey: 'code', icon: '💻', label: 'Code', action: bridge && bridge.isTextOrCodeFile(name) ? 'Read' : 'Download', previewable: !!(bridge && bridge.isTextOrCodeFile(name)) };
        }
        if (cat === 'doc') {
            const isText = !!(bridge && bridge.isTextOrCodeFile(name));
            return { key: 'doc', filterKey: 'doc', icon: '📄', label: 'Doc', action: isText ? 'Read' : 'Download', previewable: isText };
        }
        if (cat === 'archive') {
            return { key: 'archive', filterKey: 'other', icon: '🗜️', label: 'Archive', action: 'Download', previewable: false };
        }
        return { key: 'other', filterKey: 'other', icon: '📦', label: 'File', action: 'Download', previewable: false };
    }

    // ── Progress Helpers ────────────────────────────────
    function updateProgress(target, pct, label) {
        const prefix = target === 'session' ? 'session-progress' : 'vc-progress';
        const wrap = el[prefix];
        const bar = el[prefix + '-bar'];
        const pctEl = el[prefix + '-pct'];
        const labelEl = el[prefix + '-label'];

        const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
        setHidden(wrap, false);
        if (bar) {
            bar.value = clamped;
            bar.textContent = clamped + '%';
        }
        if (pctEl) pctEl.textContent = clamped + '%';
        if (labelEl && label) labelEl.textContent = label;
    }

    function hideProgress(target) {
        const prefix = target === 'session' ? 'session-progress' : 'vc-progress';
        setHidden(el[prefix], true);
    }

    function makeProgressAdapter(target, defaultLabel) {
        return function (arg1, arg2, arg3) {
            let pct = 0;
            let label = defaultLabel;

            if (arg1 && typeof arg1 === 'object') {
                if (typeof arg1.percent === 'number') pct = arg1.percent;
                else if (typeof arg1.progress === 'number') pct = arg1.progress <= 1 ? arg1.progress * 100 : arg1.progress;
                else if (typeof arg1.fraction === 'number') pct = arg1.fraction * 100;
                label = arg1.message || arg1.label || arg1.phase || defaultLabel;
            } else if (typeof arg1 === 'string') {
                label = arg1;
                if (typeof arg2 === 'number') {
                    pct = arg2 <= 1 ? arg2 * 100 : arg2;
                }
            } else if (typeof arg1 === 'number') {
                pct = arg1 <= 1 ? arg1 * 100 : arg1;
                if (typeof arg2 === 'string') label = arg2;
                else if (typeof arg3 === 'string') label = arg3;
            }

            updateProgress(target, pct, label);
        };
    }

    function setBusy(busy, label) {
        state.busy = !!busy;
        const idsToDisable = [
            'btn-vc-submit', 'tab-open', 'tab-create',
            'btn-browse-hc', 'btn-clear-hc', 'btn-add-keyfiles',
            'btn-save-hc', 'btn-vc-dirty-save', 'btn-lock-hc', 'btn-export-img', 'btn-session-export-img',
            'btn-add-files', 'btn-new-folder', 'btn-vc-new-note',
            'btn-confirm-new-folder', 'btn-confirm-delete',
            'btn-vc-batch-download', 'btn-vc-batch-delete', 'btn-vc-compute-hash',
            'btn-vc-view-list', 'btn-vc-view-grid', 'vc-sort-select', 'btn-vc-load-more'
        ];
        for (let i = 0; i < idsToDisable.length; i++) {
            const node = el[idsToDisable[i]];
            if (node) node.disabled = !!busy;
        }
        if (el['btn-dir-up']) el['btn-dir-up'].disabled = !!busy || normalizeDir(state.currentDir) === '/';
        if (el['vc-filter-tabs']) {
            const filterBtns = el['vc-filter-tabs'].querySelectorAll('.vc-filter-tab');
            for (let i = 0; i < filterBtns.length; i++) {
                filterBtns[i].disabled = !!busy;
            }
        }
        if (el['btn-vc-submit-label'] && label) {
            el['btn-vc-submit-label'].textContent = label;
        } else if (!busy) {
            syncSubmitLabel();
        }
    }

    // ── Tabs & Mode ─────────────────────────────────────
    function syncSubmitLabel() {
        if (!el['btn-vc-submit-label']) return;
        el['btn-vc-submit-label'].textContent = state.mode === 'open' ? 'Unlock Container' : 'Create & Format Container';
    }

    function setMode(mode) {
        if (state.busy) return;
        state.mode = mode === 'create' ? 'create' : 'open';
        const isOpen = state.mode === 'open';

        if (el['tab-open']) {
            el['tab-open'].classList.toggle('is-active', isOpen);
            el['tab-open'].setAttribute('aria-selected', isOpen ? 'true' : 'false');
        }
        if (el['tab-create']) {
            el['tab-create'].classList.toggle('is-active', !isOpen);
            el['tab-create'].setAttribute('aria-selected', !isOpen ? 'true' : 'false');
        }
        setHidden(el['panel-open'], !isOpen);
        setHidden(el['panel-create'], isOpen);
        clearError();
        syncSubmitLabel();
    }

    // ── Open File Selection ─────────────────────────────
    function setOpenFile(file) {
        if (state.busy) return;
        state.openFile = file || null;
        if (!file) {
            setHidden(el['open-selected-file'], true);
            setHidden(el['open-ram-warning'], true);
            if (el['open-file-input']) el['open-file-input'].value = '';
            return;
        }
        el['open-file-name'].textContent = file.name;
        el['open-file-size'].textContent = formatBytes(file.size) + ' (' + file.size.toLocaleString() + ' bytes)';
        setHidden(el['open-selected-file'], false);

        const sizeMB = file.size / BYTES_PER_MB;
        if (sizeMB >= HIGH_WARN_SIZE_MB) {
            el['open-ram-warning-text'].textContent = 'This container is ' + formatBytes(file.size) + '. Opening holds both the encrypted file and decrypted working copy in RAM, which may exceed browser memory limits on some devices.';
            setHidden(el['open-ram-warning'], false);
        } else if (sizeMB >= WARN_SIZE_MB) {
            el['open-ram-warning-text'].textContent = 'This container is ' + formatBytes(file.size) + '. Unlocking temporarily uses roughly 2× its size in browser RAM.';
            setHidden(el['open-ram-warning'], false);
        } else {
            setHidden(el['open-ram-warning'], true);
        }
        clearError();
    }

    // ── Create Size & FS Controls ───────────────────────
    function syncCreateSizeUI() {
        const mb = Math.floor(Number(el['create-size-mb'].value) || 0);
        const presets = document.querySelectorAll('.vc-preset');
        for (let i = 0; i < presets.length; i++) {
            const p = Number(presets[i].getAttribute('data-size-mb'));
            presets[i].classList.toggle('is-active', p === mb);
        }
        if (mb >= 1) {
            const total = mb * BYTES_PER_MB;
            const usable = Math.max(0, total - HEADER_OVERHEAD_BYTES);
            el['create-size-summary'].textContent = 'Total: ' + mb + ' MB · Usable data area: ' + formatBytes(usable) + ' (256 KB reserved for primary & backup headers)';
        } else {
            el['create-size-summary'].textContent = 'Enter a whole number of MB (at least 1 MB).';
        }
        syncFsHint();
    }

    function syncFsHint() {
        const fsType = el['create-fs-type'].value;
        const mb = Math.floor(Number(el['create-size-mb'].value) || 0);
        if (fsType === 'fat32' && mb > 0 && mb < 34) {
            el['create-fs-hint'].textContent = 'Heads up: standard FAT32 typically requires ~34 MB or larger. Choose "Auto" for smaller containers so FAT16 is selected automatically.';
        } else if (fsType === 'exfat') {
            el['create-fs-hint'].textContent = 'exFAT supports larger files and up to 15-character labels. Requires a volume large enough for exFAT structures.';
        } else {
            el['create-fs-hint'].textContent = 'FAT16/FAT32 and exFAT volumes can be browsed directly in ZevSafe and mounted in VeraCrypt desktop.';
        }
    }

    // ── Security Controls (Password / PIM / Keyfiles) ───
    function updatePasswordCounter() {
        const pw = el['vc-password'].value;
        const byteLen = encoder.encode(pw).length;
        const isOver = byteLen > MAX_PASSWORD_BYTES;
        el['password-byte-count'].textContent = byteLen + ' / ' + MAX_PASSWORD_BYTES + ' UTF-8 bytes';
        el['password-byte-count'].classList.toggle('is-over', isOver);
        el['vc-password'].classList.toggle('is-invalid', isOver);
        setHidden(el['password-error-hint'], !isOver);
    }

    function resetPasswordVisibility() {
        if (!el['vc-password']) return;
        el['vc-password'].type = 'password';
        if (el['btn-toggle-password']) {
            el['btn-toggle-password'].setAttribute('aria-pressed', 'false');
            el['btn-toggle-password'].setAttribute('aria-label', 'Show password');
        }
        if (el['password-toggle-icon']) {
            el['password-toggle-icon'].textContent = '👁️';
        }
    }

    function togglePasswordVisibility() {
        const input = el['vc-password'];
        const btn = el['btn-toggle-password'];
        const icon = el['password-toggle-icon'];
        const reveal = input.type === 'password';
        input.type = reveal ? 'text' : 'password';
        btn.setAttribute('aria-pressed', reveal ? 'true' : 'false');
        btn.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
        icon.textContent = reveal ? '🙈' : '👁️';
    }

    function parsePimInput() {
        const raw = (el['vc-pim'].value || '').trim();
        if (!raw) return { valid: true, pim: null, rounds: DEFAULT_PBKDF2_ROUNDS };
        if (!/^\d+$/.test(raw)) return { valid: false, error: 'PIM must be a whole number between 0 and ' + MAX_PIM.toLocaleString() + ' (or left blank).' };
        const val = Number(raw);
        if (!Number.isSafeInteger(val) || val < 0) return { valid: false, error: 'PIM must be a non-negative integer.' };
        if (val === 0) return { valid: true, pim: null, rounds: DEFAULT_PBKDF2_ROUNDS };
        if (val > MAX_PIM) return { valid: false, error: 'PIM cannot exceed ' + MAX_PIM.toLocaleString() + '.' };
        const rounds = (window.ZevVeraCryptPBKDF2 && typeof window.ZevVeraCryptPBKDF2.getIterations === 'function')
            ? window.ZevVeraCryptPBKDF2.getIterations(val)
            : (15000 + val * 1000);
        return { valid: true, pim: val, rounds: rounds };
    }

    function updatePimPreview() {
        const parsed = parsePimInput();
        if (!parsed.valid) {
            el['pim-rounds-preview'].textContent = 'Invalid PIM';
            el['vc-pim'].classList.add('is-invalid');
        } else if (parsed.pim !== null && parsed.pim >= 1 && parsed.pim <= 484) {
            el['pim-rounds-preview'].textContent = parsed.rounds.toLocaleString() + ' PBKDF2 rounds (below 500k default)';
            el['vc-pim'].classList.remove('is-invalid');
        } else {
            el['pim-rounds-preview'].textContent = parsed.rounds.toLocaleString() + ' PBKDF2 rounds';
            el['vc-pim'].classList.remove('is-invalid');
        }
    }

    function wipeKeyfileEntry(entry) {
        if (entry && entry.bytes && typeof entry.bytes.fill === 'function') {
            entry.bytes.fill(0);
        }
        if (entry) entry.bytes = null;
    }

    function wipeAllKeyfiles() {
        for (let i = 0; i < state.keyfiles.length; i++) {
            wipeKeyfileEntry(state.keyfiles[i]);
        }
        state.keyfiles = [];
        renderKeyfileList();
    }

    // [VC-C2] Atomic keyfile loading: always clear input & refresh list
    async function addKeyfilesFromList(fileList) {
        if (state.busy || !fileList || !fileList.length) return;
        const files = Array.prototype.slice.call(fileList);
        const staged = [];
        try {
            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                const truncated = file.size > KEYFILE_MAX_READ;
                const slice = truncated ? file.slice(0, KEYFILE_MAX_READ) : file;
                const ab = await slice.arrayBuffer();
                staged.push({
                    id: state.nextKeyfileId++,
                    name: file.name,
                    size: file.size,
                    truncated: truncated,
                    bytes: new Uint8Array(ab)
                });
            }
            for (let i = 0; i < staged.length; i++) {
                state.keyfiles.push(staged[i]);
            }
            staged.length = 0;
        } finally {
            for (let i = 0; i < staged.length; i++) {
                wipeKeyfileEntry(staged[i]);
            }
            if (el['keyfile-input']) el['keyfile-input'].value = '';
            renderKeyfileList();
        }
    }

    function removeKeyfile(index) {
        if (state.busy || index < 0 || index >= state.keyfiles.length) return;
        wipeKeyfileEntry(state.keyfiles[index]);
        state.keyfiles.splice(index, 1);
        renderKeyfileList();
    }

    function renderKeyfileList() {
        const list = el['keyfile-list'];
        const empty = el['keyfile-empty'];
        while (list.firstChild) list.removeChild(list.firstChild);

        if (state.keyfiles.length === 0) {
            setHidden(empty, false);
            setHidden(list, true);
            return;
        }
        setHidden(empty, true);
        setHidden(list, false);

        for (let i = 0; i < state.keyfiles.length; i++) {
            const kf = state.keyfiles[i];
            const li = document.createElement('li');
            li.className = 'vc-keyfile-item';

            const idxSpan = document.createElement('span');
            idxSpan.className = 'vc-kf-index';
            idxSpan.textContent = '#' + (i + 1);

            const infoDiv = document.createElement('div');
            infoDiv.className = 'vc-kf-info';

            const nameSpan = document.createElement('span');
            nameSpan.className = 'vc-kf-name';
            nameSpan.textContent = kf.name;

            const sizeSpan = document.createElement('span');
            sizeSpan.className = 'vc-kf-size';
            sizeSpan.textContent = formatBytes(kf.size) + (kf.truncated ? ' (first 1 MiB used)' : '');

            infoDiv.appendChild(nameSpan);
            infoDiv.appendChild(sizeSpan);

            const controls = document.createElement('div');
            controls.className = 'vc-kf-controls';

            const rmBtn = document.createElement('button');
            rmBtn.type = 'button';
            rmBtn.className = 'vc-btn vc-btn--danger-ghost vc-btn--xs';
            rmBtn.textContent = 'Remove';
            rmBtn.setAttribute('aria-label', 'Remove ' + kf.name);
            rmBtn.addEventListener('click', (function (idx) {
                return function () { removeKeyfile(idx); };
            })(i));

            controls.appendChild(rmBtn);

            li.appendChild(idxSpan);
            li.appendChild(infoDiv);
            li.appendChild(controls);
            list.appendChild(li);
        }
    }

    // ── Form Submit: Open or Create ─────────────────────
    async function handleFormSubmit(e) {
        e.preventDefault();
        if (state.busy) return;
        clearError();
        clearNotice();

        if (!window.ZevVeraCryptVolume) {
            showError('Module Unavailable', 'VeraCrypt engine scripts did not load properly. Please reload the page.');
            return;
        }

        const password = el['vc-password'].value || '';
        const pwByteLen = encoder.encode(password).length;
        if (pwByteLen > MAX_PASSWORD_BYTES) {
            showError('Password Too Long', 'VeraCrypt passwords are limited to ' + MAX_PASSWORD_BYTES + ' UTF-8 bytes (currently ' + pwByteLen + ' bytes).');
            return;
        }

        const pimParsed = parsePimInput();
        if (!pimParsed.valid) {
            showError('Invalid PIM', pimParsed.error);
            return;
        }

        const keyfileBuffers = state.keyfiles.map(function (kf) { return kf.bytes; });

        if (state.mode === 'open') {
            await handleOpenContainer(password, keyfileBuffers, pimParsed.pim);
        } else {
            await handleCreateContainer(password, keyfileBuffers, pimParsed.pim);
        }
    }

    async function handleOpenContainer(password, keyfileBuffers, pim) {
        if (!state.openFile) {
            showError('No Container Selected', 'Select or drop a VeraCrypt (.hc) container file first.');
            return;
        }
        if (state.openFile.size < MIN_CONTAINER_BYTES) {
            showError('File Too Small', 'Selected file is ' + formatBytes(state.openFile.size) + '. Standard VeraCrypt containers are at least 512 KB.');
            return;
        }

        let fileBytes = null;
        setBusy(true, 'Unlocking…');
        updateProgress('form', 5, 'Reading container into RAM…');
        await nextTick();

        try {
            const buffer = await state.openFile.arrayBuffer();
            fileBytes = new Uint8Array(buffer);
            updateProgress('form', 12, 'Deriving header keys with PBKDF2-SHA-512…');
            await nextTick();

            const session = await window.ZevVeraCryptVolume.openVolume({
                fileBytes: fileBytes,
                password: password,
                keyfileBuffers: keyfileBuffers,
                pim: pim,
                onProgress: makeProgressAdapter('form', 'Decrypting container…')
            });

            state.containerFilename = sanitizeDownloadFilename(state.openFile.name, false);
            el['vc-password'].value = '';
            resetPasswordVisibility();
            updatePasswordCounter();
            enterSession(session);
        } catch (err) {
            showError('Unable to Unlock Container', formatActionableError(err, 'open'));
        } finally {
            if (fileBytes) fileBytes.fill(0);
            fileBytes = null;
            hideProgress('form');
            setBusy(false);
        }
    }

    async function handleCreateContainer(password, keyfileBuffers, pim) {
        if (!password && (!keyfileBuffers || keyfileBuffers.length === 0)) {
            showError('Credentials Required', 'Enter a password or add at least one keyfile to create an encrypted container.');
            return;
        }
        const mb = Math.floor(Number(el['create-size-mb'].value) || 0);
        if (!Number.isSafeInteger(mb) || mb < 1) {
            showError('Invalid Size', 'Enter a whole container size in MB (minimum 1 MB).');
            return;
        }
        if (mb > MAX_CREATE_MB) {
            showError('Size Too Large for Browser RAM', 'Maximum creation size is ' + MAX_CREATE_MB + ' MB because containers are allocated and encrypted entirely in browser RAM.');
            return;
        }

        const sizeBytes = mb * BYTES_PER_MB;
        const filename = sanitizeDownloadFilename(el['create-filename'].value, true);
        const fsType = el['create-fs-type'].value || 'auto';
        const label = (el['create-label'].value || '').trim();

        setBusy(true, 'Creating…');
        updateProgress('form', 5, 'Allocating ' + mb + ' MB container in RAM…');
        await nextTick();

        try {
            const session = await window.ZevVeraCryptVolume.createVolume({
                sizeBytes: sizeBytes,
                password: password,
                keyfileBuffers: keyfileBuffers,
                pim: pim,
                fsType: fsType,
                label: label,
                onProgress: makeProgressAdapter('form', 'Creating & encrypting container…')
            });

            state.containerFilename = filename;
            el['vc-password'].value = '';
            resetPasswordVisibility();
            updatePasswordCounter();
            enterSession(session);
            if (pim !== null && pim >= 1 && pim <= 484) {
                const rounds = 15000 + pim * 1000;
                showNotice('Container created in RAM with custom PIM ' + pim + ' (' + rounds.toLocaleString() + ' PBKDF2 rounds, below the 500,000 default). Add files or click "Save & Download .hc" to store it on disk.');
            } else {
                showNotice('Container created in RAM. Add files or click "Save & Download .hc" to store it on disk.');
            }
        } catch (err) {
            showError('Unable to Create Container', formatActionableError(err, 'create'));
        } finally {
            hideProgress('form');
            setBusy(false);
        }
    }

    // ── Session View & Virtual Explorer ─────────────────
    function enterSession(session) {
        state.session = session;
        state.currentDir = '/';
        state.currentEntries = [];
        state.orderedVisiblePaths = [];
        state.selectedPaths.clear();
        state.selectionAnchorPath = null;
        state.sortMode = 'name-asc';
        if (el['vc-sort-select']) el['vc-sort-select'].value = 'name-asc';
        state.pageLimit = getCore() ? getCore().PAGE_SIZE : 200;
        state.activeFilter = 'all';
        state.searchQuery = '';
        state.filtersOpen = false;
        if (el['vc-search-input']) el['vc-search-input'].value = '';
        setHidden(el['btn-vc-search-clear'], true);
        if (el['vc-filter-tabs']) el['vc-filter-tabs'].classList.remove('is-open');
        if (el['vc-filters-toggle']) el['vc-filters-toggle'].setAttribute('aria-expanded', 'false');
        closeInfoDrawer();
        syncBatchBarUI();
        syncFilterTabUI();
        syncViewModeUI();
        closeInlineBars();

        const bridge = getBridge();
        if (bridge && typeof bridge.setCallbacks === 'function') {
            bridge.setCallbacks({
                onSessionMutated: function (_path, action) {
                    syncSessionMeta();
                    renderDirectory(state.currentDir, true);
                    const msg = action === 'create'
                        ? 'Note created in container. Click "Save & Download .hc" to persist changes.'
                        : 'File saved in container. Click "Save & Download .hc" to persist changes.';
                    showNotice(msg);
                },
                onDownloadFallback: function (fullPath, name) {
                    handleDownloadFile(fullPath, name);
                }
            });
        }

        setHidden(el['vc-workspace'], true);
        setHidden(el['vc-session'], false);
        hideProgress('session');

        el['session-filename'].textContent = state.containerFilename;
        const readOnly = !!session.isReadOnly;
        syncSessionMeta();

        if (session.isBrowsable) {
            setHidden(el['vc-browser'], false);
            setHidden(el['vc-fallback'], true);
            setHidden(el['fallback-mount-error'], true);

            setHidden(el['btn-save-hc'], readOnly);
            setHidden(el['btn-new-folder'], readOnly);
            setHidden(el['btn-vc-new-note'], readOnly);
            setHidden(el['btn-add-files'], readOnly);
            setHidden(el['btn-session-export-img'], !readOnly);
            setHidden(el['readonly-notice'], !readOnly);
            if (readOnly && el['readonly-notice-text']) {
                const fsLabel = String(session.fsType || 'NTFS').toUpperCase();
                el['readonly-notice-text'].textContent = fsLabel + ' · Read-only';
            }
            setHidden(el['btn-vc-batch-delete'], readOnly);

            renderDirectory('/', true);
        } else {
            setHidden(el['vc-browser'], true);
            setHidden(el['vc-fallback'], false);
            setHidden(el['btn-save-hc'], readOnly);
            setHidden(el['btn-vc-new-note'], true);
            setHidden(el['btn-session-export-img'], true);
            setHidden(el['readonly-notice'], true);
            const fsLabel = (session.fsType || 'Unknown').toUpperCase();
            el['fallback-desc'].textContent =
                'In-browser file browsing supports FAT12, FAT16, FAT32, exFAT, and read-only NTFS filesystems. This container (' +
                fsLabel + ') could not be browsed directly, so you can download the decrypted disk image (.img) and mount or inspect it locally.';
            if (session.mountError) {
                el['fallback-mount-error'].textContent = 'Mount detail: ' + String(session.mountError);
                setHidden(el['fallback-mount-error'], false);
            } else {
                el['fallback-mount-error'].textContent = '';
                setHidden(el['fallback-mount-error'], true);
            }
        }
    }

    function syncSessionMeta() {
        const s = state.session;
        if (!s) return;
        const sizeVal = s.volumeSize || (s.header && s.header.volumeSize) || 0;
        const fsUpper = String(s.fsType || 'unknown').toUpperCase();
        el['meta-size'].textContent = formatBytes(sizeVal);
        el['meta-fs'].textContent = fsUpper;
        if (el['meta-readonly']) {
            el['meta-readonly'].textContent = 'Read-only (' + fsUpper + ')';
            setHidden(el['meta-readonly'], !s.isReadOnly);
        }
        setHidden(el['meta-backup'], !s.usedBackupHeader);
        const showDirty = !s.isReadOnly && !!s.isDirty;
        setHidden(el['meta-dirty'], !showDirty);
        setHidden(el['vc-dirty-banner'], !showDirty);
        if (showDirty && el['vc-dirty-text']) {
            el['vc-dirty-text'].textContent = 'Unsaved changes';
        }
        setHidden(el['btn-vc-batch-delete'], !!s.isReadOnly);
    }

    // ── Batch Selection & Info Drawer Helpers ───────────
    function clearSelection() {
        state.selectedPaths.clear();
        state.selectionAnchorPath = null;
        syncBatchBarUI();
    }

    function syncBatchBarUI() {
        const count = state.selectedPaths.size;
        if (el['vc-batch-count']) {
            el['vc-batch-count'].textContent = count + ' selected';
        }
        setHidden(el['vc-batch-bar'], count === 0);
        if (state.session) {
            setHidden(el['btn-vc-batch-delete'], !!state.session.isReadOnly);
        }
        if (el['vc-select-all']) {
            const totalVis = state.orderedVisiblePaths.length;
            let checkedVis = 0;
            for (let i = 0; i < totalVis; i++) {
                if (state.selectedPaths.has(state.orderedVisiblePaths[i])) checkedVis++;
            }
            el['vc-select-all'].checked = totalVis > 0 && checkedVis === totalVis;
            el['vc-select-all'].indeterminate = checkedVis > 0 && checkedVis < totalVis;
        }
    }

    function togglePathSelection(fullPath, checked, shiftKey) {
        const core = getCore();
        if (shiftKey && state.selectionAnchorPath && core && typeof core.computeRangeSelection === 'function') {
            const range = core.computeRangeSelection(state.orderedVisiblePaths, state.selectionAnchorPath, fullPath);
            for (let i = 0; i < range.length; i++) {
                if (checked) state.selectedPaths.add(range[i]);
                else state.selectedPaths.delete(range[i]);
            }
        } else {
            if (checked) state.selectedPaths.add(fullPath);
            else state.selectedPaths.delete(fullPath);
        }
        state.selectionAnchorPath = fullPath;
        syncBatchBarUI();
        syncSelectionCheckboxes();
    }

    function syncSelectionCheckboxes() {
        const boxes = document.querySelectorAll('.vc-row-check');
        for (let i = 0; i < boxes.length; i++) {
            const p = boxes[i].getAttribute('data-vc-path');
            boxes[i].checked = state.selectedPaths.has(p);
        }
    }

    function openInfoDrawer(entry, fullPath, name, isDir, meta) {
        const core = getCore();
        const sizeVal = isDir ? 0 : (Number(entry.size) || 0);
        state.infoItem = { path: fullPath, name: name, isDir: isDir, size: sizeVal, meta: meta };
        if (el['vc-info-name']) el['vc-info-name'].textContent = name;
        if (el['vc-info-path']) el['vc-info-path'].textContent = fullPath;
        if (el['vc-info-type']) el['vc-info-type'].textContent = isDir ? 'Folder' : meta.label;
        if (el['vc-info-size']) {
            el['vc-info-size'].textContent = isDir
                ? '—'
                : (core && typeof core.formatExactSize === 'function' ? core.formatExactSize(sizeVal) : formatBytes(sizeVal));
        }
        if (el['vc-info-status']) {
            el['vc-info-status'].textContent = state.session && state.session.isReadOnly ? 'Read-only' : (state.session && state.session.isDirty ? 'Unsaved' : 'Saved');
        }
        if (el['vc-info-hash']) el['vc-info-hash'].textContent = isDir ? 'N/A' : '—';
        if (el['btn-vc-compute-hash']) {
            el['btn-vc-compute-hash'].disabled = state.busy || isDir;
            setHidden(el['btn-vc-compute-hash'], isDir);
        }
        setHidden(el['vc-info-drawer'], false);
    }

    function closeInfoDrawer() {
        state.infoItem = null;
        state.infoHashBusy = false;
        setHidden(el['vc-info-drawer'], true);
        if (el['vc-info-hash']) el['vc-info-hash'].textContent = '—';
    }

    async function handleComputeInfoHash() {
        const item = state.infoItem;
        const core = getCore();
        if (!item || item.isDir || !state.session || state.infoHashBusy || !core) return;
        if (item.size > core.MAX_HASH_BYTES) {
            if (el['vc-info-hash']) el['vc-info-hash'].textContent = 'Exceeds 100 MB limit';
            return;
        }
        state.infoHashBusy = true;
        if (el['btn-vc-compute-hash']) el['btn-vc-compute-hash'].disabled = true;
        if (el['vc-info-hash']) el['vc-info-hash'].textContent = 'Computing…';
        let bytes = null;
        try {
            bytes = state.session.readFile(item.path);
            const hex = await core.computeSha256Hex(bytes);
            if (state.infoItem && state.infoItem.path === item.path && el['vc-info-hash']) {
                el['vc-info-hash'].textContent = hex;
            }
        } catch (err) {
            if (state.infoItem && state.infoItem.path === item.path && el['vc-info-hash']) {
                el['vc-info-hash'].textContent = err && err.message ? err.message : 'Error';
            }
        } finally {
            if (bytes && typeof bytes.fill === 'function') bytes.fill(0);
            bytes = null;
            state.infoHashBusy = false;
            if (el['btn-vc-compute-hash'] && state.infoItem && !state.infoItem.isDir) {
                el['btn-vc-compute-hash'].disabled = state.busy;
            }
        }
    }

    function handleCopyInfoPath() {
        if (!state.infoItem) return;
        const text = state.infoItem.path;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(text).then(function () {
                showNotice('Path copied.');
            }).catch(function () {
                showError('Copy Failed', 'Clipboard unavailable.');
            });
        } else {
            showError('Copy Failed', 'Clipboard unavailable.');
        }
    }

    function handleBatchDownload() {
        if (state.busy || !state.session || state.selectedPaths.size === 0) return;
        const paths = Array.from(state.selectedPaths);
        let downloaded = 0;
        for (let i = 0; i < paths.length; i++) {
            const p = paths[i];
            const entry = state.currentEntries.find(function (e) {
                const ep = e.path ? normalizeDir(e.path) : joinPath(state.currentDir, String(e.name || ''));
                return ep === p;
            });
            if (!entry || isDirectoryEntry(entry)) continue;
            handleDownloadFile(p, String(entry.name || 'file'));
            downloaded++;
        }
        if (downloaded === 0) {
            showNotice('No files selected.');
        }
    }

    function promptBatchDelete() {
        if (state.busy || !state.session || state.session.isReadOnly || state.selectedPaths.size === 0) return;
        const paths = Array.from(state.selectedPaths);
        state.pendingDelete = { paths: paths, label: paths.length + ' item(s)' };
        el['delete-confirm-text'].textContent = 'Delete ' + paths.length + ' selected item(s)?';
        if (el['new-folder-name']) el['new-folder-name'].value = '';
        setHidden(el['new-folder-bar'], true);
        setHidden(el['delete-confirm-bar'], false);
        scrollElementIntoView(el['delete-confirm-bar']);
        if (el['btn-cancel-delete']) el['btn-cancel-delete'].focus();
    }

    function renderBreadcrumbs(dir) {
        const nav = el['vc-breadcrumbs'];
        while (nav.firstChild) nav.removeChild(nav.firstChild);

        const norm = normalizeDir(dir);
        const parts = norm === '/' ? [] : norm.slice(1).split('/');

        const rootBtn = document.createElement('button');
        rootBtn.type = 'button';
        rootBtn.className = 'vc-crumb' + (parts.length === 0 ? ' is-current' : '');
        rootBtn.textContent = '/';
        if (parts.length > 0) {
            rootBtn.addEventListener('click', function () { renderDirectory('/'); });
        } else {
            rootBtn.disabled = true;
        }
        nav.appendChild(rootBtn);

        let running = '';
        for (let i = 0; i < parts.length; i++) {
            const sep = document.createElement('span');
            sep.className = 'vc-crumb-sep';
            sep.textContent = '/';
            nav.appendChild(sep);

            running += '/' + parts[i];
            const isLast = i === parts.length - 1;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'vc-crumb' + (isLast ? ' is-current' : '');
            btn.textContent = parts[i];
            if (!isLast) {
                btn.addEventListener('click', (function (targetPath) {
                    return function () { renderDirectory(targetPath); };
                })(running));
            } else {
                btn.disabled = true;
            }
            nav.appendChild(btn);
        }

        el['btn-dir-up'].disabled = state.busy || norm === '/';
    }

    function isDirectoryEntry(entry) {
        if (!entry) return false;
        if (typeof entry.isDir === 'boolean') return entry.isDir;
        if (typeof entry.isDirectory === 'boolean') return entry.isDirectory;
        if (entry.type === 'dir' || entry.type === 'directory') return true;
        return false;
    }

    function syncFilterTabUI() {
        if (!el['vc-filter-tabs']) return;
        const tabs = el['vc-filter-tabs'].querySelectorAll('.vc-filter-tab');
        for (let i = 0; i < tabs.length; i++) {
            const key = tabs[i].getAttribute('data-filter');
            const active = key === state.activeFilter;
            tabs[i].classList.toggle('is-active', active);
            tabs[i].setAttribute('aria-selected', active ? 'true' : 'false');
        }
    }

    function syncViewModeUI() {
        const isGrid = state.viewMode === 'grid';
        if (el['btn-vc-view-list']) {
            el['btn-vc-view-list'].classList.toggle('is-active', !isGrid);
            el['btn-vc-view-list'].setAttribute('aria-pressed', !isGrid ? 'true' : 'false');
        }
        if (el['btn-vc-view-grid']) {
            el['btn-vc-view-grid'].classList.toggle('is-active', isGrid);
            el['btn-vc-view-grid'].setAttribute('aria-pressed', isGrid ? 'true' : 'false');
        }
    }

    function updateFilterCounts(entries) {
        const counts = { all: 0, video: 0, audio: 0, photo: 0, doc: 0, code: 0, other: 0 };
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            const isDir = isDirectoryEntry(e);
            counts.all++;
            if (isDir) continue;
            const meta = getCategoryMeta(e.name, false);
            if (counts[meta.filterKey] !== undefined) {
                counts[meta.filterKey]++;
            } else {
                counts.other++;
            }
        }
        const keys = Object.keys(counts);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (el['vc-count-' + k]) el['vc-count-' + k].textContent = String(counts[k]);
        }
    }

    function getFilteredEntries(entries) {
        const q = (state.searchQuery || '').trim().toLowerCase();
        const filter = state.activeFilter;

        return entries.filter(function (entry) {
            const name = String(entry.name || '');
            const isDir = isDirectoryEntry(entry);
            if (q && name.toLowerCase().indexOf(q) === -1) return false;
            if (filter === 'all') return true;
            if (isDir) return false;
            const meta = getCategoryMeta(name, false);
            return meta.filterKey === filter;
        });
    }

    function handlePreviewOrOpen(entry, fullPath, name, isDir) {
        if (state.busy || !state.session) return;
        if (isDir) {
            renderDirectory(fullPath);
            return;
        }
        const bridge = getBridge();
        if (bridge && typeof bridge.openEntry === 'function') {
            bridge.openEntry({
                name: name,
                path: fullPath,
                size: entry.size || 0
            });
            return;
        }
        handleDownloadFile(fullPath, name);
    }

    function loadThumbnailInto(imgEl, fullPath, name, size) {
        if (!state.session || state.thumbLoadedCount >= THUMB_MAX_PER_FOLDER) return;
        if (size <= 0 || size > THUMB_MAX_FILE_BYTES) return;
        if (/\.svg$/i.test(name)) return;

        state.thumbLoadedCount++;
        const bridge = getBridge();
        if (!bridge) return;
        let bytes = null;
        try {
            bytes = state.session.readFile(fullPath);
            const blob = new Blob([bytes], { type: bridge.getMediaMimeType(name) });
            const url = URL.createObjectURL(blob);
            state.thumbUrls.add(url);
            imgEl.onload = function () {
                imgEl.classList.add('is-loaded');
            };
            imgEl.onerror = function () {
                state.thumbUrls.delete(url);
                try { URL.revokeObjectURL(url); } catch (_) {}
                imgEl.classList.add('is-hidden');
            };
            imgEl.src = url;
        } catch (_) {
            // Leave icon placeholder on error
        } finally {
            if (bytes && typeof bytes.fill === 'function') bytes.fill(0);
            bytes = null;
        }
    }

    function renderEntries() {
        const s = state.session;
        if (!s || !s.isBrowsable) return;

        revokeAllThumbnails();
        const tbody = el['vc-file-list'];
        const grid = el['vc-file-grid'];
        while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
        if (grid) {
            while (grid.firstChild) grid.removeChild(grid.firstChild);
        }

        const filtered = getFilteredEntries(state.currentEntries);
        const core = getCore();
        const sorted = (core && typeof core.sortEntries === 'function')
            ? core.sortEntries(filtered, state.sortMode)
            : filtered;
        const paged = (core && typeof core.paginateEntries === 'function')
            ? core.paginateEntries(sorted, state.pageLimit)
            : { visible: sorted, remaining: 0, total: sorted.length };

        // Minimal scannable summary (e.g. "247 items · 43.7 MB")
        let totalBytes = 0;
        for (let i = 0; i < sorted.length; i++) {
            if (!isDirectoryEntry(sorted[i])) totalBytes += Number(sorted[i].size) || 0;
        }
        if (el['vc-dir-summary']) {
            el['vc-dir-summary'].textContent = sorted.length + ' item' + (sorted.length === 1 ? '' : 's') + (totalBytes > 0 ? ' · ' + formatBytes(totalBytes) : '');
        }

        state.orderedVisiblePaths = [];
        for (let i = 0; i < paged.visible.length; i++) {
            const e = paged.visible[i];
            state.orderedVisiblePaths.push(e.path ? normalizeDir(e.path) : joinPath(state.currentDir, String(e.name || '')));
        }

        const isGrid = state.viewMode === 'grid';

        setHidden(el['vc-file-table'], isGrid || paged.visible.length === 0);
        setHidden(grid, !isGrid || paged.visible.length === 0);
        setHidden(el['vc-load-more-wrap'], paged.remaining <= 0);
        if (paged.remaining > 0 && el['btn-vc-load-more']) {
            el['btn-vc-load-more'].textContent = 'Load more (' + paged.remaining + ')';
        }

        if (paged.visible.length === 0) {
            const hasFilter = state.activeFilter !== 'all' || (state.searchQuery || '').trim().length > 0;
            if (el['vc-empty-dir']) {
                if (hasFilter && state.currentEntries.length > 0) {
                    el['vc-empty-dir'].textContent = 'No matching items.';
                } else {
                    el['vc-empty-dir'].textContent = 'This folder is empty.';
                }
            }
            setHidden(el['vc-empty-dir'], false);
            syncBatchBarUI();
            return;
        }

        setHidden(el['vc-empty-dir'], true);

        if (isGrid && grid && typeof IntersectionObserver === 'function') {
            state.thumbObserver = new IntersectionObserver(function (obsEntries) {
                for (let i = 0; i < obsEntries.length; i++) {
                    if (!obsEntries[i].isIntersecting) continue;
                    const img = obsEntries[i].target;
                    state.thumbObserver.unobserve(img);
                    loadThumbnailInto(
                        img,
                        img.getAttribute('data-vc-path'),
                        img.getAttribute('data-vc-name'),
                        Number(img.getAttribute('data-vc-size')) || 0
                    );
                }
            }, { rootMargin: '120px' });
        }

        const frag = document.createDocumentFragment();
        for (let i = 0; i < paged.visible.length; i++) {
            const entry = paged.visible[i];
            const name = String(entry.name || '');
            const isDir = isDirectoryEntry(entry);
            const fullPath = state.orderedVisiblePaths[i];
            const meta = getCategoryMeta(name, isDir);

            if (!isGrid) {
                renderTableRow(frag, entry, name, isDir, fullPath, meta, s.isReadOnly);
            } else if (grid) {
                renderGridCard(frag, entry, name, isDir, fullPath, meta, s.isReadOnly);
            }
        }
        if (!isGrid) {
            tbody.appendChild(frag);
        } else if (grid) {
            grid.appendChild(frag);
        }
        syncBatchBarUI();
    }

    function renderTableRow(parent, entry, name, isDir, fullPath, meta, readOnly) {
        const tr = document.createElement('tr');
        tr.className = 'vc-row vc-row--' + meta.key;

        const tdCheck = document.createElement('td');
        tdCheck.className = 'vc-col-check';
        tdCheck.setAttribute('data-label', 'Select');
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.className = 'vc-checkbox vc-row-check';
        check.checked = state.selectedPaths.has(fullPath);
        check.setAttribute('data-vc-path', fullPath);
        check.setAttribute('aria-label', 'Select ' + name);
        check.addEventListener('click', (function (p) {
            return function (e) {
                togglePathSelection(p, this.checked, !!e.shiftKey);
            };
        })(fullPath));
        tdCheck.appendChild(check);

        const tdName = document.createElement('td');
        tdName.className = 'vc-cell-name';
        tdName.setAttribute('data-label', 'Name');
        const nameWrap = document.createElement('div');
        nameWrap.className = 'vc-entry-name';

        const iconSpan = document.createElement('span');
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.textContent = meta.icon;
        nameWrap.appendChild(iconSpan);

        if (isDir || meta.previewable) {
            const openLink = document.createElement('button');
            openLink.type = 'button';
            openLink.className = 'vc-entry-link';
            openLink.textContent = name;
            openLink.addEventListener('click', (function (ent, p, n, d) {
                return function () { handlePreviewOrOpen(ent, p, n, d); };
            })(entry, fullPath, name, isDir));
            nameWrap.appendChild(openLink);
        } else {
            const textSpan = document.createElement('span');
            textSpan.className = 'vc-entry-text';
            textSpan.textContent = name;
            nameWrap.appendChild(textSpan);
        }

        if (!isDir) {
            const catBadge = document.createElement('span');
            catBadge.className = 'vc-cat-badge vc-cat-badge--' + meta.key;
            catBadge.textContent = meta.label;
            nameWrap.appendChild(catBadge);
        }
        tdName.appendChild(nameWrap);

        const tdSize = document.createElement('td');
        tdSize.className = 'vc-col-size';
        tdSize.setAttribute('data-label', 'Size');
        tdSize.textContent = isDir ? 'Folder' : formatBytes(entry.size || 0);

        const tdActions = document.createElement('td');
        tdActions.className = 'vc-col-actions';
        tdActions.setAttribute('data-label', 'Actions');
        const actionsWrap = document.createElement('div');
        actionsWrap.className = 'vc-row-actions';

        if (isDir) {
            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'vc-btn vc-btn--secondary vc-btn--xs';
            openBtn.textContent = 'Open';
            openBtn.addEventListener('click', (function (p) {
                return function () { renderDirectory(p); };
            })(fullPath));
            actionsWrap.appendChild(openBtn);
        } else {
            if (meta.previewable) {
                const viewBtn = document.createElement('button');
                viewBtn.type = 'button';
                viewBtn.className = 'vc-btn vc-btn--primary vc-btn--xs';
                viewBtn.textContent = meta.action;
                viewBtn.addEventListener('click', (function (ent, p, n) {
                    return function () { handlePreviewOrOpen(ent, p, n, false); };
                })(entry, fullPath, name));
                actionsWrap.appendChild(viewBtn);
            }
            const dlBtn = document.createElement('button');
            dlBtn.type = 'button';
            dlBtn.className = 'vc-btn vc-btn--secondary vc-btn--xs';
            dlBtn.textContent = 'Download';
            dlBtn.addEventListener('click', (function (p, n) {
                return function () { handleDownloadFile(p, n); };
            })(fullPath, name));
            actionsWrap.appendChild(dlBtn);
        }

        const infoBtn = document.createElement('button');
        infoBtn.type = 'button';
        infoBtn.className = 'vc-btn vc-btn--ghost vc-btn--xs';
        infoBtn.textContent = 'ℹ️';
        infoBtn.title = 'Details (I)';
        infoBtn.setAttribute('aria-label', 'Info for ' + name);
        infoBtn.addEventListener('click', (function (ent, p, n, d, m) {
            return function () { openInfoDrawer(ent, p, n, d, m); };
        })(entry, fullPath, name, isDir, meta));
        actionsWrap.appendChild(infoBtn);

        if (!readOnly) {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'vc-btn vc-btn--danger-ghost vc-btn--xs';
            delBtn.textContent = 'Delete';
            delBtn.addEventListener('click', (function (p, n, d) {
                return function () { promptDelete(p, n, d); };
            })(fullPath, name, isDir));
            actionsWrap.appendChild(delBtn);
        }

        tdActions.appendChild(actionsWrap);
        tr.appendChild(tdCheck);
        tr.appendChild(tdName);
        tr.appendChild(tdSize);
        tr.appendChild(tdActions);
        parent.appendChild(tr);
    }

    function renderGridCard(parent, entry, name, isDir, fullPath, meta, readOnly) {
        const card = document.createElement('div');
        card.className = 'vc-grid-card vc-grid-card--' + meta.key;
        card.setAttribute('role', 'listitem');

        const cardCheck = document.createElement('input');
        cardCheck.type = 'checkbox';
        cardCheck.className = 'vc-checkbox vc-row-check vc-grid-check';
        cardCheck.checked = state.selectedPaths.has(fullPath);
        cardCheck.setAttribute('data-vc-path', fullPath);
        cardCheck.setAttribute('aria-label', 'Select ' + name);
        cardCheck.addEventListener('click', (function (p) {
            return function (e) {
                e.stopPropagation();
                togglePathSelection(p, this.checked, !!e.shiftKey);
            };
        })(fullPath));
        card.appendChild(cardCheck);

        const thumbBtn = document.createElement('button');
        thumbBtn.type = 'button';
        thumbBtn.className = 'vc-grid-thumb';
        thumbBtn.setAttribute('aria-label', (isDir ? 'Open folder ' : meta.action + ' ') + name);

        const iconEl = document.createElement('span');
        iconEl.className = 'vc-grid-icon';
        iconEl.setAttribute('aria-hidden', 'true');
        iconEl.textContent = meta.icon;
        thumbBtn.appendChild(iconEl);

        if (!isDir && meta.key === 'photo' && (Number(entry.size) || 0) <= THUMB_MAX_FILE_BYTES && !/\.svg$/i.test(name)) {
            const img = document.createElement('img');
            img.className = 'vc-grid-img';
            img.alt = '';
            img.decoding = 'async';
            img.setAttribute('data-vc-path', fullPath);
            img.setAttribute('data-vc-name', name);
            img.setAttribute('data-vc-size', String(entry.size || 0));
            thumbBtn.appendChild(img);
            if (state.thumbObserver) {
                state.thumbObserver.observe(img);
            } else {
                loadThumbnailInto(img, fullPath, name, Number(entry.size) || 0);
            }
        }

        thumbBtn.addEventListener('click', (function (ent, p, n, d) {
            return function () { handlePreviewOrOpen(ent, p, n, d); };
        })(entry, fullPath, name, isDir));

        const info = document.createElement('div');
        info.className = 'vc-grid-info';

        const nameEl = document.createElement('span');
        nameEl.className = 'vc-grid-name';
        nameEl.textContent = name;
        nameEl.title = name;

        const subRow = document.createElement('div');
        subRow.className = 'vc-grid-meta';
        const sizeEl = document.createElement('span');
        sizeEl.textContent = isDir ? 'Folder' : formatBytes(entry.size || 0);
        const catBadge = document.createElement('span');
        catBadge.className = 'vc-cat-badge vc-cat-badge--' + meta.key;
        catBadge.textContent = meta.label;
        subRow.appendChild(sizeEl);
        subRow.appendChild(catBadge);

        info.appendChild(nameEl);
        info.appendChild(subRow);

        const actions = document.createElement('div');
        actions.className = 'vc-grid-actions';

        if (isDir) {
            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'vc-btn vc-btn--secondary vc-btn--xs';
            openBtn.textContent = 'Open';
            openBtn.addEventListener('click', (function (p) {
                return function () { renderDirectory(p); };
            })(fullPath));
            actions.appendChild(openBtn);
        } else {
            if (meta.previewable) {
                const viewBtn = document.createElement('button');
                viewBtn.type = 'button';
                viewBtn.className = 'vc-btn vc-btn--primary vc-btn--xs';
                viewBtn.textContent = meta.action;
                viewBtn.addEventListener('click', (function (ent, p, n) {
                    return function () { handlePreviewOrOpen(ent, p, n, false); };
                })(entry, fullPath, name));
                actions.appendChild(viewBtn);
            }
            const dlBtn = document.createElement('button');
            dlBtn.type = 'button';
            dlBtn.className = 'vc-btn vc-btn--secondary vc-btn--xs';
            dlBtn.textContent = 'Download';
            dlBtn.addEventListener('click', (function (p, n) {
                return function () { handleDownloadFile(p, n); };
            })(fullPath, name));
            actions.appendChild(dlBtn);
        }

        const infoBtn = document.createElement('button');
        infoBtn.type = 'button';
        infoBtn.className = 'vc-btn vc-btn--ghost vc-btn--xs';
        infoBtn.textContent = 'ℹ️';
        infoBtn.title = 'Details (I)';
        infoBtn.setAttribute('aria-label', 'Info for ' + name);
        infoBtn.addEventListener('click', (function (ent, p, n, d, m) {
            return function () { openInfoDrawer(ent, p, n, d, m); };
        })(entry, fullPath, name, isDir, meta));
        actions.appendChild(infoBtn);

        if (!readOnly) {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'vc-btn vc-btn--danger-ghost vc-btn--xs';
            delBtn.textContent = 'Delete';
            delBtn.addEventListener('click', (function (p, n, d) {
                return function () { promptDelete(p, n, d); };
            })(fullPath, name, isDir));
            actions.appendChild(delBtn);
        }

        card.appendChild(thumbBtn);
        card.appendChild(info);
        card.appendChild(actions);
        parent.appendChild(card);
    }

    function renderDirectory(dir, force) {
        if (state.busy && !force) return;
        const s = state.session;
        if (!s || !s.isBrowsable) return;

        const targetDir = normalizeDir(dir);
        if (targetDir !== state.currentDir) {
            clearSelection();
            closeInfoDrawer();
            state.pageLimit = getCore() ? getCore().PAGE_SIZE : 200;
        }
        state.currentDir = targetDir;
        closeInlineBars();
        revokeAllThumbnails();
        renderBreadcrumbs(targetDir);

        let entries = [];
        try {
            entries = s.listFiles(targetDir) || [];
        } catch (err) {
            // [VC-M4] Do not show "This folder is empty" when listing fails
            state.currentEntries = [];
            while (el['vc-file-list'].firstChild) el['vc-file-list'].removeChild(el['vc-file-list'].firstChild);
            if (el['vc-file-grid']) {
                while (el['vc-file-grid'].firstChild) el['vc-file-grid'].removeChild(el['vc-file-grid'].firstChild);
            }
            setHidden(el['vc-empty-dir'], true);
            setHidden(el['vc-file-table'], true);
            setHidden(el['vc-file-grid'], true);
            showError('Directory Error', formatActionableError(err, 'fs'));
            return;
        }

        // Normalize isDir so ZevExplorerCore.sortEntries always keeps FAT/exFAT/NTFS folders first
        entries = entries.map(function (e) {
            const isDir = isDirectoryEntry(e);
            if (e && e.isDir === isDir) return e;
            return Object.assign({}, e, { isDir: isDir });
        });

        state.currentEntries = entries;

        const bridge = getBridge();
        if (bridge && typeof bridge.syncSessionContext === 'function') {
            bridge.syncSessionContext(s, targetDir, entries);
        }

        updateFilterCounts(entries);
        renderEntries();
        syncSessionMeta();
    }

    function handleDownloadFile(filePath, filename) {
        if (state.busy || !state.session) return;
        clearError();
        let bytes = null;
        try {
            bytes = state.session.readFile(filePath);
            triggerDownload(bytes, sanitizeDownloadFilename(filename, false), 'application/octet-stream');
        } catch (err) {
            showError('Download Failed', formatActionableError(err, 'fs'));
        } finally {
            if (bytes && typeof bytes.fill === 'function') bytes.fill(0);
            bytes = null;
        }
    }

    function promptDelete(fullPath, name, isDir) {
        if (state.busy || !state.session || state.session.isReadOnly) return;
        state.pendingDelete = { path: fullPath, name: name, isDir: isDir };
        el['delete-confirm-text'].textContent = 'Delete ' + (isDir ? 'folder "' : 'file "') + name + '"?';
        if (el['new-folder-name']) el['new-folder-name'].value = '';
        setHidden(el['new-folder-bar'], true);
        setHidden(el['delete-confirm-bar'], false);
        scrollElementIntoView(el['delete-confirm-bar']);
        if (el['btn-cancel-delete']) el['btn-cancel-delete'].focus();
    }

    function confirmDelete() {
        const pending = state.pendingDelete;
        if (state.busy || !pending || !state.session || state.session.isReadOnly) return;
        clearError();
        try {
            if (Array.isArray(pending.paths)) {
                for (let i = 0; i < pending.paths.length; i++) {
                    state.session.deleteFile(pending.paths[i]);
                }
                clearSelection();
                state.pendingDelete = null;
                setHidden(el['delete-confirm-bar'], true);
                renderDirectory(state.currentDir, true);
                showNotice('Deleted ' + pending.paths.length + ' item(s).');
            } else {
                state.session.deleteFile(pending.path);
                state.selectedPaths.delete(pending.path);
                state.pendingDelete = null;
                setHidden(el['delete-confirm-bar'], true);
                renderDirectory(state.currentDir, true);
                showNotice('Deleted "' + pending.name + '".');
            }
        } catch (err) {
            showError('Delete Failed', formatActionableError(err, 'fs'));
        }
    }

    function confirmNewFolder() {
        if (state.busy || !state.session || state.session.isReadOnly) return;
        const raw = (el['new-folder-name'].value || '').trim();
        if (!raw || raw.includes('/') || raw.includes('\\') || raw === '.' || raw === '..') {
            showError('Invalid Folder Name', 'Enter a valid folder name.');
            return;
        }
        const core = getCore();
        const name = (core && typeof core.sanitizeName === 'function') ? core.sanitizeName(raw) : raw;
        if (!name) {
            showError('Invalid Folder Name', 'Enter a valid folder name.');
            return;
        }
        clearError();
        try {
            state.session.mkdir(joinPath(state.currentDir, name));
            el['new-folder-name'].value = '';
            setHidden(el['new-folder-bar'], true);
            renderDirectory(state.currentDir, true);
            showNotice('Created folder "' + name + '".');
        } catch (err) {
            showError('Create Folder Failed', formatActionableError(err, 'fs'));
        }
    }

    async function handleAddFiles(fileList) {
        if (state.busy || !state.session || !state.session.isBrowsable || state.session.isReadOnly || !fileList || !fileList.length) return;
        clearError();
        closeInlineBars();
        setBusy(true);
        updateProgress('session', 5, 'Adding file(s) to container…');
        await nextTick();

        let added = 0;
        try {
            for (let i = 0; i < fileList.length; i++) {
                const f = fileList[i];
                updateProgress('session', Math.round((i / fileList.length) * 100), 'Adding ' + f.name + '…');
                const ab = await f.arrayBuffer();
                const bytes = new Uint8Array(ab);
                try {
                    state.session.addFile(joinPath(state.currentDir, f.name), bytes);
                    added++;
                } finally {
                    bytes.fill(0);
                }
            }
            showNotice('Added ' + added + ' file(s). Click "Save & Download .hc" to keep your changes.');
        } catch (err) {
            const baseMsg = formatActionableError(err, 'fs');
            const detail = added > 0 ? (' (' + added + ' file(s) were added before the error.)') : '';
            showError('Add File Failed', baseMsg + detail);
        } finally {
            // [VC-H5] Always reset file input
            if (el['browser-upload-input']) el['browser-upload-input'].value = '';
            hideProgress('session');
            setBusy(false);
            renderDirectory(state.currentDir, true);
        }
    }

    async function handleSaveContainer() {
        if (!state.session || state.session.isReadOnly || state.busy) return;
        clearError();
        closeInlineBars();
        setBusy(true);
        updateProgress('session', 10, 'Re-encrypting container data area…');
        await nextTick();

        let output = null;
        try {
            output = await state.session.save({
                onProgress: makeProgressAdapter('session', 'Encrypting container…')
            });
            triggerDownload(output, state.containerFilename, 'application/octet-stream');
            syncSessionMeta();
            showNotice('Saved and started download of "' + state.containerFilename + '".');
        } catch (err) {
            showError('Save Failed', formatActionableError(err, 'save'));
        } finally {
            if (output && typeof output.fill === 'function') output.fill(0);
            output = null;
            hideProgress('session');
            setBusy(false);
        }
    }

    function handleExportDecryptedImage() {
        if (!state.session || state.busy) return;
        clearError();
        let imgData = null;
        try {
            imgData = state.session.exportDecryptedImage();
            const baseName = state.containerFilename.replace(/\.(hc|tc)$/i, '');
            const outName = sanitizeDownloadFilename(baseName + '.img', false);
            triggerDownload(imgData, outName, 'application/octet-stream');
            showNotice('Started download of decrypted image "' + outName + '". Store it safely.');
        } catch (err) {
            showError('Export Failed', formatActionableError(err, 'export'));
        } finally {
            if (imgData && typeof imgData.fill === 'function') imgData.fill(0);
            imgData = null;
        }
    }

    function wipeAllSensitiveMemory(showLockedNotice, revokeActiveDownloads) {
        const bridge = getBridge();
        if (bridge && typeof bridge.closeAllViewersAndCleanup === 'function') {
            try { bridge.closeAllViewersAndCleanup(); } catch (_) {}
        }

        revokeAllThumbnails();

        if (state.session) {
            try { state.session.lock(); } catch (_) {}
            state.session = null;
        }
        if (el['vc-password']) el['vc-password'].value = '';
        // [VC-M2] Reset password visibility toggle back to masked
        resetPasswordVisibility();
        updatePasswordCounter();
        wipeAllKeyfiles();
        setOpenFile(null);

        state.currentEntries = [];
        state.orderedVisiblePaths = [];
        clearSelection();
        closeInfoDrawer();
        state.sortMode = 'name-asc';
        if (el['vc-sort-select']) el['vc-sort-select'].value = 'name-asc';
        state.pageLimit = getCore() ? getCore().PAGE_SIZE : 200;
        state.activeFilter = 'all';
        state.searchQuery = '';
        state.filtersOpen = false;
        if (el['vc-search-input']) el['vc-search-input'].value = '';
        setHidden(el['btn-vc-search-clear'], true);
        setHidden(el['vc-dirty-banner'], true);
        setHidden(el['vc-load-more-wrap'], true);
        if (el['vc-filter-tabs']) el['vc-filter-tabs'].classList.remove('is-open');
        if (el['vc-filters-toggle']) el['vc-filters-toggle'].setAttribute('aria-expanded', 'false');
        closeInlineBars();
        state.currentDir = '/';

        while (el['vc-file-list'] && el['vc-file-list'].firstChild) {
            el['vc-file-list'].removeChild(el['vc-file-list'].firstChild);
        }
        while (el['vc-file-grid'] && el['vc-file-grid'].firstChild) {
            el['vc-file-grid'].removeChild(el['vc-file-grid'].firstChild);
        }
        while (el['vc-breadcrumbs'] && el['vc-breadcrumbs'].firstChild) {
            el['vc-breadcrumbs'].removeChild(el['vc-breadcrumbs'].firstChild);
        }

        // [VC-M1] Only synchronously revoke pending download URLs on pagehide (not manual Lock click)
        if (revokeActiveDownloads) {
            for (let i = 0; i < state.lastExportedUrls.length; i++) {
                try { URL.revokeObjectURL(state.lastExportedUrls[i]); } catch (_) {}
            }
            state.lastExportedUrls = [];
        }

        setHidden(el['vc-session'], true);
        setHidden(el['vc-workspace'], false);
        setHidden(el['readonly-notice'], true);
        setHidden(el['meta-readonly'], true);
        setHidden(el['btn-session-export-img'], true);
        setHidden(el['btn-save-hc'], false);
        setHidden(el['btn-new-folder'], false);
        setHidden(el['btn-vc-new-note'], false);
        setHidden(el['btn-add-files'], false);
        setHidden(el['fallback-mount-error'], true);
        hideProgress('form');
        hideProgress('session');
        clearError();
        if (showLockedNotice) {
            showNotice('Container locked and sensitive key/data buffers wiped from RAM.');
        }
    }

    // ── Drag-and-Drop Wiring ────────────────────────────
    function bindDropzone(zone, onFiles, canAccept) {
        if (!zone) return;
        zone.addEventListener('dragover', function (e) {
            e.preventDefault();
            if (!canAccept || canAccept()) {
                zone.classList.add('is-dragover');
            }
        });
        zone.addEventListener('dragleave', function () {
            zone.classList.remove('is-dragover');
        });
        zone.addEventListener('drop', function (e) {
            e.preventDefault();
            zone.classList.remove('is-dragover');
            if ((!canAccept || canAccept()) && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
                onFiles(e.dataTransfer.files);
            }
        });
    }

    // ── Event Binding ───────────────────────────────────
    function bindEvents() {
        el['btn-dismiss-error'].addEventListener('click', clearError);
        el['btn-dismiss-notice'].addEventListener('click', clearNotice);

        el['tab-open'].addEventListener('click', function () { setMode('open'); });
        el['tab-create'].addEventListener('click', function () { setMode('create'); });

        el['btn-browse-hc'].addEventListener('click', function (e) {
            e.stopPropagation();
            if (state.busy) return;
            el['open-file-input'].click();
        });
        el['open-dropzone'].addEventListener('click', function () {
            if (state.busy) return;
            el['open-file-input'].click();
        });
        el['open-dropzone'].addEventListener('keydown', function (e) {
            if (state.busy) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                el['open-file-input'].click();
            }
        });
        el['open-file-input'].addEventListener('change', function () {
            if (state.busy) return;
            if (el['open-file-input'].files && el['open-file-input'].files[0]) {
                setOpenFile(el['open-file-input'].files[0]);
            }
        });
        el['btn-clear-hc'].addEventListener('click', function () { setOpenFile(null); });
        bindDropzone(el['open-dropzone'], function (files) {
            setOpenFile(files[0]);
        }, function () {
            return !state.busy;
        });

        // Create size presets & custom input
        const presets = document.querySelectorAll('.vc-preset');
        for (let i = 0; i < presets.length; i++) {
            presets[i].addEventListener('click', function () {
                if (state.busy) return;
                el['create-size-mb'].value = this.getAttribute('data-size-mb');
                syncCreateSizeUI();
            });
        }
        el['create-size-mb'].addEventListener('input', syncCreateSizeUI);
        el['create-fs-type'].addEventListener('change', syncFsHint);

        // Security controls
        el['vc-password'].addEventListener('input', updatePasswordCounter);
        el['btn-toggle-password'].addEventListener('click', togglePasswordVisibility);
        el['vc-pim'].addEventListener('input', updatePimPreview);

        el['btn-add-keyfiles'].addEventListener('click', function () {
            if (state.busy) return;
            el['keyfile-input'].click();
        });
        el['keyfile-input'].addEventListener('change', function () {
            addKeyfilesFromList(el['keyfile-input'].files).catch(function (err) {
                showError('Keyfile Read Error', formatActionableError(err, 'keyfile'));
            });
        });

        // Main submit
        el['vc-form'].addEventListener('submit', handleFormSubmit);

        // Session actions
        el['btn-session-export-img'].addEventListener('click', handleExportDecryptedImage);
        el['btn-save-hc'].addEventListener('click', handleSaveContainer);
        if (el['btn-vc-dirty-save']) {
            el['btn-vc-dirty-save'].addEventListener('click', handleSaveContainer);
        }
        el['btn-lock-hc'].addEventListener('click', function () { wipeAllSensitiveMemory(true, false); });
        el['btn-export-img'].addEventListener('click', handleExportDecryptedImage);

        // Browser toolbar
        el['btn-dir-up'].addEventListener('click', function () {
            renderDirectory(parentDir(state.currentDir));
        });
        if (el['btn-vc-new-note']) {
            el['btn-vc-new-note'].addEventListener('click', function () {
                if (state.busy || !state.session || state.session.isReadOnly) return;
                const bridge = getBridge();
                if (bridge && typeof bridge.openNewNoteDialog === 'function') {
                    bridge.openNewNoteDialog();
                }
            });
        }
        el['btn-new-folder'].addEventListener('click', function () {
            if (state.busy || !state.session || state.session.isReadOnly) return;
            state.pendingDelete = null;
            setHidden(el['delete-confirm-bar'], true);
            setHidden(el['new-folder-bar'], false);
            el['new-folder-name'].focus();
        });
        el['btn-cancel-new-folder'].addEventListener('click', function () {
            el['new-folder-name'].value = '';
            setHidden(el['new-folder-bar'], true);
        });
        el['btn-confirm-new-folder'].addEventListener('click', confirmNewFolder);
        el['new-folder-name'].addEventListener('keydown', function (e) {
            if (e.key === 'Enter') {
                e.preventDefault();
                confirmNewFolder();
            } else if (e.key === 'Escape') {
                el['new-folder-name'].value = '';
                setHidden(el['new-folder-bar'], true);
            }
        });

        el['btn-confirm-delete'].addEventListener('click', confirmDelete);
        el['btn-cancel-delete'].addEventListener('click', function () {
            state.pendingDelete = null;
            setHidden(el['delete-confirm-bar'], true);
        });

        // Search, sort, filters, batch selection, pagination & info drawer
        if (el['vc-search-input']) {
            el['vc-search-input'].addEventListener('input', function () {
                state.searchQuery = el['vc-search-input'].value || '';
                state.pageLimit = getCore() ? getCore().PAGE_SIZE : 200;
                setHidden(el['btn-vc-search-clear'], !state.searchQuery.length);
                renderEntries();
            });
        }
        if (el['btn-vc-search-clear']) {
            el['btn-vc-search-clear'].addEventListener('click', function () {
                state.searchQuery = '';
                state.pageLimit = getCore() ? getCore().PAGE_SIZE : 200;
                el['vc-search-input'].value = '';
                setHidden(el['btn-vc-search-clear'], true);
                renderEntries();
                el['vc-search-input'].focus();
            });
        }
        if (el['vc-sort-select']) {
            el['vc-sort-select'].addEventListener('change', function () {
                if (state.busy) return;
                state.sortMode = el['vc-sort-select'].value || 'name-asc';
                renderEntries();
            });
        }
        if (el['vc-filters-toggle'] && el['vc-filter-tabs']) {
            el['vc-filters-toggle'].addEventListener('click', function () {
                state.filtersOpen = !state.filtersOpen;
                el['vc-filter-tabs'].classList.toggle('is-open', state.filtersOpen);
                el['vc-filters-toggle'].setAttribute('aria-expanded', state.filtersOpen ? 'true' : 'false');
            });
        }
        if (el['vc-filter-tabs']) {
            el['vc-filter-tabs'].addEventListener('click', function (e) {
                if (state.busy) return;
                const btn = e.target.closest('.vc-filter-tab');
                if (!btn) return;
                const key = btn.getAttribute('data-filter') || 'all';
                state.activeFilter = key;
                state.pageLimit = getCore() ? getCore().PAGE_SIZE : 200;
                syncFilterTabUI();
                renderEntries();
            });
        }
        if (el['vc-select-all']) {
            el['vc-select-all'].addEventListener('change', function () {
                const checkAll = this.checked;
                for (let i = 0; i < state.orderedVisiblePaths.length; i++) {
                    if (checkAll) state.selectedPaths.add(state.orderedVisiblePaths[i]);
                    else state.selectedPaths.delete(state.orderedVisiblePaths[i]);
                }
                syncSelectionCheckboxes();
                syncBatchBarUI();
            });
        }
        if (el['btn-vc-batch-download']) {
            el['btn-vc-batch-download'].addEventListener('click', handleBatchDownload);
        }
        if (el['btn-vc-batch-delete']) {
            el['btn-vc-batch-delete'].addEventListener('click', promptBatchDelete);
        }
        if (el['btn-vc-batch-clear']) {
            el['btn-vc-batch-clear'].addEventListener('click', function () {
                clearSelection();
                syncSelectionCheckboxes();
            });
        }
        if (el['btn-vc-load-more']) {
            el['btn-vc-load-more'].addEventListener('click', function () {
                const step = getCore() ? getCore().PAGE_SIZE : 200;
                state.pageLimit += step;
                renderEntries();
            });
        }
        if (el['btn-vc-info-close']) {
            el['btn-vc-info-close'].addEventListener('click', closeInfoDrawer);
        }
        if (el['btn-vc-compute-hash']) {
            el['btn-vc-compute-hash'].addEventListener('click', handleComputeInfoHash);
        }
        if (el['btn-vc-copy-path']) {
            el['btn-vc-copy-path'].addEventListener('click', handleCopyInfoPath);
        }
        if (el['btn-vc-view-list']) {
            el['btn-vc-view-list'].addEventListener('click', function () {
                if (state.busy) return;
                state.viewMode = 'list';
                syncViewModeUI();
                renderEntries();
            });
        }
        if (el['btn-vc-view-grid']) {
            el['btn-vc-view-grid'].addEventListener('click', function () {
                if (state.busy) return;
                state.viewMode = 'grid';
                syncViewModeUI();
                renderEntries();
            });
        }

        // Global shortcuts: Escape closes delete/info; I opens info for single selected item
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') {
                if (el['delete-confirm-bar'] && !el['delete-confirm-bar'].classList.contains('is-hidden')) {
                    state.pendingDelete = null;
                    setHidden(el['delete-confirm-bar'], true);
                } else if (el['vc-info-drawer'] && !el['vc-info-drawer'].classList.contains('is-hidden')) {
                    closeInfoDrawer();
                }
            } else if ((e.key === 'i' || e.key === 'I') && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
                if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
                if (state.session && state.session.isBrowsable && state.selectedPaths.size === 1) {
                    const targetPath = Array.from(state.selectedPaths)[0];
                    const entry = state.currentEntries.find(function (ent) {
                        const ep = ent.path ? normalizeDir(ent.path) : joinPath(state.currentDir, String(ent.name || ''));
                        return ep === targetPath;
                    });
                    if (entry) {
                        const isDir = isDirectoryEntry(entry);
                        const name = String(entry.name || '');
                        openInfoDrawer(entry, targetPath, name, isDir, getCategoryMeta(name, isDir));
                    }
                }
            }
        });

        el['btn-add-files'].addEventListener('click', function () {
            if (state.busy) return;
            el['browser-upload-input'].click();
        });
        el['browser-upload-input'].addEventListener('change', function () {
            handleAddFiles(el['browser-upload-input'].files);
        });
        bindDropzone(el['vc-table-wrap'], function (files) {
            handleAddFiles(files);
        }, function () {
            return !state.busy && state.session && state.session.isBrowsable && !state.session.isReadOnly;
        });

        // SW Update Banner buttons
        if (el['btn-vc-update-now']) {
            el['btn-vc-update-now'].addEventListener('click', function () {
                if (state.swWaitingWorker) {
                    el['btn-vc-update-now'].disabled = true;
                    el['btn-vc-update-now'].textContent = 'Updating…';
                    try {
                        state.swWaitingWorker.postMessage({ type: 'SKIP_WAITING' });
                    } catch (_) {
                        window.location.reload();
                    }
                } else {
                    window.location.reload();
                }
            });
        }
        if (el['btn-vc-update-dismiss']) {
            el['btn-vc-update-dismiss'].addEventListener('click', function () {
                setHidden(el['vc-update-banner'], true);
            });
        }

        // Lifecycle safety: warn on unsaved changes & wipe RAM on unload
        window.addEventListener('beforeunload', function (e) {
            if (state.session && state.session.isDirty) {
                e.preventDefault();
                e.returnValue = '';
            }
        });
        window.addEventListener('pagehide', function () {
            wipeAllSensitiveMemory(false, true);
        });
    }

    // ── Service Worker + Safe Update Banner ─────────────
    function showUpdateBanner(waitingWorker) {
        state.swWaitingWorker = waitingWorker || null;
        if (el['btn-vc-update-now']) {
            el['btn-vc-update-now'].disabled = false;
            el['btn-vc-update-now'].textContent = 'Update Now';
        }
        setHidden(el['vc-update-banner'], false);
    }

    function registerServiceWorker() {
        if (!('serviceWorker' in navigator)) return;

        navigator.serviceWorker.addEventListener('controllerchange', function () {
            if (state.swReloading) return;
            state.swReloading = true;
            window.location.reload();
        });

        window.addEventListener('load', function () {
            navigator.serviceWorker.register('../sw.js', { scope: '/' }).then(function (reg) {
                if (reg.waiting && navigator.serviceWorker.controller) {
                    showUpdateBanner(reg.waiting);
                }
                reg.addEventListener('updatefound', function () {
                    const installing = reg.installing;
                    if (!installing) return;
                    installing.addEventListener('statechange', function () {
                        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                            showUpdateBanner(reg.waiting || installing);
                        }
                    });
                });
            }).catch(function () {});
        });
    }

    function init() {
        cacheElements();
        bindEvents();
        setMode('open');
        syncCreateSizeUI();
        updatePasswordCounter();
        updatePimPreview();
        registerServiceWorker();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
