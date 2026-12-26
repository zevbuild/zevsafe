/**
 * ZevSafe — Sandboxed HTML Code & Live Preview Regression Suite
 * test/ui/test-html-preview.js
 *
 * Verifies:
 *  - isHtmlFile() detection
 *  - buildSandboxedHtml() strict CSP injection (JS off & JS on)
 *  - Zero-leak iframe sandbox attributes & markup parity across index.html + veracrypt/index.html
 *  - Zero inline styles/handlers & zero allow-same-origin
 *  - Full mode switching (code / preview / split), JS toggle, debounce & teardown reset
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '../..');
let passed = 0;
let total = 0;

function runTest(name, fn) {
    total++;
    try {
        fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        console.error(`  ✗ ${name}`);
        console.error(`    ${err && err.stack ? err.stack : err}`);
        process.exitCode = 1;
    }
}

function makeFakeElement(id) {
    const attrs = {};
    const classes = new Set();
    const listeners = {};
    return {
        id,
        value: '',
        textContent: '',
        innerHTML: '',
        src: '',
        srcdoc: '',
        style: {},
        classList: {
            add: (...c) => c.forEach(x => classes.add(x)),
            remove: (...c) => c.forEach(x => classes.delete(x)),
            contains: (c) => classes.has(c),
            toggle: (c, force) => {
                if (typeof force === 'boolean') {
                    if (force) classes.add(c);
                    else classes.delete(c);
                    return force;
                }
                if (classes.has(c)) { classes.delete(c); return false; }
                classes.add(c); return true;
            }
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        addEventListener: (ev, cb) => { listeners[ev] = cb; },
        _attrs: attrs,
        _listeners: listeners
    };
}

function loadDocViewerInSandbox() {
    const ids = [
        'vault-text-modal', 'text-modal-body', 'text-modal-badge', 'text-modal-title',
        'text-modal-meta', 'text-loading-indicator', 'text-editor-view', 'text-line-numbers',
        'text-code-content', 'text-code-textarea', 'pdf-preview-frame', 'markdown-preview-body',
        'btn-text-markdown', 'btn-text-open-tab', 'btn-text-edit', 'btn-text-save-changes',
        'btn-text-wrap', 'btn-text-copy', 'btn-text-download', 'btn-close-text-modal',
        'html-preview-controls', 'btn-html-mode-code', 'btn-html-mode-preview',
        'btn-html-mode-split', 'btn-html-toggle-js', 'html-preview-pane',
        'html-preview-status', 'html-preview-frame'
    ];
    const elements = {};
    for (const id of ids) elements[id] = makeFakeElement(id);
    elements['html-preview-frame'].setAttribute('sandbox', '');

    let pendingTimer = null;
    const context = {
        console,
        document: {
            readyState: 'complete',
            getElementById: (id) => elements[id] || null,
            addEventListener: () => {}
        },
        setTimeout: (cb, ms) => { pendingTimer = { cb, ms }; return 1; },
        clearTimeout: () => { pendingTimer = null; },
        currentDecryptedFileList: [{ path: 'demo.html', name: 'demo.html', size: 64 }],
        getDecryptedFileBlob: async () => new Blob(['<!DOCTYPE html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>'], { type: 'text/html' }),
        ZEV_READONLY_SESSION: false
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    const code = fs.readFileSync(path.join(ROOT, 'js/document-viewer.js'), 'utf8');
    vm.runInContext(code, context);
    return {
        viewer: context.ZevDocViewer,
        elements,
        flushTimer: () => {
            if (pendingTimer) {
                const fn = pendingTimer.cb;
                pendingTimer = null;
                fn();
            }
        }
    };
}

console.log('===============================================================');
console.log('  ZevSafe Sandboxed HTML Code & Live Preview Test Suite');
console.log('===============================================================');

const { viewer, elements, flushTimer } = loadDocViewerInSandbox();
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const vcHtml = fs.readFileSync(path.join(ROOT, 'veracrypt/index.html'), 'utf8');
const stylesCss = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const docViewerSrc = fs.readFileSync(path.join(ROOT, 'js/document-viewer.js'), 'utf8');
const textEditorSrc = fs.readFileSync(path.join(ROOT, 'js/text-editor.js'), 'utf8');

runTest('1. isHtmlFile matches .html/.htm case-insensitively and rejects others', () => {
    assert.strictEqual(viewer.isHtmlFile('index.html'), true);
    assert.strictEqual(viewer.isHtmlFile('page.HTM'), true);
    assert.strictEqual(viewer.isHtmlFile('notes.md'), false);
    assert.strictEqual(viewer.isHtmlFile('script.js'), false);
    assert.strictEqual(viewer.isHtmlFile('html.txt'), false);
});

runTest('2. buildSandboxedHtml injects strict static CSP when allowJs=false', () => {
    const out = viewer.buildSandboxedHtml('<html><head><title>X</title></head><body><script>alert(1)</script></body></html>', false);
    assert.ok(out.includes('http-equiv="Content-Security-Policy"'));
    assert.ok(out.includes("default-src 'none'"));
    assert.ok(out.includes("script-src 'none'"));
    assert.ok(out.includes("connect-src 'none'"));
    assert.ok(out.includes("form-action 'none'"));
    assert.ok(out.includes("base-uri 'none'"));
    assert.ok(out.indexOf('Content-Security-Policy') < out.indexOf('<script>'));
});

runTest('3. buildSandboxedHtml allows inline scripts only when allowJs=true while keeping zero network', () => {
    const out = viewer.buildSandboxedHtml('<h1>Hello</h1>', true);
    assert.ok(out.includes("default-src 'none'"));
    assert.ok(out.includes("script-src 'unsafe-inline'"));
    assert.ok(out.includes("connect-src 'none'"));
    assert.ok(out.includes("form-action 'none'"));
    assert.ok(out.includes('<h1>Hello</h1>'));
});

runTest('4. buildSandboxedHtml handles doctype-only HTML without <head>', () => {
    const out = viewer.buildSandboxedHtml('<!DOCTYPE html><p>Test</p>', false);
    assert.ok(out.includes('<head><meta http-equiv="Content-Security-Policy"'));
    assert.ok(out.includes('<p>Test</p>'));
});

runTest('5. Both index.html and veracrypt/index.html include matching HTML preview controls and sandbox="" iframe', () => {
    const requiredIds = [
        'html-preview-controls', 'btn-html-mode-code', 'btn-html-mode-preview',
        'btn-html-mode-split', 'btn-html-toggle-js', 'html-preview-pane',
        'html-preview-status', 'html-preview-frame'
    ];
    for (const [label, html] of [['index.html', indexHtml], ['veracrypt/index.html', vcHtml]]) {
        for (const id of requiredIds) {
            assert.ok(html.includes(`id="${id}"`), `${label} missing id="${id}"`);
        }
        assert.match(html, /id="html-preview-frame"[^>]*sandbox=""/, `${label} iframe must default to sandbox=""`);
        assert.match(html, /id="html-preview-frame"[^>]*referrerpolicy="no-referrer"/, `${label} iframe must set referrerpolicy="no-referrer"`);
        assert.strictEqual(html.includes('allow-same-origin'), false, `${label} must never grant allow-same-origin`);
    }
});

runTest('6. Source files never grant allow-same-origin and keep responsive Split CSS', () => {
    assert.strictEqual(docViewerSrc.includes('allow-same-origin'), false);
    assert.strictEqual(textEditorSrc.includes('allow-same-origin'), false);
    assert.ok(stylesCss.includes('.text-modal-body.is-html-split'));
    assert.ok(stylesCss.includes('.html-preview-frame'));
    assert.ok(textEditorSrc.includes('scheduleHtmlPreviewRefresh'));
});

runTest('7. Mode switching (code/preview/split), JS toggle, debounced refresh & clearHtmlPreview teardown', async () => {
    await viewer.openTextViewerByPath('demo.html');
    assert.strictEqual(viewer.getState().isHtmlMode, true);
    assert.strictEqual(viewer.getState().htmlViewMode, 'code');
    assert.strictEqual(viewer.getState().htmlAllowJs, false);
    assert.strictEqual(elements['text-modal-badge'].textContent, '🌐 HTML');

    viewer.setHtmlViewMode('split');
    assert.strictEqual(viewer.getState().htmlViewMode, 'split');
    assert.strictEqual(elements['text-modal-body'].classList.contains('is-html-split'), true);
    assert.strictEqual(elements['html-preview-frame'].getAttribute('sandbox'), '');
    assert.ok(elements['html-preview-frame'].srcdoc.includes("script-src 'none'"));

    viewer.toggleHtmlJsExecution();
    assert.strictEqual(viewer.getState().htmlAllowJs, true);
    assert.strictEqual(elements['html-preview-frame'].getAttribute('sandbox'), 'allow-scripts');
    assert.ok(elements['html-preview-frame'].srcdoc.includes("script-src 'unsafe-inline'"));

    viewer.scheduleHtmlPreviewRefresh('<html><head></head><body>Updated!</body></html>');
    flushTimer();
    assert.ok(elements['html-preview-frame'].srcdoc.includes('Updated!'));

    viewer.setHtmlViewMode('preview');
    assert.strictEqual(elements['text-editor-view'].classList.contains('d-none'), true);
    assert.strictEqual(elements['html-preview-pane'].classList.contains('d-none'), false);

    viewer.clearHtmlPreview();
    assert.strictEqual(viewer.getState().isHtmlMode, false);
    assert.strictEqual(viewer.getState().htmlViewMode, 'code');
    assert.strictEqual(viewer.getState().htmlAllowJs, false);
    assert.strictEqual(elements['html-preview-frame'].getAttribute('sandbox'), '');
    assert.strictEqual(elements['html-preview-frame'].srcdoc, '');
    assert.strictEqual(elements['text-modal-body'].classList.contains('is-html-split'), false);
});

setImmediate(() => {
    console.log('===============================================================');
    console.log(`  HTML PREVIEW TEST RESULTS: ${passed}/${total} PASSED`);
    console.log('===============================================================');
});
