/**
 * ZevSafe Shared Explorer Core & Sibling Navigation Regression Suite
 * test/ui/test-explorer-core.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { webcrypto } = require('crypto');

const ROOT = path.resolve(__dirname, '../..');
const ExplorerCore = require(path.join(ROOT, 'js/explorer-core.js'));

let passed = 0;
let total = 0;
const pending = [];

function runTest(name, fn) {
    total++;
    try {
        const res = fn();
        if (res && typeof res.then === 'function') {
            pending.push(
                res.then(() => {
                    passed++;
                    console.log(`  \u2713 ${name}`);
                }).catch((err) => {
                    console.error(`  \u2717 FAIL: ${name}`);
                    console.error(`    ${err && err.stack ? err.stack : err}`);
                    process.exitCode = 1;
                })
            );
            return;
        }
        passed++;
        console.log(`  \u2713 ${name}`);
    } catch (err) {
        console.error(`  \u2717 FAIL: ${name}`);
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
        disabled: false,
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
        addEventListener: (ev, cb) => {
            if (!listeners[ev]) listeners[ev] = [];
            listeners[ev].push(cb);
        },
        _listeners: listeners
    };
}

function loadDocViewerWithCore(confirmResultRef) {
    const ids = [
        'vault-text-modal', 'text-modal-body', 'text-modal-badge', 'text-modal-title',
        'text-modal-meta', 'text-loading-indicator', 'text-editor-view', 'text-line-numbers',
        'text-code-content', 'text-code-textarea', 'pdf-preview-frame', 'markdown-preview-body',
        'btn-text-markdown', 'btn-text-open-tab', 'btn-text-edit', 'btn-text-save-changes',
        'btn-text-wrap', 'btn-text-copy', 'btn-text-download', 'btn-close-text-modal',
        'btn-text-prev', 'btn-text-next', 'text-modal-counter',
        'html-preview-controls', 'btn-html-mode-code', 'btn-html-mode-preview',
        'btn-html-mode-split', 'btn-html-toggle-js', 'html-preview-pane',
        'html-preview-status', 'html-preview-frame'
    ];
    const elements = {};
    for (const id of ids) elements[id] = makeFakeElement(id);
    const docListeners = {};
    const opened = [];

    const context = {
        console,
        crypto: webcrypto,
        Blob,
        confirm: () => confirmResultRef.value,
        document: {
            readyState: 'complete',
            getElementById: (id) => elements[id] || null,
            addEventListener: (ev, cb) => {
                if (!docListeners[ev]) docListeners[ev] = [];
                docListeners[ev].push(cb);
            }
        },
        setTimeout: (cb) => { cb(); return 1; },
        clearTimeout: () => {},
        currentDecryptedFileList: [
            { path: 'a.html', name: 'a.html', size: 32 },
            { path: 'b.txt', name: 'b.txt', size: 12 },
            { path: 'c.md', name: 'c.md', size: 24 }
        ],
        getDecryptedFileBlob: async (p) => new Blob([`content:${p}`], { type: 'text/plain' }),
        ZEV_READONLY_SESSION: false
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/explorer-core.js'), 'utf8'), context);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/document-viewer.js'), 'utf8'), context);
    context.ZevDocViewer.initUI();

    return {
        core: context.ZevExplorerCore,
        viewer: context.ZevDocViewer,
        elements,
        docListeners,
        opened,
        setUnsaved: (v) => {
            context.ZevTextEditor = {
                isLoaded: () => true,
                setUnsavedChanges: () => {},
                setEditingState: () => {},
                getState: () => ({ hasUnsavedChanges: v })
            };
        }
    };
}

console.log('===============================================================');
console.log('  ZevSafe Explorer Core & Sibling Nav Regression Suite');
console.log('===============================================================');

runTest('1. Exports exact constants (PAGE_SIZE=200, MAX_HASH_BYTES=100MB)', () => {
    assert.strictEqual(ExplorerCore.PAGE_SIZE, 200);
    assert.strictEqual(ExplorerCore.MAX_HASH_BYTES, 104857600);
});

runTest('2. sanitizeName strips bidi/control/illegal chars and blocks reserved names', () => {
    assert.strictEqual(ExplorerCore.sanitizeName('  Report 2026.txt  '), 'Report 2026.txt');
    assert.strictEqual(ExplorerCore.sanitizeName('a\u202Eb\x00c<>:"/\\|?*d.txt.'), 'abcd.txt');
    assert.strictEqual(ExplorerCore.sanitizeName('.'), '');
    assert.strictEqual(ExplorerCore.sanitizeName('..'), '');
    assert.strictEqual(ExplorerCore.sanitizeName('   '), '');
    assert.strictEqual(ExplorerCore.sanitizeName('CON'), '');
    assert.strictEqual(ExplorerCore.sanitizeName('nul.txt'), '');
    assert.strictEqual(ExplorerCore.sanitizeName('COM1.log'), '');
    assert.strictEqual(ExplorerCore.sanitizeName('LPT9'), '');
    assert.strictEqual(ExplorerCore.sanitizeName(null), '');
    assert.strictEqual(ExplorerCore.sanitizeName('my-folder_10'), 'my-folder_10');
});

runTest('3. sortEntries keeps folders first and supports all 5 sort modes without mutating', () => {
    const entries = [
        { name: 'file10.txt', size: 100, isFolder: false },
        { name: 'zeta.md', size: 500, isFolder: false },
        { name: 'file2.txt', size: 50, isFolder: false },
        { name: 'Docs', size: 0, isFolder: true },
        { name: 'alpha.json', size: 200, isFolder: false },
        { name: 'Assets', size: 0, isFolder: true }
    ];
    const snapshot = entries.map(e => e.name);

    const nameAsc = ExplorerCore.sortEntries(entries, 'name-asc').map(e => e.name);
    assert.deepStrictEqual(nameAsc, ['Assets', 'Docs', 'alpha.json', 'file2.txt', 'file10.txt', 'zeta.md']);

    const nameDesc = ExplorerCore.sortEntries(entries, 'name-desc').map(e => e.name);
    assert.deepStrictEqual(nameDesc, ['Docs', 'Assets', 'zeta.md', 'file10.txt', 'file2.txt', 'alpha.json']);

    const sizeDesc = ExplorerCore.sortEntries(entries, 'size-desc').map(e => e.name);
    assert.deepStrictEqual(sizeDesc, ['Assets', 'Docs', 'zeta.md', 'alpha.json', 'file10.txt', 'file2.txt']);

    const sizeAsc = ExplorerCore.sortEntries(entries, 'size-asc').map(e => e.name);
    assert.deepStrictEqual(sizeAsc, ['Assets', 'Docs', 'file2.txt', 'file10.txt', 'alpha.json', 'zeta.md']);

    const byType = ExplorerCore.sortEntries(entries, 'type').map(e => e.name);
    assert.deepStrictEqual(byType, ['Assets', 'Docs', 'alpha.json', 'zeta.md', 'file2.txt', 'file10.txt']);

    assert.deepStrictEqual(entries.map(e => e.name), snapshot);
});

runTest('4. computeRangeSelection handles forward, backward, and missing anchors', () => {
    const order = ['a', 'b', 'c', 'd', 'e'];
    assert.deepStrictEqual(ExplorerCore.computeRangeSelection(order, 'b', 'd'), ['b', 'c', 'd']);
    assert.deepStrictEqual(ExplorerCore.computeRangeSelection(order, 'd', 'b'), ['b', 'c', 'd']);
    assert.deepStrictEqual(ExplorerCore.computeRangeSelection(order, 'missing', 'c'), ['c']);
    assert.deepStrictEqual(ExplorerCore.computeRangeSelection(order, 'a', 'nope'), []);
    assert.deepStrictEqual(ExplorerCore.computeRangeSelection([], 'a', 'b'), []);
});

runTest('5. paginateEntries slices cleanly with default 200 and reports remaining/total', () => {
    const items = Array.from({ length: 247 }, (_, i) => i);
    const p1 = ExplorerCore.paginateEntries(items);
    assert.strictEqual(p1.visible.length, 200);
    assert.strictEqual(p1.remaining, 47);
    assert.strictEqual(p1.total, 247);

    const p2 = ExplorerCore.paginateEntries(items, 260);
    assert.strictEqual(p2.visible.length, 247);
    assert.strictEqual(p2.remaining, 0);
    assert.strictEqual(p2.total, 247);
});

runTest('6. formatExactSize matches human-readable + exact byte count format', () => {
    assert.strictEqual(ExplorerCore.formatExactSize(0), '0 B (0 bytes)');
    assert.strictEqual(ExplorerCore.formatExactSize(1), '1 B (1 byte)');
    assert.strictEqual(ExplorerCore.formatExactSize(512), '512 B (512 bytes)');
    assert.strictEqual(ExplorerCore.formatExactSize(18842), '18.4 KB (18,842 bytes)');
    assert.strictEqual(ExplorerCore.formatExactSize(5 * 1024 * 1024), '5.0 MB (5,242,880 bytes)');
});

runTest('7. computeSha256Hex matches known NIST SHA-256 vector without mutating caller buffer', async () => {
    const input = new Uint8Array([0x61, 0x62, 0x63]); // "abc"
    const hex = await ExplorerCore.computeSha256Hex(input);
    assert.strictEqual(hex, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.deepStrictEqual(Array.from(input), [0x61, 0x62, 0x63]);

    const hexBuf = await ExplorerCore.computeSha256Hex(input.buffer);
    assert.strictEqual(hexBuf, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

runTest('8. computeSha256Hex rejects files larger than 100 MB', async () => {
    const fakeLarge = new Uint8Array(ExplorerCore.MAX_HASH_BYTES + 1);
    let threw = false;
    try {
        await ExplorerCore.computeSha256Hex(fakeLarge);
    } catch (err) {
        threw = /100 MB/.test(err.message);
    }
    assert.strictEqual(threw, true, 'Must reject inputs > 100 MB');
});

runTest('9. ZevDocViewer sibling navigation cycles, updates counter, checks unsaved, resets HTML JS', async () => {
    const confirmRef = { value: false };
    const env = loadDocViewerWithCore(confirmRef);
    const items = [
        { path: 'a.html', name: 'a.html' },
        { path: 'b.txt', name: 'b.txt' },
        { path: 'c.md', name: 'c.md' }
    ];
    env.core.setPreviewableSiblings(items, (p) => {
        env.opened.push(p);
        env.viewer.openTextViewerByPath(p);
    });

    await env.viewer.openTextViewerByPath('a.html');
    assert.strictEqual(env.elements['text-modal-counter'].textContent, '1 / 3');
    assert.strictEqual(env.elements['btn-text-prev'].disabled, true);
    assert.strictEqual(env.elements['btn-text-next'].disabled, false);

    // Enable HTML JS, confirm unsaved block prevents switching
    env.viewer.toggleHtmlJsExecution();
    assert.strictEqual(env.viewer.getState().htmlAllowJs, true);
    env.setUnsaved(true);
    assert.strictEqual(env.viewer.navigateTextSibling(1), false);
    assert.strictEqual(env.viewer.getState().currentEditingPath, 'a.html');

    // Allow discard -> switches to b.txt and resets htmlAllowJs to false
    confirmRef.value = true;
    assert.strictEqual(env.viewer.navigateTextSibling(1), true);
    await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(env.opened, ['b.txt']);
    assert.strictEqual(env.viewer.getState().htmlAllowJs, false);
    assert.strictEqual(env.elements['text-modal-counter'].textContent, '2 / 3');
    assert.strictEqual(env.elements['btn-text-prev'].disabled, false);
    assert.strictEqual(env.elements['btn-text-next'].disabled, false);

    // Single sibling hides prev/next/counter cleanly
    env.core.setPreviewableSiblings([{ path: 'b.txt', name: 'b.txt' }], null);
    await env.viewer.openTextViewerByPath('b.txt');
    assert.strictEqual(env.elements['btn-text-prev'].classList.contains('d-none'), true);
    assert.strictEqual(env.elements['btn-text-next'].classList.contains('d-none'), true);
    assert.strictEqual(env.elements['text-modal-counter'].classList.contains('d-none'), true);
});

runTest('10. showActionMenu filters hidden items, triggers onClick, handles Escape/arrows, and cleans up', () => {
    const docListeners = {};
    function mkNode(tag) {
        const attrs = {};
        const listeners = {};
        const children = [];
        return {
            tagName: tag,
            type: '',
            className: '',
            textContent: '',
            disabled: false,
            parentNode: null,
            children,
            setAttribute(k, v) { attrs[k] = String(v); },
            getAttribute(k) { return k in attrs ? attrs[k] : null; },
            addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
            appendChild(child) { child.parentNode = this; children.push(child); return child; },
            removeChild(child) {
                const idx = children.indexOf(child);
                if (idx >= 0) { children.splice(idx, 1); child.parentNode = null; }
            },
            querySelectorAll(sel) {
                if (sel !== '.zs-action-menu-item') return [];
                const found = [];
                for (const c of children) {
                    if (String(c.className).includes('zs-action-menu-item')) found.push(c);
                }
                return found;
            },
            focus() { mockDoc.activeElement = this; },
            click() { (listeners.click || []).forEach(fn => fn({ target: this, stopPropagation() {} })); },
            _listeners: listeners
        };
    }
    const body = mkNode('BODY');
    const anchor = mkNode('BUTTON');
    let focusedAnchor = false;
    anchor.focus = () => { focusedAnchor = true; mockDoc.activeElement = anchor; };
    const mockDoc = {
        body,
        activeElement: null,
        createElement: mkNode,
        addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn); },
        removeEventListener(ev, fn) {
            if (!docListeners[ev]) return;
            docListeners[ev] = docListeners[ev].filter(x => x !== fn);
        }
    };
    const ctx = { console, window: null, globalThis: null, document: mockDoc, innerWidth: 390 };
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/explorer-core.js'), 'utf8'), ctx);
    const core = ctx.ZevExplorerCore;

    let clicked = [];
    const opened = core.showActionMenu(anchor, [
        { label: 'Hidden', hidden: true, onClick: () => clicked.push('hidden') },
        { label: 'Download', icon: '⬇️', onClick: () => clicked.push('download') },
        { label: 'Delete', icon: '🗑️', danger: true, onClick: () => clicked.push('delete') }
    ], 'File Actions');

    assert.ok(opened && opened.menu, 'Menu must open');
    assert.strictEqual(anchor.getAttribute('aria-expanded'), 'true');
    assert.ok(opened.menu.className.includes('zs-action-menu--sheet'), 'Mobile width uses sheet class');
    assert.strictEqual(body.children.length, 1, 'Backdrop appended to body');
    const buttons = opened.menu.querySelectorAll('.zs-action-menu-item');
    assert.strictEqual(buttons.length, 2, 'Hidden item must be filtered out');
    assert.ok(buttons[1].className.includes('zs-action-menu-item--danger'), 'Danger class applied');

    // ArrowDown moves focus from Download -> Delete
    assert.strictEqual(mockDoc.activeElement, buttons[0]);
    docListeners.keydown[0]({ key: 'ArrowDown', preventDefault() {} });
    assert.strictEqual(mockDoc.activeElement, buttons[1]);

    // Click triggers onClick and closes cleanly
    buttons[0].click();
    assert.deepStrictEqual(clicked, ['download']);
    assert.strictEqual(body.children.length, 0, 'Backdrop removed after click');
    assert.strictEqual(anchor.getAttribute('aria-expanded'), 'false');
    assert.strictEqual((docListeners.keydown || []).length, 0, 'Keydown listener removed');

    // Desktop popover + Escape closes and restores focus to anchor
    ctx.innerWidth = 1280;
    const pop = core.showActionMenu(anchor, [{ label: 'Info', onClick: () => {} }]);
    assert.ok(pop.menu.className.includes('zs-action-menu--popover'), 'Desktop width uses popover class');
    docListeners.keydown[0]({ key: 'Escape', preventDefault() {} });
    assert.strictEqual(body.children.length, 0, 'Backdrop removed after Escape');
    assert.strictEqual(focusedAnchor, true, 'Focus restored to anchor on Escape');

    // All-hidden list returns null without mounting
    assert.strictEqual(core.showActionMenu(anchor, [{ label: 'No', hidden: true }]), null);
    assert.strictEqual(core.closeActionMenu(), false);
});

runTest('11. js/explorer-core.js passes strict CSP & XSS static hygiene', () => {
    const src = fs.readFileSync(path.join(ROOT, 'js/explorer-core.js'), 'utf8');
    assert.ok(!/\binnerHTML\b|\bouterHTML\b|document\.write/i.test(src), 'No raw HTML injection');
    assert.ok(!/\beval\s*\(|\bnew\s+Function\b/.test(src), 'No dynamic eval');
    assert.ok(!/\.style\.|\bstyle\s*=\s*["']|\bon[a-z]+\s*=\s*["']/i.test(src), 'No inline style/handlers');
    assert.ok(!/https?:\/\//i.test(src), 'No external URLs');
});

Promise.all(pending).then(() => {
    console.log('===============================================================');
    console.log(`  EXPLORER CORE TEST RESULTS: ${passed}/${total} PASSED`);
    console.log('===============================================================');
});
