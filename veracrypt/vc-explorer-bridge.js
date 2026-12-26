/* =====================================================
   ZEVSAFE — VERACRYPT VIRTUAL EXPLORER BRIDGE
   Zero-build UMD/IIFE adapter connecting /veracrypt/
   sessions (.hc FAT/exFAT/NTFS) to ZevSafe's lazy-loaded
   Media Player, Image Lightbox, Document/PDF Viewer &
   Text Editor without duplicating viewer code.
   Strict CSP: zero inline styles/handlers/innerHTML/CDNs.
   ===================================================== */

(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(root);
    } else {
        root.ZevVeraCryptExplorer = factory(root);
    }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function (global) {
    'use strict';

    const ASSET_BASE = '../';
    if (global && typeof global.ZEV_ASSET_BASE !== 'string') {
        global.ZEV_ASSET_BASE = ASSET_BASE;
    }

    const VIDEO_EXTS = ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'ogv', 'avi', 'wmv', 'flv', '3gp', 'ts'];
    const AUDIO_EXTS = ['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'opus', 'weba', 'wma'];
    const PHOTO_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'avif', 'svg', 'bmp', 'ico'];
    const DOC_EXTS = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'csv', 'epub', 'odt'];
    const CODE_EXTS = ['js', 'ts', 'jsx', 'tsx', 'html', 'css', 'json', 'py', 'c', 'cpp', 'h', 'cs', 'java', 'go', 'rs', 'php', 'rb', 'sh', 'ps1', 'sql', 'yaml', 'yml', 'xml', 'md'];
    const ARCHIVE_EXTS = ['zip', '7z', 'rar', 'gz', 'tar', 'bz2', 'xz', 'iso', 'dmg', 'apk'];

    const TEXT_EXTS = [
        'txt', 'md', 'markdown', 'json', 'xml', 'yaml', 'yml', 'csv', 'log', 'js', 'ts', 'jsx', 'tsx',
        'html', 'css', 'py', 'c', 'cpp', 'h', 'cs', 'java', 'kt', 'go', 'rs', 'php', 'rb',
        'sh', 'bat', 'ps1', 'sql', 'env', 'toml', 'ini', 'rtf', 'conf', 'gradle', 'properties'
    ];

    const MIME_MAP = {
        mp4: 'video/mp4',
        webm: 'video/webm',
        mov: 'video/quicktime',
        mkv: 'video/x-matroska',
        m4v: 'video/mp4',
        ogv: 'video/ogg',
        avi: 'video/x-msvideo',
        wmv: 'video/x-ms-wmv',
        flv: 'video/x-flv',
        '3gp': 'video/3gpp',
        ts: 'video/mp2t',
        mp3: 'audio/mpeg',
        wav: 'audio/wav',
        ogg: 'audio/ogg',
        flac: 'audio/flac',
        aac: 'audio/aac',
        m4a: 'audio/mp4',
        opus: 'audio/opus',
        weba: 'audio/webm',
        wma: 'audio/x-ms-wma',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        gif: 'image/gif',
        webp: 'image/webp',
        bmp: 'image/bmp',
        ico: 'image/x-icon',
        svg: 'image/svg+xml',
        avif: 'image/avif',
        heic: 'image/heic',
        heif: 'image/heif',
        pdf: 'application/pdf',
        txt: 'text/plain;charset=utf-8',
        md: 'text/markdown;charset=utf-8',
        markdown: 'text/markdown;charset=utf-8',
        json: 'application/json;charset=utf-8',
        xml: 'application/xml;charset=utf-8',
        csv: 'text/csv;charset=utf-8',
        html: 'text/html;charset=utf-8',
        css: 'text/css;charset=utf-8',
        js: 'text/javascript;charset=utf-8'
    };

    const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
    const BIDI_CHARS_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

    const trackedBlobUrls = new Set();
    let activeSession = null;
    let currentDir = '/';
    let onSessionMutated = null;
    let onDownloadFallback = null;
    let mediaCssLoaded = false;
    const scriptPromises = new Map();

    // ── File Classification & MIME Helpers ──────────────
    function getExtension(filename) {
        const name = String(filename || '');
        const dot = name.lastIndexOf('.');
        if (dot === -1 || dot === name.length - 1) return '';
        return name.slice(dot + 1).toLowerCase();
    }

    function getFileCategory(filename) {
        const ext = getExtension(filename);
        if (VIDEO_EXTS.includes(ext)) return 'video';
        if (AUDIO_EXTS.includes(ext)) return 'audio';
        if (PHOTO_EXTS.includes(ext)) return 'photo';
        if (DOC_EXTS.includes(ext)) return 'doc';
        if (CODE_EXTS.includes(ext)) return 'code';
        if (ARCHIVE_EXTS.includes(ext)) return 'archive';
        return 'other';
    }

    function getMediaCategory(filename) {
        const cat = getFileCategory(filename);
        return (cat === 'video' || cat === 'audio') ? cat : null;
    }

    function getMediaMimeType(filename) {
        const ext = getExtension(filename);
        return MIME_MAP[ext] || 'application/octet-stream';
    }

    function isTextOrCodeFile(filename) {
        const ext = getExtension(filename);
        return TEXT_EXTS.includes(ext);
    }

    function isPdfFile(filename) {
        return getExtension(filename) === 'pdf';
    }

    function isMarkdownFile(filename) {
        const ext = getExtension(filename);
        return ext === 'md' || ext === 'markdown';
    }

    function isPreviewableFile(filename) {
        const cat = getFileCategory(filename);
        return cat === 'video' || cat === 'audio' || cat === 'photo' || isPdfFile(filename) || isTextOrCodeFile(filename);
    }

    /**
     * Zero-dependency, XSS-safe Markdown renderer.
     * Escapes &, <, >, sanitizes fenced code language tokens,
     * and disallows raw HTML, links, and embedded images.
     */
    function renderSafeMarkdown(md) {
        if (!md) return '';
        let html = String(md)
            .replace(/\r\n?/g, '\n')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');

        // Fenced code blocks (sanitize lang strictly to [a-z0-9_-]*)
        const codeBlocks = [];
        html = html.replace(/```([^\n`]*)\n([\s\S]*?)```/g, function (_m, rawLang, code) {
            const safeLang = String(rawLang || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
            const token = '\u0000CODEBLOCK' + codeBlocks.length + '\u0000';
            codeBlocks.push('<pre class="md-code-block"><code class="lang-' + safeLang + '">' + code.trim() + '</code></pre>');
            return token;
        });

        // Inline code
        const inlineCodes = [];
        html = html.replace(/`([^`]+)`/g, function (_m, code) {
            const token = '\u0000INLINECODE' + inlineCodes.length + '\u0000';
            inlineCodes.push('<code class="md-inline-code">' + code + '</code>');
            return token;
        });

        // Headings
        html = html.replace(/^###### (.*$)/gim, '<h6 class="md-h6">$1</h6>');
        html = html.replace(/^##### (.*$)/gim, '<h5 class="md-h5">$1</h5>');
        html = html.replace(/^#### (.*$)/gim, '<h4 class="md-h4">$1</h4>');
        html = html.replace(/^### (.*$)/gim, '<h3 class="md-h3">$1</h3>');
        html = html.replace(/^## (.*$)/gim, '<h2 class="md-h2">$1</h2>');
        html = html.replace(/^# (.*$)/gim, '<h1 class="md-h1">$1</h1>');

        // Task lists & unordered lists
        html = html.replace(/^[\t ]*[-*] \[x\] (.*$)/gim, '<li class="md-task-item"><input type="checkbox" checked disabled> $1</li>');
        html = html.replace(/^[\t ]*[-*] \[ \] (.*$)/gim, '<li class="md-task-item"><input type="checkbox" disabled> $1</li>');
        html = html.replace(/^[\t ]*[-*] (.*$)/gim, '<li class="md-list-item">$1</li>');

        // Blockquotes & horizontal rules
        html = html.replace(/^&gt; (.*$)/gim, '<blockquote class="md-blockquote">$1</blockquote>');
        html = html.replace(/^---$/gim, '<hr class="md-hr">');

        // Emphasis
        html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');

        // Paragraphs
        html = html.replace(/\n\n+/g, '</p><p>');

        // Restore inline code and fenced code blocks
        html = html.replace(/\u0000INLINECODE(\d+)\u0000/g, function (_m, i) { return inlineCodes[Number(i)]; });
        html = html.replace(/\u0000CODEBLOCK(\d+)\u0000/g, function (_m, i) { return codeBlocks[Number(i)]; });

        return '<p>' + html + '</p>';
    }

    function formatBytes(bytes) {
        const n = Number(bytes) || 0;
        if (n < 1024) return n + ' B';
        if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
        if (n < 1073741824) return (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + ' MB';
        return (n / 1073741824).toFixed(2) + ' GB';
    }

    function sanitizeFilenamePart(value, fallback) {
        const fb = fallback || 'file';
        let clean = String(value || fb)
            .replace(BIDI_CHARS_RE, '')
            .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')
            .trim();
        if (!clean || clean === '.' || clean === '..') clean = fb;
        if (WINDOWS_RESERVED_NAME_RE.test(clean)) clean = '_' + clean;
        return clean;
    }

    function normalizePath(rawPath) {
        let p = String(rawPath || '/').replace(/\\/g, '/').trim();
        if (!p.startsWith('/')) p = '/' + p;
        p = p.replace(/\/+/g, '/');
        if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
        return p;
    }

    function joinPath(dir, name) {
        const base = normalizePath(dir);
        return base === '/' ? '/' + name : base + '/' + name;
    }

    // ── Tracked Blob URL Lifecycle ──────────────────────
    function createTrackedBlobUrl(blob) {
        const url = URL.createObjectURL(blob);
        trackedBlobUrls.add(url);
        return url;
    }

    function revokeTrackedBlobUrl(url) {
        if (!url || typeof url !== 'string' || !url.startsWith('blob:')) return;
        trackedBlobUrls.delete(url);
        try { URL.revokeObjectURL(url); } catch (_) {}
    }

    function revokeAllTrackedBlobUrls() {
        trackedBlobUrls.forEach(function (url) {
            try { URL.revokeObjectURL(url); } catch (_) {}
        });
        trackedBlobUrls.clear();
    }

    function triggerDownload(blobOrBytes, filename) {
        const safeName = sanitizeFilenamePart(filename, 'download.bin');
        const blob = blobOrBytes instanceof Blob
            ? blobOrBytes
            : new Blob([blobOrBytes], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = safeName;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        if (typeof global.setTimeout === 'function') {
            global.setTimeout(function () {
                try { URL.revokeObjectURL(url); } catch (_) {}
            }, 15000);
        }
    }

    // ── Accessible Toast Notifications (no innerHTML) ───
    function showToast(msg, type) {
        if (typeof document === 'undefined') return;
        const container = document.getElementById('vc-toast-container');
        if (!container) return;

        const kind = (type === 'error' || type === 'success' || type === 'warn' || type === 'info') ? type : 'info';
        const toast = document.createElement('div');
        toast.className = 'vc-toast vc-toast--' + kind;
        toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
        toast.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');

        const textSpan = document.createElement('span');
        textSpan.className = 'vc-toast-text';
        textSpan.textContent = String(msg || '');

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'vc-toast-close';
        closeBtn.textContent = '✕';
        closeBtn.setAttribute('aria-label', 'Dismiss notification');

        let removed = false;
        function removeToast() {
            if (removed) return;
            removed = true;
            if (toast.parentNode) toast.parentNode.removeChild(toast);
        }

        closeBtn.addEventListener('click', removeToast);
        toast.appendChild(textSpan);
        toast.appendChild(closeBtn);
        container.appendChild(toast);

        // Bound simultaneous toasts
        while (container.children.length > 5) {
            container.removeChild(container.firstChild);
        }

        global.setTimeout(removeToast, kind === 'error' ? 6000 : 3800);
    }

    // ── Lazy Asset Loaders (loaded only on preview) ─────
    function ensureMediaCssLoaded() {
        if (mediaCssLoaded || typeof document === 'undefined') return Promise.resolve();
        const existing = document.querySelector('link[data-vc-media-css="true"]');
        if (existing) {
            mediaCssLoaded = true;
            return Promise.resolve();
        }
        return new Promise(function (resolve) {
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = ASSET_BASE + 'css/media-player.css';
            link.setAttribute('data-vc-media-css', 'true');
            link.onload = function () {
                mediaCssLoaded = true;
                resolve();
            };
            link.onerror = function () {
                // Non-fatal: still allow viewer attempt
                resolve();
            };
            document.head.appendChild(link);
        });
    }

    function loadScriptOnce(relativePath, onInit) {
        if (typeof document === 'undefined') return Promise.reject(new Error('DOM unavailable'));
        if (scriptPromises.has(relativePath)) return scriptPromises.get(relativePath);

        const promise = new Promise(function (resolve, reject) {
            const script = document.createElement('script');
            script.src = ASSET_BASE + relativePath;
            script.async = true;
            script.onload = function () {
                try {
                    if (typeof onInit === 'function') onInit();
                    resolve();
                } catch (err) {
                    scriptPromises.delete(relativePath);
                    reject(err);
                }
            };
            script.onerror = function () {
                scriptPromises.delete(relativePath);
                reject(new Error('Failed to load ' + relativePath));
            };
            document.head.appendChild(script);
        });
        scriptPromises.set(relativePath, promise);
        return promise;
    }

    function ensureMediaPlayerLoaded() {
        return ensureMediaCssLoaded().then(function () {
            if (typeof global.openMediaPlayerByPath === 'function' && global.ZevMedia) {
                return Promise.resolve();
            }
            return loadScriptOnce('js/media-player.js', function () {
                if (typeof global.initMediaPlayerUI === 'function') {
                    global.initMediaPlayerUI();
                }
            });
        });
    }

    function ensureImageViewerLoaded() {
        return ensureMediaCssLoaded().then(function () {
            if (global.ZevImageViewer && typeof global.ZevImageViewer.openImageViewerByPath === 'function') {
                return Promise.resolve();
            }
            return loadScriptOnce('js/image-viewer.js', function () {
                if (global.ZevImageViewer && typeof global.ZevImageViewer.initUI === 'function') {
                    global.ZevImageViewer.initUI();
                }
            });
        });
    }

    function ensureDocViewerLoaded() {
        return ensureMediaCssLoaded().then(function () {
            if (global.ZevDocViewer && typeof global.ZevDocViewer.openTextViewerByPath === 'function') {
                return Promise.resolve();
            }
            return loadScriptOnce('js/document-viewer.js', function () {
                if (global.ZevDocViewer && typeof global.ZevDocViewer.initUI === 'function') {
                    global.ZevDocViewer.initUI();
                }
            });
        });
    }

    // ── Session Synchronization & File I/O ──────────────
    async function getDecryptedFileBlob(filePath) {
        if (!activeSession) {
            throw new Error('No unlocked VeraCrypt container session is active.');
        }
        const norm = normalizePath(filePath);
        const bytes = activeSession.readFile(norm);
        const mime = getMediaMimeType(norm);
        try {
            return new Blob([bytes], { type: mime });
        } finally {
            if (bytes && typeof bytes.fill === 'function') {
                bytes.fill(0);
            }
        }
    }

    function setCallbacks(opts) {
        if (!opts) return;
        if (typeof opts.onSessionMutated === 'function') onSessionMutated = opts.onSessionMutated;
        if (typeof opts.onDownloadFallback === 'function') onDownloadFallback = opts.onDownloadFallback;
    }

    function syncSessionContext(session, dir, entries) {
        activeSession = session || null;
        currentDir = normalizePath(dir || '/');

        const readOnly = Boolean(!session || session.isReadOnly);
        global.ZEV_READONLY_SESSION = readOnly;
        global.ZEV_ASSET_BASE = ASSET_BASE;
        global.currentDecryptedZip = session ? { isVeraCryptBridge: true } : null;

        const fileList = [];
        const mediaPlaylist = [];
        const imagePlaylist = [];

        if (Array.isArray(entries)) {
            for (let i = 0; i < entries.length; i++) {
                const raw = entries[i];
                if (!raw || raw.isDir || raw.isDirectory || raw.type === 'dir' || raw.type === 'directory') {
                    continue;
                }
                const name = String(raw.name || '');
                const fullPath = raw.path ? normalizePath(raw.path) : joinPath(currentDir, name);
                const size = Number(raw.size) || 0;
                const category = getFileCategory(name);
                const mimeType = getMediaMimeType(name);
                const item = {
                    path: fullPath,
                    name: name,
                    size: size,
                    category: category,
                    mimeType: mimeType,
                    isEdited: false,
                    entry: raw
                };
                fileList.push(item);

                if (category === 'video' || category === 'audio') {
                    mediaPlaylist.push({
                        path: fullPath,
                        name: name,
                        size: size,
                        category: category,
                        mimeType: mimeType,
                        entry: item
                    });
                } else if (category === 'photo') {
                    imagePlaylist.push({
                        path: fullPath,
                        name: name,
                        size: size,
                        mimeType: mimeType,
                        entry: item
                    });
                }
            }
        }

        global.currentDecryptedFileList = fileList;
        global.currentMediaPlaylist = mediaPlaylist;
        global.currentImagePlaylist = imagePlaylist;

        // Wire previewable text/code/markdown/HTML siblings for Document Viewer prev/next navigation
        const core = global.ZevExplorerCore;
        if (core && typeof core.setPreviewableSiblings === 'function') {
            const siblings = [];
            for (let i = 0; i < fileList.length; i++) {
                const f = fileList[i];
                if (!isPdfFile(f.name) && isTextOrCodeFile(f.name)) {
                    siblings.push({ path: f.path, name: f.name });
                }
            }
            core.setPreviewableSiblings(siblings, function (siblingPath) {
                if (global.ZevDocViewer && typeof global.ZevDocViewer.openTextViewerByPath === 'function') {
                    return global.ZevDocViewer.openTextViewerByPath(siblingPath);
                }
            });
        }
    }

    async function handleSaveEditedFile(filePath, newContent) {
        if (!activeSession) {
            throw new Error('Container session is locked.');
        }
        if (activeSession.isReadOnly) {
            throw new Error('NTFS containers are read-only in the browser.');
        }
        const norm = normalizePath(filePath);
        const bytes = new TextEncoder().encode(String(newContent || ''));
        try {
            activeSession.addFile(norm, bytes);
        } finally {
            bytes.fill(0);
        }
        if (typeof onSessionMutated === 'function') {
            onSessionMutated(norm, 'edit');
        }
    }

    async function handleCreateNewFile(rawFilename, content) {
        if (!activeSession) {
            throw new Error('Container session is locked.');
        }
        if (activeSession.isReadOnly) {
            throw new Error('NTFS containers are read-only in the browser.');
        }
        const cleanName = sanitizeFilenamePart(rawFilename, 'note.txt');
        if (cleanName.includes('/') || cleanName.includes('\\')) {
            throw new Error('Filename cannot contain path separators.');
        }
        const fullPath = joinPath(currentDir, cleanName);
        const bytes = new TextEncoder().encode(String(content || ''));
        try {
            activeSession.addFile(fullPath, bytes);
        } finally {
            bytes.fill(0);
        }
        if (typeof onSessionMutated === 'function') {
            onSessionMutated(fullPath, 'create');
        }
        return fullPath;
    }

    // ── Primary Entry Dispatcher ────────────────────────
    async function openEntry(entry) {
        if (!entry || !activeSession) return;
        const name = String(entry.name || '');
        const fullPath = entry.path ? normalizePath(entry.path) : joinPath(currentDir, name);
        const category = getFileCategory(name);

        try {
            if (category === 'video' || category === 'audio') {
                await ensureMediaPlayerLoaded();
                if (typeof global.openMediaPlayerByPath === 'function') {
                    await global.openMediaPlayerByPath(fullPath);
                    return 'media';
                }
            } else if (category === 'photo') {
                await ensureImageViewerLoaded();
                if (global.ZevImageViewer && typeof global.ZevImageViewer.openImageViewerByPath === 'function') {
                    await global.ZevImageViewer.openImageViewerByPath(fullPath);
                    return 'image';
                }
                if (typeof global.openImageViewerByPath === 'function') {
                    await global.openImageViewerByPath(fullPath);
                    return 'image';
                }
            } else if (isPdfFile(name)) {
                await ensureDocViewerLoaded();
                if (global.ZevDocViewer && typeof global.ZevDocViewer.openPdfViewerByPath === 'function') {
                    await global.ZevDocViewer.openPdfViewerByPath(fullPath);
                    return 'pdf';
                }
            } else if (isTextOrCodeFile(name)) {
                await ensureDocViewerLoaded();
                if (global.ZevDocViewer && typeof global.ZevDocViewer.openTextViewerByPath === 'function') {
                    await global.ZevDocViewer.openTextViewerByPath(fullPath);
                    return 'text';
                }
            }
        } catch (err) {
            showToast('Unable to preview "' + name + '": ' + (err && err.message ? err.message : String(err)), 'error');
            return 'error';
        }

        // Unsupported preview type -> download fallback
        if (typeof onDownloadFallback === 'function') {
            onDownloadFallback(fullPath, name);
            return 'download';
        }
        const blob = await getDecryptedFileBlob(fullPath);
        triggerDownload(blob, name);
        return 'download';
    }

    async function openNewNoteDialog() {
        if (!activeSession || activeSession.isReadOnly) {
            showToast('NTFS containers are read-only in the browser.', 'warn');
            return;
        }
        try {
            await ensureDocViewerLoaded();
            if (global.ZevDocViewer && typeof global.ZevDocViewer.createNewTextFile === 'function') {
                await global.ZevDocViewer.createNewTextFile();
            } else {
                showToast('Note editor is unavailable.', 'error');
            }
        } catch (err) {
            showToast('Unable to open note editor: ' + (err && err.message ? err.message : String(err)), 'error');
        }
    }

    function hideModalEl(id) {
        if (typeof document === 'undefined') return;
        const node = document.getElementById(id);
        if (!node) return;
        node.classList.add('d-none');
        node.style.display = 'none';
    }

    function closeAllViewersAndCleanup() {
        if (typeof global.closeMediaPlayer === 'function') {
            try { global.closeMediaPlayer(); } catch (_) {}
        }
        if (global.ZevImageViewer && typeof global.ZevImageViewer.closeImageViewer === 'function') {
            try { global.ZevImageViewer.closeImageViewer(); } catch (_) {}
        } else if (typeof global.closeImageViewer === 'function') {
            try { global.closeImageViewer(); } catch (_) {}
        }
        if (global.ZevDocViewer && typeof global.ZevDocViewer.closeTextViewer === 'function') {
            try { global.ZevDocViewer.closeTextViewer(); } catch (_) {}
        }

        hideModalEl('vault-media-modal');
        hideModalEl('vault-image-modal');
        hideModalEl('vault-text-modal');

        activeSession = null;
        currentDir = '/';
        global.currentDecryptedFileList = [];
        global.currentMediaPlaylist = [];
        global.currentImagePlaylist = [];
        global.currentDecryptedZip = null;
        global.ZEV_READONLY_SESSION = false;

        if (global.ZevExplorerCore && typeof global.ZevExplorerCore.setPreviewableSiblings === 'function') {
            global.ZevExplorerCore.setPreviewableSiblings([], null);
        }

        revokeAllTrackedBlobUrls();
    }

    // Wire globals expected by lazy-loaded ZevSafe viewers
    if (global) {
        global.getFileCategory = getFileCategory;
        global.getMediaCategory = getMediaCategory;
        global.getMediaMimeType = getMediaMimeType;
        global.isTextOrCodeFile = isTextOrCodeFile;
        global.isPdfFile = isPdfFile;
        global.isMarkdownFile = isMarkdownFile;
        global.renderSafeMarkdown = renderSafeMarkdown;
        global.formatBytes = formatBytes;
        global.sanitizeFilenamePart = sanitizeFilenamePart;
        global.createTrackedBlobUrl = createTrackedBlobUrl;
        global.revokeTrackedBlobUrl = revokeTrackedBlobUrl;
        global.revokeAllTrackedBlobUrls = revokeAllTrackedBlobUrls;
        global.triggerDownload = triggerDownload;
        global.showToast = showToast;
        global.getDecryptedFileBlob = getDecryptedFileBlob;
        global.onZevSaveEditedFile = handleSaveEditedFile;
        global.onZevCreateNewFile = handleCreateNewFile;
        global.ZEV_READONLY_SESSION = false;
        global.currentDecryptedFileList = [];
        global.currentMediaPlaylist = [];
        global.currentImagePlaylist = [];
        global.currentDecryptedZip = null;
    }

    return {
        ASSET_BASE: ASSET_BASE,
        getFileCategory: getFileCategory,
        getMediaCategory: getMediaCategory,
        getMediaMimeType: getMediaMimeType,
        isTextOrCodeFile: isTextOrCodeFile,
        isPdfFile: isPdfFile,
        isMarkdownFile: isMarkdownFile,
        isPreviewableFile: isPreviewableFile,
        renderSafeMarkdown: renderSafeMarkdown,
        formatBytes: formatBytes,
        sanitizeFilenamePart: sanitizeFilenamePart,
        createTrackedBlobUrl: createTrackedBlobUrl,
        revokeTrackedBlobUrl: revokeTrackedBlobUrl,
        revokeAllTrackedBlobUrls: revokeAllTrackedBlobUrls,
        showToast: showToast,
        ensureMediaCssLoaded: ensureMediaCssLoaded,
        ensureMediaPlayerLoaded: ensureMediaPlayerLoaded,
        ensureImageViewerLoaded: ensureImageViewerLoaded,
        ensureDocViewerLoaded: ensureDocViewerLoaded,
        getDecryptedFileBlob: getDecryptedFileBlob,
        setCallbacks: setCallbacks,
        syncSessionContext: syncSessionContext,
        openEntry: openEntry,
        openNewNoteDialog: openNewNoteDialog,
        closeAllViewersAndCleanup: closeAllViewersAndCleanup
    };
}));
