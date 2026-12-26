/**
 * ZevSafe Modular In-Vault Document & PDF Viewer
 * js/document-viewer.js
 *
 * Dedicated in-browser text/code editor, note creator, and PDF document previewer.
 * Lazy-loaded strictly on demand when user clicks on a document or PDF in Decrypted Vault Explorer.
 * Zero external network calls. Bounded memory (< 5 MB text preview).
 * 100% Client-Side.
 */
(function(global) {
    'use strict';

    let currentTextBlob = null;
    let currentTextFilename = '';
    let currentTextContent = '';
    let isTextWordWrapped = false;
    let currentEditingPath = '';
    let currentViewingPath = '';
    let isEditingText = false;
    let hasUnsavedChanges = false;
    let currentPdfBlobUrl = null;
    let isCurrentPdf = false;
    let isHtmlMode = false;
    let htmlViewMode = 'code'; // 'code' | 'preview' | 'split'
    let htmlAllowJs = false;
    let _htmlPreviewTimer = null;
    let _isInitialized = false;
    let _textEditorLoadingPromise = null;

    const HTML_PREVIEW_DEBOUNCE_MS = 250;

    function isHtmlFile(filename) {
        return /\.html?$/i.test(String(filename || '').trim());
    }

    function buildSandboxedHtml(rawHtml, allowJs) {
        const scriptPolicy = allowJs ? "script-src 'unsafe-inline';" : "script-src 'none';";
        const csp = `default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; ${scriptPolicy} connect-src 'none'; form-action 'none'; base-uri 'none';`;
        const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
        const source = String(rawHtml == null ? '' : rawHtml);

        if (/<head(\s[^>]*)?>/i.test(source)) {
            return source.replace(/<head(\s[^>]*)?>/i, (match) => `${match}${cspMeta}`);
        }
        if (/<!doctype\s+html[^>]*>/i.test(source)) {
            return source.replace(/<!doctype\s+html[^>]*>/i, (match) => `${match}<head>${cspMeta}</head>`);
        }
        return `<!DOCTYPE html><html><head>${cspMeta}</head><body>${source}</body></html>`;
    }

    function getActiveHtmlSource() {
        const textareaEl = document.getElementById('text-code-textarea');
        const codeEl = document.getElementById('text-code-content');
        if (isEditingText && textareaEl) {
            return textareaEl.value;
        }
        if (textareaEl && textareaEl.style.display !== 'none' && !textareaEl.classList.contains('d-none')) {
            return textareaEl.value;
        }
        if (typeof currentTextContent === 'string' && currentTextContent.length > 0) {
            return currentTextContent;
        }
        return codeEl ? (codeEl.textContent || '') : '';
    }

    function updateHtmlStatusUI() {
        const jsBtn = document.getElementById('btn-html-toggle-js');
        const statusEl = document.getElementById('html-preview-status');
        if (jsBtn) {
            jsBtn.textContent = htmlAllowJs ? '⚠️ JS: On' : '🛡️ JS: Off';
            jsBtn.setAttribute('aria-pressed', htmlAllowJs ? 'true' : 'false');
            jsBtn.classList.toggle('is-js-enabled', htmlAllowJs);
        }
        if (statusEl) {
            statusEl.textContent = htmlAllowJs
                ? 'JS On (Isolated)'
                : 'Safe Preview';
            statusEl.classList.toggle('is-js-enabled', htmlAllowJs);
        }
    }

    function renderHtmlPreview(rawHtml) {
        if (!isHtmlMode) return;
        const frame = document.getElementById('html-preview-frame');
        if (!frame) return;
        const src = typeof rawHtml === 'string' ? rawHtml : getActiveHtmlSource();
        frame.setAttribute('sandbox', htmlAllowJs ? 'allow-scripts' : '');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.srcdoc = buildSandboxedHtml(src, htmlAllowJs);
        updateHtmlStatusUI();
    }

    function scheduleHtmlPreviewRefresh(rawHtml) {
        if (!isHtmlMode || (htmlViewMode !== 'preview' && htmlViewMode !== 'split')) return;
        if (_htmlPreviewTimer) {
            clearTimeout(_htmlPreviewTimer);
        }
        _htmlPreviewTimer = setTimeout(() => {
            _htmlPreviewTimer = null;
            renderHtmlPreview(rawHtml);
        }, HTML_PREVIEW_DEBOUNCE_MS);
    }

    function setHtmlViewMode(mode) {
        if (!isHtmlMode) return;
        const validMode = (mode === 'preview' || mode === 'split') ? mode : 'code';
        htmlViewMode = validMode;

        const bodyEl = document.getElementById('text-modal-body');
        const editorView = document.getElementById('text-editor-view');
        const previewPane = document.getElementById('html-preview-pane');
        const btnCode = document.getElementById('btn-html-mode-code');
        const btnPreview = document.getElementById('btn-html-mode-preview');
        const btnSplit = document.getElementById('btn-html-mode-split');

        if (btnCode) {
            btnCode.classList.toggle('is-active', validMode === 'code');
            btnCode.setAttribute('aria-pressed', validMode === 'code' ? 'true' : 'false');
        }
        if (btnPreview) {
            btnPreview.classList.toggle('is-active', validMode === 'preview');
            btnPreview.setAttribute('aria-pressed', validMode === 'preview' ? 'true' : 'false');
        }
        if (btnSplit) {
            btnSplit.classList.toggle('is-active', validMode === 'split');
            btnSplit.setAttribute('aria-pressed', validMode === 'split' ? 'true' : 'false');
        }

        if (bodyEl) {
            bodyEl.classList.toggle('is-html-split', validMode === 'split');
        }

        if (validMode === 'code') {
            if (editorView) { editorView.classList.remove('d-none'); editorView.style.display = 'flex'; }
            if (previewPane) { previewPane.classList.add('d-none'); previewPane.style.display = 'none'; }
        } else if (validMode === 'preview') {
            if (editorView) { editorView.classList.add('d-none'); editorView.style.display = 'none'; }
            if (previewPane) { previewPane.classList.remove('d-none'); previewPane.style.display = 'flex'; }
            renderHtmlPreview();
        } else {
            if (editorView) { editorView.classList.remove('d-none'); editorView.style.display = 'flex'; }
            if (previewPane) { previewPane.classList.remove('d-none'); previewPane.style.display = 'flex'; }
            renderHtmlPreview();
        }
    }

    function toggleHtmlJsExecution() {
        if (!isHtmlMode) return;
        htmlAllowJs = !htmlAllowJs;
        updateHtmlStatusUI();
        if (htmlViewMode === 'preview' || htmlViewMode === 'split') {
            renderHtmlPreview();
        }
    }

    function clearHtmlPreview() {
        if (_htmlPreviewTimer) {
            clearTimeout(_htmlPreviewTimer);
            _htmlPreviewTimer = null;
        }
        isHtmlMode = false;
        htmlViewMode = 'code';
        htmlAllowJs = false;

        const controls = document.getElementById('html-preview-controls');
        const bodyEl = document.getElementById('text-modal-body');
        const previewPane = document.getElementById('html-preview-pane');
        const frame = document.getElementById('html-preview-frame');
        const btnCode = document.getElementById('btn-html-mode-code');
        const btnPreview = document.getElementById('btn-html-mode-preview');
        const btnSplit = document.getElementById('btn-html-mode-split');

        if (controls) { controls.classList.add('d-none'); controls.style.display = 'none'; }
        if (bodyEl) bodyEl.classList.remove('is-html-split');
        if (previewPane) { previewPane.classList.add('d-none'); previewPane.style.display = 'none'; }
        if (frame) {
            frame.setAttribute('sandbox', '');
            frame.srcdoc = '';
        }
        if (btnCode) { btnCode.classList.add('is-active'); btnCode.setAttribute('aria-pressed', 'true'); }
        if (btnPreview) { btnPreview.classList.remove('is-active'); btnPreview.setAttribute('aria-pressed', 'false'); }
        if (btnSplit) { btnSplit.classList.remove('is-active'); btnSplit.setAttribute('aria-pressed', 'false'); }
        updateHtmlStatusUI();
    }

    // Lazy-load js/text-editor.js only when user clicks ✏️ Edit
    function ensureTextEditorLoaded() {
        if (typeof global.ZevTextEditor !== 'undefined' && global.ZevTextEditor.isLoaded()) {
            return Promise.resolve();
        }
        if (_textEditorLoadingPromise) return _textEditorLoadingPromise;
        _textEditorLoadingPromise = new Promise((resolve, reject) => {
            const script  = document.createElement('script');
            const base    = (typeof global.ZEV_ASSET_BASE === 'string' && global.ZEV_ASSET_BASE)
                ? global.ZEV_ASSET_BASE.replace(/\/?$/, '/')
                : './';
            script.src    = base + 'js/text-editor.js';
            script.async  = true;
            script.onload = () => {
                if (global.ZevTextEditor && typeof global.ZevTextEditor.initUI === 'function') {
                    global.ZevTextEditor.initUI();
                }
                resolve();
            };
            script.onerror = () => {
                _textEditorLoadingPromise = null;
                reject(new Error('Failed to load text-editor.js'));
            };
            document.head.appendChild(script);
        });
        return _textEditorLoadingPromise;
    }

    // Mutators called by text-editor.js to sync state back
    function setTextContent(newText, newBlob) {
        currentTextContent = newText;
        if (newBlob) currentTextBlob = newBlob;
    }

    function setEditingState(editing) {
        isEditingText = editing;
    }

    function getDecryptedFileList() {
        return global.currentDecryptedFileList || [];
    }

    function getV3Vault() {
        return global.currentV3Vault || null;
    }

    function getDecryptedZip() {
        return global.currentDecryptedZip || null;
    }

    function formatBytes(bytes) {
        if (typeof global.formatBytes === 'function') {
            return global.formatBytes(bytes);
        }
        if (!bytes || bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    function showToast(msg, type = 'info') {
        if (typeof global.showToast === 'function') {
            global.showToast(msg, type);
        } else {
            console.log(`[ZevSafe Toast] [${type}] ${msg}`);
        }
    }

    function createTrackedBlobUrl(blob) {
        if (typeof global.createTrackedBlobUrl === 'function') {
            return global.createTrackedBlobUrl(blob);
        }
        return URL.createObjectURL(blob);
    }

    function revokeTrackedBlobUrl(url) {
        if (typeof global.revokeTrackedBlobUrl === 'function') {
            global.revokeTrackedBlobUrl(url);
        } else if (url && url.startsWith('blob:')) {
            try { URL.revokeObjectURL(url); } catch (_) {}
        }
    }

    function sanitizeFilenamePart(value, fallback = 'document') {
        if (typeof global.sanitizeFilenamePart === 'function') {
            return global.sanitizeFilenamePart(value, fallback);
        }
        if (!value || typeof value !== 'string') return fallback;
        const sanitized = value.replace(/[/\\?%*:|"<>]/g, '_').trim();
        return sanitized || fallback;
    }

    function triggerDownload(blob, filename) {
        if (typeof global.triggerDownload === 'function') {
            return global.triggerDownload(blob, filename);
        }
        const a = document.createElement('a');
        const url = URL.createObjectURL(blob);
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        }, 150);
    }

    function renderSafeMarkdown(md) {
        if (typeof global.renderSafeMarkdown === 'function') {
            return global.renderSafeMarkdown(md);
        }
        return (md || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function getSiblingNavInfo() {
        const core = global.ZevExplorerCore;
        if (!core || typeof core.getPreviewableSiblings !== 'function') {
            return { items: [], opener: null, index: -1 };
        }
        const data = core.getPreviewableSiblings();
        const items = data && Array.isArray(data.items) ? data.items : [];
        const opener = data && typeof data.opener === 'function' ? data.opener : null;
        const activePath = currentViewingPath || currentEditingPath;
        const index = activePath ? items.findIndex(item => item && item.path === activePath) : -1;
        return { items, opener, index };
    }

    function updateTextSiblingNav() {
        const prevBtn = document.getElementById('btn-text-prev');
        const nextBtn = document.getElementById('btn-text-next');
        const counterEl = document.getElementById('text-modal-counter');
        const { items, index } = getSiblingNavInfo();
        const showNav = items.length > 1 && index >= 0;

        if (prevBtn) {
            prevBtn.classList.toggle('d-none', !showNav);
            prevBtn.style.display = showNav ? 'inline-flex' : 'none';
            prevBtn.disabled = !showNav || index <= 0;
        }
        if (nextBtn) {
            nextBtn.classList.toggle('d-none', !showNav);
            nextBtn.style.display = showNav ? 'inline-flex' : 'none';
            nextBtn.disabled = !showNav || index >= items.length - 1;
        }
        if (counterEl) {
            counterEl.classList.toggle('d-none', !showNav);
            counterEl.style.display = showNav ? 'inline-flex' : 'none';
            counterEl.textContent = showNav ? `${index + 1} / ${items.length}` : '';
        }
    }

    function navigateTextSibling(delta) {
        const step = delta < 0 ? -1 : (delta > 0 ? 1 : 0);
        if (step === 0) return false;
        const { items, opener, index } = getSiblingNavInfo();
        if (items.length <= 1 || index < 0) return false;
        const targetIndex = index + step;
        if (targetIndex < 0 || targetIndex >= items.length) return false;
        const target = items[targetIndex];
        if (!target || typeof target.path !== 'string') return false;

        if (closeTextViewer() === false) {
            return false;
        }
        if (opener) {
            opener(target.path);
        } else {
            openTextViewerByPath(target.path);
        }
        return true;
    }

    /**
     * Opens and displays a decrypted text or source code file with line numbers and editing.
     * @param {string} filePath - Path within vault
     */
    async function openTextViewerByPath(filePath) {
        const fileList = getDecryptedFileList();
        const fileItem = fileList.find(f => f.path === filePath);
        if (!fileItem) return;

        const modal = document.getElementById('vault-text-modal');
        const title = document.getElementById('text-modal-title');
        const badge = document.getElementById('text-modal-badge');
        const meta = document.getElementById('text-modal-meta');
        const codeEl = document.getElementById('text-code-content');
        const textareaEl = document.getElementById('text-code-textarea');
        const linesEl = document.getElementById('text-line-numbers');
        const loader = document.getElementById('text-loading-indicator');
        const editorView = document.getElementById('text-editor-view');
        const pdfFrame = document.getElementById('pdf-preview-frame');
        const wrapBtn = document.getElementById('btn-text-wrap');
        const copyBtn = document.getElementById('btn-text-copy');
        const openTabBtn = document.getElementById('btn-text-open-tab');
        const editBtn = document.getElementById('btn-text-edit');
        const saveBtn = document.getElementById('btn-text-save-changes');

        if (!modal) return;
        modal.classList.remove('d-none');
        modal.style.display = 'flex';

        currentEditingPath = filePath;
        currentViewingPath = filePath;
        isCurrentPdf = false;
        isEditingText = false;
        hasUnsavedChanges = false;
        updateTextSiblingNav();
        if (global.ZevTextEditor && typeof global.ZevTextEditor.setUnsavedChanges === 'function') {
            global.ZevTextEditor.setUnsavedChanges(false);
        }
        if (global.ZevTextEditor && typeof global.ZevTextEditor.setEditingState === 'function') {
            global.ZevTextEditor.setEditingState(false);
        }

        const ext = (fileItem.name || '').split('.').pop().toUpperCase();
        if (badge) badge.textContent = `📄 ${ext || 'TXT'}`;
        if (title) title.textContent = fileItem.name;
        if (meta) meta.textContent = `Loading · ${formatBytes(fileItem.size)}`;

        if (wrapBtn) { wrapBtn.classList.remove('d-none'); wrapBtn.style.display = 'inline-flex'; }
        if (copyBtn) { copyBtn.classList.remove('d-none'); copyBtn.style.display = 'inline-flex'; }
        if (openTabBtn) { openTabBtn.classList.add('d-none'); openTabBtn.style.display = 'none'; }
        if (editBtn) {
            if (global.ZEV_READONLY_SESSION === true) {
                editBtn.classList.add('d-none');
                editBtn.style.display = 'none';
            } else {
                editBtn.classList.remove('d-none');
                editBtn.style.display = 'inline-flex';
                editBtn.textContent = '✏️ Edit';
            }
        }
        if (saveBtn) { saveBtn.classList.add('d-none'); saveBtn.style.display = 'none'; }
        clearHtmlPreview();

        if (loader) { loader.classList.remove('d-none'); loader.style.display = 'flex'; }
        if (editorView) { editorView.classList.add('d-none'); editorView.style.display = 'none'; }
        if (pdfFrame) {
            pdfFrame.classList.add('d-none');
            pdfFrame.style.display = 'none';
            pdfFrame.src = 'about:blank';
        }
        if (codeEl) {
            codeEl.textContent = '';
            codeEl.classList.remove('d-none');
            codeEl.style.display = 'block';
        }
        if (textareaEl) {
            textareaEl.value = '';
            textareaEl.classList.add('d-none');
            textareaEl.style.display = 'none';
        }
        if (linesEl) linesEl.innerHTML = '';

        try {
            if (typeof global.getDecryptedFileBlob !== 'function') {
                throw new Error('Vault decryption runtime not ready.');
            }
            const blob = await global.getDecryptedFileBlob(filePath);
            currentTextBlob = blob;
            currentTextFilename = fileItem.name;

            // Bounded memory protection: limit live text preview and in-browser editing to 5 MB
            if (blob.size > 5 * 1024 * 1024) {
                currentTextContent = '⚠️ This document is larger than 5 MB. Please download the file to inspect complete contents.';
                if (editBtn) { editBtn.classList.add('d-none'); editBtn.style.display = 'none'; }
            } else {
                currentTextContent = await blob.text();
            }

            const lines = currentTextContent.split('\n');
            const lineCount = lines.length;

            if (meta) meta.textContent = `${lineCount} lines · ${formatBytes(blob.size)}${fileItem.isEdited ? ' · (Edited)' : ''}`;
            if (codeEl) {
                codeEl.textContent = currentTextContent;
                codeEl.className = `text-code-content ${isTextWordWrapped ? 'is-wrapped' : ''}`;
            }
            if (textareaEl) {
                textareaEl.value = currentTextContent;
                textareaEl.className = `text-code-content text-code-textarea ${isTextWordWrapped ? 'is-wrapped' : ''}`;
            }
            if (linesEl) {
                linesEl.textContent = Array.from({ length: Math.max(1, lineCount) }, (_, i) => i + 1).join('\n');
            }

            const btnMd = document.getElementById('btn-text-markdown');
            const mdBody = document.getElementById('markdown-preview-body');
            const isMd = (fileItem.name || '').toLowerCase().endsWith('.md') || (fileItem.name || '').toLowerCase().endsWith('.markdown');
            if (btnMd) {
                if (isMd) {
                    btnMd.classList.remove('d-none');
                    btnMd.style.display = 'inline-flex';
                } else {
                    btnMd.classList.add('d-none');
                    btnMd.style.display = 'none';
                }
                btnMd.onclick = () => {
                    if (!mdBody || !editorView) return;
                    const isMdHidden = mdBody.style.display === 'none' || mdBody.classList.contains('d-none');
                    if (isMdHidden) {
                        const currentText = textareaEl && textareaEl.style.display !== 'none' ? textareaEl.value : (codeEl?.textContent || '');
                        mdBody.innerHTML = renderSafeMarkdown(currentText);
                        mdBody.classList.remove('d-none');
                        mdBody.style.display = 'block';
                        editorView.classList.add('d-none');
                        editorView.style.display = 'none';
                        btnMd.textContent = '👁️ Raw View';
                    } else {
                        mdBody.classList.add('d-none');
                        mdBody.style.display = 'none';
                        editorView.classList.remove('d-none');
                        editorView.style.display = 'flex';
                        btnMd.textContent = '📖 Markdown';
                    }
                };
            }
            if (mdBody) {
                mdBody.classList.add('d-none');
                mdBody.style.display = 'none';
                mdBody.innerHTML = '';
            }

            if (loader) { loader.classList.add('d-none'); loader.style.display = 'none'; }
            if (editorView) { editorView.classList.remove('d-none'); editorView.style.display = 'flex'; }

            const htmlControls = document.getElementById('html-preview-controls');
            const isHtml = isHtmlFile(fileItem.name) && blob.size <= 5 * 1024 * 1024;
            if (isHtml) {
                isHtmlMode = true;
                htmlViewMode = 'code';
                htmlAllowJs = false;
                if (badge) badge.textContent = '🌐 HTML';
                if (htmlControls) {
                    htmlControls.classList.remove('d-none');
                    htmlControls.style.display = 'inline-flex';
                }
                updateHtmlStatusUI();
                setHtmlViewMode('code');
            }
        } catch (err) {
            console.error('[Text Viewer Error]', err);
            if (loader) { loader.classList.add('d-none'); loader.style.display = 'none'; }
            showToast(`Failed to extract text document: ${err.message}`, 'error');
        }
    }

    /**
     * Opens and renders decrypted PDF document in-browser using tracked blob URL.
     * @param {string} filePath - Vault file path
     */
    async function openPdfViewerByPath(filePath) {
        const fileList = getDecryptedFileList();
        const fileItem = fileList.find(f => f.path === filePath);
        if (!fileItem) return;

        const modal = document.getElementById('vault-text-modal');
        const title = document.getElementById('text-modal-title');
        const badge = document.getElementById('text-modal-badge');
        const meta = document.getElementById('text-modal-meta');
        const loader = document.getElementById('text-loading-indicator');
        const editorView = document.getElementById('text-editor-view');
        const pdfFrame = document.getElementById('pdf-preview-frame');
        const wrapBtn = document.getElementById('btn-text-wrap');
        const copyBtn = document.getElementById('btn-text-copy');
        const openTabBtn = document.getElementById('btn-text-open-tab');
        const editBtn = document.getElementById('btn-text-edit');
        const saveBtn = document.getElementById('btn-text-save-changes');

        if (!modal) return;
        modal.classList.remove('d-none');
        modal.style.display = 'flex';

        currentEditingPath = '';
        currentViewingPath = filePath;
        isCurrentPdf = true;
        isEditingText = false;
        hasUnsavedChanges = false;
        updateTextSiblingNav();
        if (global.ZevTextEditor && typeof global.ZevTextEditor.setUnsavedChanges === 'function') {
            global.ZevTextEditor.setUnsavedChanges(false);
        }
        if (global.ZevTextEditor && typeof global.ZevTextEditor.setEditingState === 'function') {
            global.ZevTextEditor.setEditingState(false);
        }

        if (badge) badge.textContent = '📄 PDF';
        if (title) title.textContent = fileItem.name;
        if (meta) meta.textContent = `Loading · ${formatBytes(fileItem.size)}`;

        if (wrapBtn) { wrapBtn.classList.add('d-none'); wrapBtn.style.display = 'none'; }
        if (copyBtn) { copyBtn.classList.add('d-none'); copyBtn.style.display = 'none'; }
        if (editBtn) { editBtn.classList.add('d-none'); editBtn.style.display = 'none'; }
        if (saveBtn) { saveBtn.classList.add('d-none'); saveBtn.style.display = 'none'; }
        if (openTabBtn) { openTabBtn.classList.remove('d-none'); openTabBtn.style.display = 'inline-flex'; }

        const btnMd = document.getElementById('btn-text-markdown');
        const mdBody = document.getElementById('markdown-preview-body');
        if (btnMd) { btnMd.classList.add('d-none'); btnMd.style.display = 'none'; }
        if (mdBody) { mdBody.classList.add('d-none'); mdBody.style.display = 'none'; mdBody.innerHTML = ''; }
        clearHtmlPreview();

        if (loader) { loader.classList.remove('d-none'); loader.style.display = 'flex'; }
        if (editorView) { editorView.classList.add('d-none'); editorView.style.display = 'none'; }
        if (pdfFrame) {
            pdfFrame.classList.add('d-none');
            pdfFrame.style.display = 'none';
            pdfFrame.src = 'about:blank';
        }

        try {
            if (typeof global.getDecryptedFileBlob !== 'function') {
                throw new Error('Vault decryption runtime not ready.');
            }
            const rawBlob = await global.getDecryptedFileBlob(filePath);
            const pdfBlob = new Blob([rawBlob], { type: 'application/pdf' });
            currentTextBlob = pdfBlob;
            currentTextFilename = fileItem.name;

            if (currentPdfBlobUrl) {
                revokeTrackedBlobUrl(currentPdfBlobUrl);
                currentPdfBlobUrl = null;
            }

            currentPdfBlobUrl = createTrackedBlobUrl(pdfBlob);

            if (meta) meta.textContent = `PDF Document · ${formatBytes(pdfBlob.size)}`;
            if (loader) { loader.classList.add('d-none'); loader.style.display = 'none'; }

            if (pdfFrame) {
                pdfFrame.classList.remove('d-none');
                pdfFrame.style.display = 'block';
                pdfFrame.src = currentPdfBlobUrl;
            }
        } catch (err) {
            console.error('[PDF Viewer Error]', err);
            if (loader) { loader.classList.add('d-none'); loader.style.display = 'none'; }
            showToast(`Failed to extract PDF document: ${err.message}`, 'error');
        }
    }

    function closeTextViewer() {
        const dirty = hasUnsavedChanges || Boolean(global.ZevTextEditor?.getState()?.hasUnsavedChanges);
        if (dirty) {
            const shouldDiscard = typeof confirm === 'function'
                ? confirm('You have unsaved changes in this document. Discard them?')
                : (typeof window !== 'undefined' && typeof window.confirm === 'function'
                    ? window.confirm('You have unsaved changes in this document. Discard them?')
                    : true);
            if (!shouldDiscard) {
                return false;
            }
        }

        const modal = document.getElementById('vault-text-modal');
        const loader = document.getElementById('text-loading-indicator');
        const codeEl = document.getElementById('text-code-content');
        const textareaEl = document.getElementById('text-code-textarea');
        const linesEl = document.getElementById('text-line-numbers');
        const pdfFrame = document.getElementById('pdf-preview-frame');
        const editBtn = document.getElementById('btn-text-edit');
        const saveBtn = document.getElementById('btn-text-save-changes');

        if (modal) {
            modal.classList.add('d-none');
            modal.style.display = 'none';
        }
        if (loader) { loader.classList.add('d-none'); loader.style.display = 'none'; }
        if (codeEl) {
            codeEl.textContent = '';
            codeEl.classList.remove('d-none');
            codeEl.style.display = 'block';
        }
        if (textareaEl) {
            textareaEl.value = '';
            textareaEl.classList.add('d-none');
            textareaEl.style.display = 'none';
        }
        if (linesEl) linesEl.textContent = '';
        if (pdfFrame) {
            pdfFrame.src = 'about:blank';
            pdfFrame.classList.add('d-none');
            pdfFrame.style.display = 'none';
        }
        const openTabBtn = document.getElementById('btn-text-open-tab');
        if (openTabBtn) {
            openTabBtn.classList.add('d-none');
            openTabBtn.style.display = 'none';
        }
        const mdBody = document.getElementById('markdown-preview-body');
        if (mdBody) {
            mdBody.classList.add('d-none');
            mdBody.style.display = 'none';
            mdBody.innerHTML = '';
        }
        const btnMd = document.getElementById('btn-text-markdown');
        if (btnMd) {
            btnMd.classList.add('d-none');
            btnMd.style.display = 'none';
            btnMd.textContent = '📖 Markdown';
        }
        const editorView = document.getElementById('text-editor-view');
        if (editorView) {
            editorView.classList.remove('d-none');
            editorView.style.display = 'flex';
        }

        if (editBtn) {
            editBtn.textContent = '✏️ Edit';
            editBtn.style.display = 'inline-flex';
        }
        if (saveBtn) saveBtn.style.display = 'none';
        clearHtmlPreview();

        if (global.ZevExplorerCore && typeof global.ZevExplorerCore.closeActionMenu === 'function') {
            global.ZevExplorerCore.closeActionMenu(false);
        }
        if (currentPdfBlobUrl) {
            revokeTrackedBlobUrl(currentPdfBlobUrl);
            currentPdfBlobUrl = null;
        }
        currentTextBlob = null;
        currentTextFilename = '';
        currentTextContent = '';
        currentEditingPath = '';
        currentViewingPath = '';
        isCurrentPdf = false;
        isEditingText = false;
        hasUnsavedChanges = false;
        updateTextSiblingNav();
        if (global.ZevTextEditor && typeof global.ZevTextEditor.setUnsavedChanges === 'function') {
            global.ZevTextEditor.setUnsavedChanges(false);
        }
        if (global.ZevTextEditor && typeof global.ZevTextEditor.setEditingState === 'function') {
            global.ZevTextEditor.setEditingState(false);
        }
        return true;
    }

    async function copyTextToClipboard() {
        if (!currentTextContent) return;
        const btn = document.getElementById('btn-text-copy');
        const orig = btn ? btn.innerHTML : '📋 Copy';
        try {
            await navigator.clipboard.writeText(currentTextContent);
            if (btn) {
                btn.innerHTML = '✅ Copied!';
                setTimeout(() => { btn.innerHTML = orig; }, 2000);
            }
            showToast('Document copied to clipboard!', 'success');
        } catch (err) {
            console.error('[Copy Error]', err);
            showToast('Failed to copy to clipboard', 'error');
        }
    }

    function toggleTextWrap() {
        isTextWordWrapped = !isTextWordWrapped;
        const codeEl = document.getElementById('text-code-content');
        const textareaEl = document.getElementById('text-code-textarea');
        const btn = document.getElementById('btn-text-wrap');
        if (codeEl) {
            if (isTextWordWrapped) codeEl.classList.add('is-wrapped');
            else codeEl.classList.remove('is-wrapped');
        }
        if (textareaEl) {
            if (isTextWordWrapped) textareaEl.classList.add('is-wrapped');
            else textareaEl.classList.remove('is-wrapped');
        }
        if (btn) {
            btn.textContent = isTextWordWrapped ? '↔️ Unwrap' : '↩️ Wrap';
        }
    }

    function initDocumentViewerUI() {
        if (_isInitialized) return;
        _isInitialized = true;

        const textModal = document.getElementById('vault-text-modal');
        const closeTextBtn = document.getElementById('btn-close-text-modal');
        const textWrapBtn = document.getElementById('btn-text-wrap');
        const textCopyBtn = document.getElementById('btn-text-copy');
        const textDlBtn = document.getElementById('btn-text-download');
        const textOpenTabBtn = document.getElementById('btn-text-open-tab');
        const textEditBtn = document.getElementById('btn-text-edit');
        const textSaveBtn = document.getElementById('btn-text-save-changes');
        const htmlCodeBtn = document.getElementById('btn-html-mode-code');
        const htmlPreviewBtn = document.getElementById('btn-html-mode-preview');
        const htmlSplitBtn = document.getElementById('btn-html-mode-split');
        const htmlJsBtn = document.getElementById('btn-html-toggle-js');
        const textMoreBtn = document.getElementById('btn-text-more');
        const prevBtn = document.getElementById('btn-text-prev');
        const nextBtn = document.getElementById('btn-text-next');
        const textareaEl = document.getElementById('text-code-textarea');

        function downloadCurrentDocument() {
            if (currentTextBlob && currentTextFilename) {
                const safeName = currentTextFilename || (typeof sanitizeFilenamePart === 'function' ? sanitizeFilenamePart(currentTextFilename, 'document') : 'document.txt');
                triggerDownload(currentTextBlob, safeName);
                showToast(`Saved "${currentTextFilename}"`, 'success');
            }
        }

        function openCurrentPdfInNewTab() {
            if (currentPdfBlobUrl) {
                window.open(currentPdfBlobUrl, '_blank', 'noopener,noreferrer');
            }
        }

        function toggleMarkdownFromMenu() {
            const btnMd = document.getElementById('btn-text-markdown');
            if (btnMd && typeof btnMd.onclick === 'function') {
                btnMd.onclick();
            }
        }

        htmlCodeBtn?.addEventListener('click', () => setHtmlViewMode('code'));
        htmlPreviewBtn?.addEventListener('click', () => setHtmlViewMode('preview'));
        htmlSplitBtn?.addEventListener('click', () => setHtmlViewMode('split'));
        htmlJsBtn?.addEventListener('click', toggleHtmlJsExecution);
        prevBtn?.addEventListener('click', () => navigateTextSibling(-1));
        nextBtn?.addEventListener('click', () => navigateTextSibling(1));

        textMoreBtn?.addEventListener('click', () => {
            if (!global.ZevExplorerCore || typeof global.ZevExplorerCore.showActionMenu !== 'function') return;
            const isMd = !isCurrentPdf && /\.(md|markdown)$/i.test(currentTextFilename || '');
            const mdBody = document.getElementById('markdown-preview-body');
            const isMdOpen = Boolean(mdBody && mdBody.style.display !== 'none' && !mdBody.classList.contains('d-none'));
            const items = [
                { label: 'Download', icon: '⬇️', disabled: !currentTextBlob, onClick: downloadCurrentDocument }
            ];
            if (isCurrentPdf) {
                items.push({ label: 'New Tab', icon: '↗️', disabled: !currentPdfBlobUrl, onClick: openCurrentPdfInNewTab });
            } else {
                items.push({ label: 'Copy', icon: '📋', disabled: !currentTextContent, onClick: copyTextToClipboard });
                items.push({ label: isTextWordWrapped ? 'Unwrap' : 'Wrap', icon: '↩️', onClick: toggleTextWrap });
                if (isMd) {
                    items.push({ label: isMdOpen ? 'Raw View' : 'Markdown', icon: '📖', onClick: toggleMarkdownFromMenu });
                }
                if (isHtmlMode) {
                    items.push({ label: 'Code', icon: '</>', onClick: () => setHtmlViewMode('code') });
                    items.push({ label: 'Preview', icon: '👁️', onClick: () => setHtmlViewMode('preview') });
                    items.push({ label: 'Split', icon: '◫', onClick: () => setHtmlViewMode('split') });
                    items.push({
                        label: htmlAllowJs ? 'JS: On' : 'JS: Off',
                        icon: htmlAllowJs ? '⚠️' : '🛡️',
                        onClick: toggleHtmlJsExecution
                    });
                }
            }
            global.ZevExplorerCore.showActionMenu(textMoreBtn, items, 'Actions');
        });

        document.addEventListener('keydown', (e) => {
            if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
            const activeModal = document.getElementById('vault-text-modal');
            if (!activeModal || activeModal.classList.contains('d-none') || activeModal.style.display === 'none') return;
            const moved = navigateTextSibling(e.key === 'ArrowLeft' ? -1 : 1);
            if (moved) {
                e.preventDefault();
            }
        });

        closeTextBtn?.addEventListener('click', closeTextViewer);
        textModal?.addEventListener('click', (e) => {
            if (e.target.id === 'vault-text-modal') closeTextViewer();
        });

        // ✏️ Edit button: lazy-load text-editor.js on first click, then toggle
        textEditBtn?.addEventListener('click', async () => {
            if (global.ZEV_READONLY_SESSION === true) return;
            try {
                await ensureTextEditorLoaded();
                if (global.ZevTextEditor && typeof global.ZevTextEditor.toggleTextEditMode === 'function') {
                    global.ZevTextEditor.toggleTextEditMode();
                }
            } catch (err) {
                console.error('[DocViewer] Failed to load text editor:', err);
                showToast('Failed to load text editor.', 'error');
            }
        });

        // 💾 Save button: delegates to text-editor.js (already loaded by then)
        textSaveBtn?.addEventListener('click', async () => {
            try {
                await ensureTextEditorLoaded();
                if (global.ZevTextEditor && typeof global.ZevTextEditor.saveTextFileChanges === 'function') {
                    global.ZevTextEditor.saveTextFileChanges();
                }
            } catch (err) {
                console.error('[DocViewer] Failed to save:', err);
            }
        });

        textWrapBtn?.addEventListener('click', toggleTextWrap);
        textCopyBtn?.addEventListener('click', copyTextToClipboard);

        textOpenTabBtn?.addEventListener('click', openCurrentPdfInNewTab);

        textDlBtn?.addEventListener('click', downloadCurrentDocument);
    }

    // Public API
    const ZevDocViewer = {
        isLoaded: () => true,
        openTextViewerByPath,
        openPdfViewerByPath,
        closeTextViewer,
        // createNewTextFile delegates to text-editor.js (lazy-loaded on demand)
        createNewTextFile: async () => {
            await ensureTextEditorLoaded();
            if (global.ZevTextEditor && typeof global.ZevTextEditor.createNewTextFile === 'function') {
                return global.ZevTextEditor.createNewTextFile();
            }
        },
        copyTextToClipboard,
        toggleTextWrap,
        isHtmlFile,
        buildSandboxedHtml,
        setHtmlViewMode,
        toggleHtmlJsExecution,
        scheduleHtmlPreviewRefresh,
        clearHtmlPreview,
        navigateTextSibling,
        initUI: initDocumentViewerUI,
        // State mutators for text-editor.js callbacks
        setTextContent,
        setEditingState,
        getState: () => ({
            isEditingText,
            hasUnsavedChanges,
            currentEditingPath,
            currentTextFilename,
            currentTextContent,
            currentTextBlob,
            isTextWordWrapped,
            isHtmlMode,
            htmlViewMode,
            htmlAllowJs
        })
    };

    global.ZevDocViewer = ZevDocViewer;

    // Auto-init UI if document is loaded
    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', initDocumentViewerUI);
        } else {
            initDocumentViewerUI();
        }
    }
})(typeof window !== 'undefined' ? window : globalThis);
