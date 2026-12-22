/**
 * ZevSafe VeraCrypt Virtual Explorer Bridge & CSP Test Suite
 *
 * Verifies:
 * 1. File categorization (video, audio, photo, doc, code, archive, other).
 * 2. MIME type mapping and previewable/text/PDF/markdown helpers.
 * 3. XSS-safe renderSafeMarkdown (<script>, onerror, fenced code lang sanitization).
 * 4. openEntry() routing (media, image, PDF, text, download fallback) and read-only NTFS gating.
 * 5. Tracked Blob URL / write-back hook behavior (zeroization & NTFS rejection).
 * 6. Static CSP hygiene across veracrypt/index.html, veracrypt/vc-explorer-bridge.js,
 *    and veracrypt/veracrypt.js (0 inline <script>, 0 style=, 0 on*=, 0 external URLs).
 * 7. Required viewer modal, update banner, and toast container IDs in veracrypt/index.html.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

console.log('\n===============================================================');
console.log('  TEST SUITE: VERACRYPT VIRTUAL EXPLORER BRIDGE & CSP HYGIENE  ');
console.log('===============================================================\n');

let passed = 0;
let failed = 0;
const queue = [];

function test(name, fn) {
    queue.push({ name, fn });
}

// ---------------------------------------------------------------------------
// Load vc-explorer-bridge.js with minimal global stubs
// ---------------------------------------------------------------------------
const createdUrls = [];
const revokedUrls = [];
const originalUrlCreate = global.URL && global.URL.createObjectURL;
const originalUrlRevoke = global.URL && global.URL.revokeObjectURL;

const bridge = require(path.join(ROOT, 'veracrypt', 'vc-explorer-bridge.js'));

// ---------------------------------------------------------------------------
// 1. File Categorization & MIME Mapping
// ---------------------------------------------------------------------------

test('1.1 getFileCategory classifies video, audio, photo, doc, code, archive, and other', () => {
    assert.strictEqual(bridge.getFileCategory('movie.MP4'), 'video');
    assert.strictEqual(bridge.getFileCategory('clip.mkv'), 'video');
    assert.strictEqual(bridge.getFileCategory('song.flac'), 'audio');
    assert.strictEqual(bridge.getFileCategory('track.opus'), 'audio');
    assert.strictEqual(bridge.getFileCategory('photo.webp'), 'photo');
    assert.strictEqual(bridge.getFileCategory('vector.svg'), 'photo');
    assert.strictEqual(bridge.getFileCategory('report.pdf'), 'doc');
    assert.strictEqual(bridge.getFileCategory('notes.txt'), 'doc');
    assert.strictEqual(bridge.getFileCategory('app.js'), 'code');
    assert.strictEqual(bridge.getFileCategory('readme.md'), 'code');
    assert.strictEqual(bridge.getFileCategory('backup.zip'), 'archive');
    assert.strictEqual(bridge.getFileCategory('data.7z'), 'archive');
    assert.strictEqual(bridge.getFileCategory('mystery.bin'), 'other');
    assert.strictEqual(bridge.getFileCategory('README'), 'other');
});

test('1.2 getMediaCategory, getMediaMimeType, and type predicates', () => {
    assert.strictEqual(bridge.getMediaCategory('movie.mp4'), 'video');
    assert.strictEqual(bridge.getMediaCategory('song.mp3'), 'audio');
    assert.strictEqual(bridge.getMediaCategory('photo.png'), null);
    assert.strictEqual(bridge.getMediaMimeType('movie.mp4'), 'video/mp4');
    assert.strictEqual(bridge.getMediaMimeType('song.mp3'), 'audio/mpeg');
    assert.strictEqual(bridge.getMediaMimeType('photo.png'), 'image/png');
    assert.strictEqual(bridge.getMediaMimeType('report.pdf'), 'application/pdf');
    assert.strictEqual(bridge.getMediaMimeType('unknown.xyz'), 'application/octet-stream');

    assert.strictEqual(bridge.isPdfFile('report.PDF'), true);
    assert.strictEqual(bridge.isPdfFile('notes.txt'), false);
    assert.strictEqual(bridge.isMarkdownFile('notes.md'), true);
    assert.strictEqual(bridge.isMarkdownFile('guide.MARKDOWN'), true);
    assert.strictEqual(bridge.isMarkdownFile('notes.txt'), false);
    assert.strictEqual(bridge.isTextOrCodeFile('script.py'), true);
    assert.strictEqual(bridge.isTextOrCodeFile('movie.mp4'), false);
    assert.strictEqual(bridge.isPreviewableFile('movie.mp4'), true);
    assert.strictEqual(bridge.isPreviewableFile('report.pdf'), true);
    assert.strictEqual(bridge.isPreviewableFile('notes.md'), true);
    assert.strictEqual(bridge.isPreviewableFile('backup.zip'), false);
});

// ---------------------------------------------------------------------------
// 2. XSS-Safe Markdown Rendering
// ---------------------------------------------------------------------------

test('2.1 renderSafeMarkdown escapes <script>, onerror, and sanitizes code fence language', () => {
    const malicious = [
        '# Title',
        '<script>alert(1)</script>',
        '<img src=x onerror="alert(2)">',
        '```js" onclick="alert(3)',
        'const x = "<bad>";',
        '```',
        'Use `<b>bold</b>` safely.'
    ].join('\n');

    const html = bridge.renderSafeMarkdown(malicious);
    assert.ok(html.includes('<h1 class="md-h1">Title</h1>'), 'Heading rendered');
    assert.ok(!html.includes('<script>'), 'Raw <script> tag must be escaped');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'Escaped <script> text preserved');
    assert.ok(!html.includes('<img'), 'Raw <img> tag must be escaped');
    assert.ok(html.includes('class="lang-jsonclickalert3"'), 'Code fence lang must strip non-[a-z0-9_-] chars');
    assert.ok(!html.includes('onclick="'), 'Injected onclick attribute must be stripped from class');
    assert.ok(html.includes('&lt;bad&gt;'), 'Code block contents must be escaped');
    assert.ok(html.includes('&lt;b&gt;bold&lt;/b&gt;'), 'Inline code contents must be escaped');
});

// ---------------------------------------------------------------------------
// 3. openEntry() Routing & Read-Only NTFS Gating
// ---------------------------------------------------------------------------

test('3.1 openEntry routes media, image, PDF, text, and unsupported entries properly', async () => {
    const calls = [];
    const origMedia = global.openMediaPlayerByPath;
    const origImgViewer = global.ZevImageViewer;
    const origDocViewer = global.ZevDocViewer;
    const origZevMedia = global.ZevMedia;

    global.ZevMedia = {};
    global.openMediaPlayerByPath = async (p) => calls.push(['media', p]);
    global.ZevImageViewer = { openImageViewerByPath: async (p) => calls.push(['image', p]) };
    global.ZevDocViewer = {
        openPdfViewerByPath: async (p) => calls.push(['pdf', p]),
        openTextViewerByPath: async (p) => calls.push(['text', p])
    };
    bridge.setCallbacks({
        onDownloadFallback: (p, n) => calls.push(['download', p, n])
    });

    const rwSession = {
        isReadOnly: false,
        readFile: () => new Uint8Array([1, 2, 3]),
        addFile: () => {}
    };
    bridge.syncSessionContext(rwSession, '/docs', [
        { name: 'clip.mp4', size: 10 },
        { name: 'pic.jpg', size: 20 },
        { name: 'spec.pdf', size: 30 },
        { name: 'notes.txt', size: 40 },
        { name: 'archive.bin', size: 50 },
        { name: 'subdir', isDir: true, size: 0 }
    ]);

    assert.strictEqual(global.ZEV_ASSET_BASE, '../');
    assert.strictEqual(global.ZEV_READONLY_SESSION, false);
    assert.strictEqual(global.currentDecryptedFileList.length, 5, 'Directories excluded from file list');
    assert.strictEqual(global.currentMediaPlaylist.length, 1);
    assert.strictEqual(global.currentImagePlaylist.length, 1);

    // Note: without DOM, ensureMediaCssLoaded resolves immediately; ensure* skip script load because globals are stubbed.
    assert.strictEqual(await bridge.openEntry({ name: 'clip.mp4' }), 'media');
    assert.strictEqual(await bridge.openEntry({ name: 'pic.jpg' }), 'image');
    assert.strictEqual(await bridge.openEntry({ name: 'spec.pdf' }), 'pdf');
    assert.strictEqual(await bridge.openEntry({ name: 'notes.txt' }), 'text');
    assert.strictEqual(await bridge.openEntry({ name: 'archive.bin' }), 'download');

    assert.deepStrictEqual(calls, [
        ['media', '/docs/clip.mp4'],
        ['image', '/docs/pic.jpg'],
        ['pdf', '/docs/spec.pdf'],
        ['text', '/docs/notes.txt'],
        ['download', '/docs/archive.bin', 'archive.bin']
    ]);

    // Cleanup
    bridge.closeAllViewersAndCleanup();
    global.openMediaPlayerByPath = origMedia;
    global.ZevImageViewer = origImgViewer;
    global.ZevDocViewer = origDocViewer;
    global.ZevMedia = origZevMedia;
});

test('3.2 Read-only NTFS session sets ZEV_READONLY_SESSION=true and rejects edits/creates', async () => {
    const roSession = {
        isReadOnly: true,
        readFile: () => new Uint8Array([65, 66]),
        addFile: () => { throw new Error('Should never be called on read-only NTFS'); }
    };
    bridge.syncSessionContext(roSession, '/', [{ name: 'readme.txt', size: 2 }]);
    assert.strictEqual(global.ZEV_READONLY_SESSION, true);

    await assert.rejects(() => global.onZevSaveEditedFile('/readme.txt', 'edited'), /read-only/i);
    await assert.rejects(() => global.onZevCreateNewFile('new.txt', 'hello'), /read-only/i);

    // Read-only reads still work and wipe temp Uint8Array
    let capturedBytes = null;
    roSession.readFile = () => {
        capturedBytes = new Uint8Array([72, 105]);
        return capturedBytes;
    };
    const blob = await bridge.getDecryptedFileBlob('/readme.txt');
    assert.strictEqual(await blob.text(), 'Hi');
    assert.deepStrictEqual(Array.from(capturedBytes), [0, 0], 'Temp read buffer must be zeroized');

    bridge.closeAllViewersAndCleanup();
    assert.strictEqual(global.ZEV_READONLY_SESSION, false);
    assert.strictEqual(global.currentDecryptedFileList.length, 0);
});

test('3.3 Writable FAT/exFAT session invokes addFile and notifies onSessionMutated', async () => {
    const saved = [];
    const mutated = [];
    const rwSession = {
        isReadOnly: false,
        readFile: () => new Uint8Array(0),
        addFile: (p, bytes) => saved.push([p, new TextDecoder().decode(bytes)])
    };
    bridge.setCallbacks({ onSessionMutated: (p, kind) => mutated.push([p, kind]) });
    bridge.syncSessionContext(rwSession, '/notes', []);

    await global.onZevSaveEditedFile('/notes/todo.txt', 'buy milk');
    const createdPath = await global.onZevCreateNewFile('draft.txt', 'hello');
    assert.strictEqual(createdPath, '/notes/draft.txt');
    assert.deepStrictEqual(saved, [
        ['/notes/todo.txt', 'buy milk'],
        ['/notes/draft.txt', 'hello']
    ]);
    assert.deepStrictEqual(mutated, [
        ['/notes/todo.txt', 'edit'],
        ['/notes/draft.txt', 'create']
    ]);

    bridge.closeAllViewersAndCleanup();
});

// ---------------------------------------------------------------------------
// 4. Static CSP Hygiene & Required DOM Elements
// ---------------------------------------------------------------------------

test('4.1 Static CSP hygiene: 0 inline <script>, 0 style=, 0 on*=, 0 external URLs', () => {
    const vcHtml = fs.readFileSync(path.join(ROOT, 'veracrypt', 'index.html'), 'utf8');
    const vcBridge = fs.readFileSync(path.join(ROOT, 'veracrypt', 'vc-explorer-bridge.js'), 'utf8');
    const vcJs = fs.readFileSync(path.join(ROOT, 'veracrypt', 'veracrypt.js'), 'utf8');

    // Inline <script> blocks (excluding application/ld+json)
    const inlineScripts = vcHtml.match(/<script(?![^>]*\bsrc=)(?![^>]*application\/ld\+json)[^>]*>/gi) || [];
    assert.strictEqual(inlineScripts.length, 0, 'veracrypt/index.html must have 0 inline executable <script> tags');

    // style= attributes (HTML markup and JS HTML-template strings)
    assert.strictEqual((vcHtml.match(/\bstyle\s*=/gi) || []).length, 0, 'veracrypt/index.html must have 0 style= attributes');
    assert.strictEqual((vcBridge.match(/\bstyle\s*=\s*["'`]/gi) || []).length, 0, 'vc-explorer-bridge.js must have 0 style= attributes');
    assert.strictEqual((vcJs.match(/\bstyle\s*=\s*["'`]/gi) || []).length, 0, 'veracrypt.js must have 0 style= attributes');

    // on*= attributes (HTML markup and JS HTML-template strings; avoids JS `onFoo ===` / `let onFoo =`)
    assert.strictEqual((vcHtml.match(/\son[a-z]+\s*=\s*(?!=)/gi) || []).length, 0, 'veracrypt/index.html must have 0 on*= attributes');
    assert.strictEqual((vcBridge.match(/\son[a-z]+\s*=\s*["'`]/gi) || []).length, 0, 'vc-explorer-bridge.js must have 0 on*= attributes');
    assert.strictEqual((vcJs.match(/\son[a-z]+\s*=\s*["'`]/gi) || []).length, 0, 'veracrypt.js must have 0 on*= attributes');

    // .innerHTML / .outerHTML / document.write() sink usage in bridge & veracrypt.js
    const sinkRe = /\.(?:innerHTML|outerHTML)\b|\bdocument\.write\s*\(/g;
    assert.strictEqual((vcBridge.match(sinkRe) || []).length, 0, 'vc-explorer-bridge.js must not use innerHTML/outerHTML/document.write');
    assert.strictEqual((vcJs.match(sinkRe) || []).length, 0, 'veracrypt.js must not use innerHTML/outerHTML/document.write');

    // External URLs in JS (no fetch/CDN/telemetry)
    const bridgeUrls = vcBridge.match(/https?:\/\/[^\s"'`)]+/gi) || [];
    const jsUrls = vcJs.match(/https?:\/\/[^\s"'`)]+/gi) || [];
    assert.strictEqual(bridgeUrls.length, 0, 'vc-explorer-bridge.js must have 0 external URLs: ' + bridgeUrls.join(', '));
    assert.strictEqual(jsUrls.length, 0, 'veracrypt.js must have 0 external URLs: ' + jsUrls.join(', '));
});

test('4.2 veracrypt/index.html contains all required viewer modals, update banner, and toast container', () => {
    const vcHtml = fs.readFileSync(path.join(ROOT, 'veracrypt', 'index.html'), 'utf8');
    const requiredIds = [
        'vault-media-modal',
        'vault-image-modal',
        'vault-text-modal',
        'vc-update-banner',
        'vc-toast-container'
    ];
    for (const id of requiredIds) {
        assert.ok(vcHtml.includes(`id="${id}"`), `veracrypt/index.html must contain #${id}`);
    }
    assert.ok(vcHtml.includes('vc-explorer-bridge.js'), 'veracrypt/index.html must load vc-explorer-bridge.js');
});

test('4.3 js/nav-shell.js contains focus-trap guard, blur-on-close, focusin reveal, and maxScroll clamp', () => {
    const navJs = fs.readFileSync(path.join(ROOT, 'js', 'nav-shell.js'), 'utf8');
    assert.ok(navJs.includes('!panel.contains(doc.activeElement)'), 'nav-shell.js must guard Tab focus trap when focus is outside panel');
    assert.ok(navJs.includes('doc.activeElement.blur()'), 'nav-shell.js must blur active element inside drawer before aria-hidden');
    assert.ok(navJs.includes("header.addEventListener('focusin'"), 'nav-shell.js must reveal header on focusin');
    assert.ok(navJs.includes('maxScroll'), 'nav-shell.js must clamp scrollY against maxScroll');
});

test('4.4 js/document-viewer.js, js/text-editor.js, and js/media-player.js expose VeraCrypt bridge hooks', () => {
    const docViewer = fs.readFileSync(path.join(ROOT, 'js', 'document-viewer.js'), 'utf8');
    const textEditor = fs.readFileSync(path.join(ROOT, 'js', 'text-editor.js'), 'utf8');
    const mediaPlayer = fs.readFileSync(path.join(ROOT, 'js', 'media-player.js'), 'utf8');

    assert.ok(docViewer.includes('ZEV_ASSET_BASE'), 'document-viewer.js must respect ZEV_ASSET_BASE');
    assert.ok(docViewer.includes('ZEV_READONLY_SESSION'), 'document-viewer.js must hide edit button when ZEV_READONLY_SESSION is true');
    assert.ok(textEditor.includes('onZevSaveEditedFile'), 'text-editor.js must invoke onZevSaveEditedFile hook');
    assert.ok(textEditor.includes('onZevCreateNewFile'), 'text-editor.js must invoke onZevCreateNewFile hook');
    assert.ok(mediaPlayer.includes('ZEV_READONLY_SESSION'), 'media-player.js must guard snapshot editedFiles write on read-only sessions');
});

// ---------------------------------------------------------------------------
// Execute sequential test queue
// ---------------------------------------------------------------------------
(async () => {
    for (let i = 0; i < queue.length; i++) {
        const { name, fn } = queue[i];
        try {
            await fn();
            console.log(`  ✔ ${name}`);
            passed++;
        } catch (err) {
            console.error(`  ✖ ${name}`);
            console.error('   ', err && err.stack ? err.stack : err);
            failed++;
        }
    }

    if (global.URL) {
        if (originalUrlCreate) global.URL.createObjectURL = originalUrlCreate;
        if (originalUrlRevoke) global.URL.revokeObjectURL = originalUrlRevoke;
    }

    console.log('\n===============================================================');
    console.log(`  VERACRYPT EXPLORER SUITE: ${passed}/${passed + failed} PASSED (${failed === 0 ? '100%' : 'FAILED'})`);
    console.log('===============================================================\n');

    if (failed > 0) process.exit(1);
})();
