/**
 * ZevSafe Universal Responsive Ecosystem Regression Suite
 * (test/ui/test-responsive-ecosystem.js)
 *
 * Verifies:
 * 1. All 38 app HTML pages (excl. Google verification file) carry viewport-fit=cover, skip link, responsive-shell.css,
 *    nav-shell.js, unified header/drawer/theme toggle/VeraCrypt link, and valid local asset paths.
 * 2. CSS responsive contract across css/responsive-shell.css, styles.css,
 *    veracrypt/veracrypt.css, blog/blog.css, and knowledge/knowledge.css.
 * 3. Strict CSP / XSS hygiene in js/nav-shell.js (zero inline style=, on*=, innerHTML, eval, external URLs).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '../..');

const HTML_PAGES = [
    'index.html',
    '404.html',
    'veracrypt/index.html',
    'change-log/index.html',
    'device-power/index.html',
    'how-to-use-zevsafe/index.html',
    'security-audit/index.html',
    'blog/index.html',
    'blog/posts/01-beginners-zero-knowledge-guide.html',
    'blog/posts/02-virtual-filesystem-live-editing.html',
    'blog/posts/03-zero-ram-cinema-deck-audio.html',
    'blog/posts/04-cold-storage-optical-paper-safe.html',
    'blog/posts/05-usb-airgap-backup-kit.html',
    'blog/posts/06-passphrase-hygiene-autolock.html',
    'blog/posts/07-duress-decoy-coercion-defense.html',
    'blog/posts/08-forensic-polyglot-media-camouflage.html',
    'blog/posts/09-hardware-keyfile-2fa-kdf-hardening.html',
    'blog/posts/10-vault-health-bitrot-salvage.html',
    'blog/posts/11-zv3-stream-aead-specification.html',
    'blog/posts/12-multi-worker-parallel-crypto-bounded-ram.html',
    'blog/posts/13-multi-tier-mobile-streaming-storage.html',
    'blog/posts/14-zero-exfiltration-airgap-defense.html',
    'blog/posts/15-what-is-zevsafe.html',
    'blog/posts/16-what-is-zsafe-file.html',
    'blog/posts/17-how-to-encrypt-files-using-zevsafe.html',
    'blog/posts/18-how-to-decrypt-zsafe-file.html',
    'blog/posts/19-open-veracrypt-hc-android-without-app.html',
    'knowledge/index.html',
    'knowledge/airgap-usb-backup/index.html',
    'knowledge/core-vault/index.html',
    'knowledge/duress-decoy/index.html',
    'knowledge/health-and-salvage/index.html',
    'knowledge/key-derivation-2fa/index.html',
    'knowledge/media-cinema/index.html',
    'knowledge/mobile-streaming/index.html',
    'knowledge/passwords-autolock/index.html',
    'knowledge/polyglot-camouflage/index.html',
    'knowledge/virtual-filesystem/index.html'
];

const CSS_FILES = [
    'css/responsive-shell.css',
    'styles.css',
    'veracrypt/veracrypt.css',
    'blog/blog.css',
    'knowledge/knowledge.css'
];

let passed = 0;
let failed = 0;

function check(label, fn) {
    try {
        fn();
        console.log(`  \u2713 ${label}`);
        passed++;
    } catch (err) {
        console.error(`  \u2717 FAIL: ${label}`);
        console.error(`    ${err.message}`);
        failed++;
    }
}

function isExternalOrSpecial(ref) {
    return /^(https?:|mailto:|tel:|data:|blob:|javascript:|#)/i.test(ref);
}

function resolveLocalPath(pageRel, rawRef) {
    const cleanRef = rawRef.split('#')[0].split('?')[0].trim();
    if (!cleanRef || isExternalOrSpecial(cleanRef)) return null;
    if (cleanRef.startsWith('/')) {
        return path.join(ROOT_DIR, cleanRef.slice(1));
    }
    return path.resolve(path.dirname(path.join(ROOT_DIR, pageRel)), cleanRef);
}

console.log('===============================================================');
console.log('  ZevSafe Universal Responsive Ecosystem Regression Suite      ');
console.log('===============================================================\n');

// ── 1. HTML PAGE INVENTORY & SHELL ADOPTION ────────────────────────────────
console.log(`--- 1. HTML Page Audit (${HTML_PAGES.length} pages) ---`);

const EXCLUDED_HTML = new Set(['google89c1668234bdd7ae.html']);

function listAppHtmlFiles(dir, prefix = '') {
    const found = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['dist', 'node_modules', '.git', 'test'].includes(entry.name)) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            found.push(...listAppHtmlFiles(full, rel));
        } else if (entry.name.endsWith('.html') && !EXCLUDED_HTML.has(rel)) {
            found.push(rel);
        }
    }
    return found.sort();
}

check('1.0: Inventory covers all 38 app HTML pages on disk (excluding Google verification file)', () => {
    const onDisk = listAppHtmlFiles(ROOT_DIR);
    const listed = [...HTML_PAGES].sort();
    assert.strictEqual(HTML_PAGES.length, 38, `Expected 38 app HTML pages, found ${HTML_PAGES.length}`);
    assert.deepStrictEqual(listed, onDisk, 'HTML_PAGES inventory must match app HTML files on disk');
    for (const rel of HTML_PAGES) {
        assert.ok(fs.existsSync(path.join(ROOT_DIR, rel)), `Missing HTML page: ${rel}`);
    }
});

for (const rel of HTML_PAGES) {
    check(`HTML: ${rel}`, () => {
        const html = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');

        // viewport-fit=cover
        assert.ok(
            /<meta[^>]*name=["']viewport["'][^>]*viewport-fit=cover/i.test(html),
            'Missing viewport-fit=cover in viewport meta tag'
        );

        // Skip link + #main-content
        assert.ok(/class=["'][^"']*skip-link/i.test(html), 'Missing .skip-link');
        assert.ok(/id=["']main-content["']/i.test(html), 'Missing #main-content target');

        // Shared responsive-shell.css and nav-shell.js references
        const shellCssMatch = html.match(/<link[^>]*href=["']([^"']*css\/responsive-shell\.css(?:\?[^"']*)?)["']/i);
        assert.ok(shellCssMatch, 'Missing link to css/responsive-shell.css');
        const shellCssPath = resolveLocalPath(rel, shellCssMatch[1]);
        assert.ok(shellCssPath && fs.existsSync(shellCssPath), `Broken responsive-shell.css path: ${shellCssMatch[1]}`);

        const shellJsMatch = html.match(/<script[^>]*src=["']([^"']*js\/nav-shell\.js(?:\?[^"']*)?)["']/i);
        assert.ok(shellJsMatch, 'Missing script tag for js/nav-shell.js');
        const shellJsPath = resolveLocalPath(rel, shellJsMatch[1]);
        assert.ok(shellJsPath && fs.existsSync(shellJsPath), `Broken nav-shell.js path: ${shellJsMatch[1]}`);

        // Unified header OR existing navbar
        assert.ok(
            /class=["'][^"']*(zs-header|navbar)/i.test(html),
            'Missing unified .zs-header or .navbar'
        );

        // Mobile toggle button
        assert.ok(
            /(data-zs-menu-open|class=["'][^"']*(zs-menu-btn|mobile-nav-toggle)|id=["']btn-mobile-nav-toggle["'])/i.test(html),
            'Missing mobile menu toggle button'
        );

        // Slide-out drawer
        assert.ok(
            /class=["'][^"']*(zs-drawer|mobile-nav-drawer)/i.test(html),
            'Missing mobile navigation drawer'
        );

        // Theme toggle button
        assert.ok(
            /(data-zs-theme-toggle|class=["'][^"']*(zs-theme-btn|btn-theme-toggle)|id=["']btn-theme-toggle["'])/i.test(html),
            'Missing theme toggle button'
        );

        // VeraCrypt link
        assert.ok(
            /href=["'][^"']*veracrypt\/?(?:index\.html)?["']/i.test(html),
            'Missing VeraCrypt navigation link'
        );

        // All local <link href> and <script src> paths resolve on disk
        const refRegex = /<(?:link[^>]*href|script[^>]*src)=["']([^"']+)["']/gi;
        let match;
        while ((match = refRegex.exec(html)) !== null) {
            const target = match[1];
            const resolved = resolveLocalPath(rel, target);
            if (!resolved) continue;
            assert.ok(
                fs.existsSync(resolved),
                `Broken local asset reference "${target}" (resolved: ${resolved})`
            );
        }
    });
}

// ── 2. CSS RESPONSIVE CONTRACT ─────────────────────────────────────────────
console.log('\n--- 2. CSS Responsive Contract ---');

const cssContents = {};
for (const rel of CSS_FILES) {
    const full = path.join(ROOT_DIR, rel);
    check(`CSS exists: ${rel}`, () => {
        assert.ok(fs.existsSync(full), `Missing stylesheet: ${rel}`);
        cssContents[rel] = fs.readFileSync(full, 'utf8');
    });
}

const combinedCss = Object.values(cssContents).join('\n');
const shellCss = cssContents['css/responsive-shell.css'] || '';

check('CSS 2.1: 100dvh dynamic viewport support present', () => {
    assert.ok(/\b100dvh\b/.test(shellCss), 'css/responsive-shell.css must use 100dvh');
    assert.ok(/\d+(?:\.\d+)?dvh\b/.test(combinedCss), 'Stylesheets must include dvh rules');
});

check('CSS 2.2: safe-area-inset-* rules present', () => {
    assert.ok(/safe-area-inset-top/.test(shellCss), 'Missing safe-area-inset-top in responsive-shell.css');
    assert.ok(/safe-area-inset-bottom/.test(shellCss), 'Missing safe-area-inset-bottom in responsive-shell.css');
    assert.ok(/safe-area-inset-left/.test(shellCss), 'Missing safe-area-inset-left in responsive-shell.css');
    assert.ok(/safe-area-inset-right/.test(shellCss), 'Missing safe-area-inset-right in responsive-shell.css');
});

check('CSS 2.3: Narrow screen rules (280px/300px/320px/360px) present', () => {
    assert.ok(/max-width:\s*(280|300)px/.test(shellCss), 'Missing <= 300px / 280px rule in responsive-shell.css');
    assert.ok(/max-width:\s*360px/.test(shellCss), 'Missing <= 360px rule in responsive-shell.css');
    assert.ok(/max-width:\s*(280|300|320|360)px/.test(combinedCss), 'Missing narrow phone rules across CSS');
});

check('CSS 2.4: Stacked mobile card table rules (<= 560px) present', () => {
    assert.ok(/max-width:\s*560px/.test(shellCss), 'Missing <= 560px breakpoint in responsive-shell.css');
    assert.ok(/\.zs-stack-table/.test(shellCss), 'Missing .zs-stack-table card rules');
    assert.ok(/\.zs-table-scroll/.test(shellCss), 'Missing .zs-table-scroll container rules');
});

check('CSS 2.5: Short landscape phone (max-height) rules present', () => {
    assert.ok(/max-height:\s*5\d\dpx[\s\S]*orientation:\s*landscape/.test(shellCss), 'Missing landscape max-height rule in responsive-shell.css');
    assert.ok(/max-height:\s*5\d\dpx[\s\S]*orientation:\s*landscape/.test(combinedCss), 'Missing landscape max-height rule across CSS');
});

check('CSS 2.6: Ultrawide (>= 1920px) and 4K/TV (>= 2560px) rules present', () => {
    assert.ok(/min-width:\s*1920px/.test(shellCss), 'Missing >= 1920px rule in responsive-shell.css');
    assert.ok(/min-width:\s*2560px/.test(shellCss), 'Missing >= 2560px rule in responsive-shell.css');
    assert.ok(/clamp\(/.test(shellCss), 'Missing fluid clamp() scaling in responsive-shell.css');
});

check('CSS 2.7: prefers-reduced-motion and forced-colors rules present', () => {
    assert.ok(/prefers-reduced-motion:\s*reduce/.test(shellCss), 'Missing prefers-reduced-motion in responsive-shell.css');
    assert.ok(/forced-colors:\s*active/.test(shellCss), 'Missing forced-colors in responsive-shell.css');
    assert.ok(/prefers-reduced-motion:\s*reduce/.test(cssContents['veracrypt/veracrypt.css'] || ''), 'Missing prefers-reduced-motion in veracrypt.css');
    assert.ok(/prefers-reduced-motion:\s*reduce/.test(cssContents['blog/blog.css'] || ''), 'Missing prefers-reduced-motion in blog.css');
    assert.ok(/prefers-reduced-motion:\s*reduce/.test(cssContents['knowledge/knowledge.css'] || ''), 'Missing prefers-reduced-motion in knowledge.css');
});

check('CSS 2.8: Touch target >= 44px, 16px iOS zoom guard, and backdrop-filter: none on touch', () => {
    assert.ok(/pointer:\s*coarse/.test(shellCss), 'Missing coarse pointer media query in responsive-shell.css');
    assert.ok(/min-height:\s*44px/.test(shellCss), 'Missing >= 44px min-height tap target rule in responsive-shell.css');
    assert.ok(/font-size:\s*max\(16px,\s*1rem\)/.test(shellCss), 'Missing 16px input font-size rule against iOS auto-zoom');
    assert.ok(/backdrop-filter:\s*none/.test(shellCss), 'Missing backdrop-filter: none on touch/mobile in responsive-shell.css');
});

check('CSS 2.9: Subpage stylesheets adopt responsive hardening', () => {
    for (const rel of ['veracrypt/veracrypt.css', 'blog/blog.css', 'knowledge/knowledge.css']) {
        const css = cssContents[rel] || '';
        assert.ok(/min-width:\s*1920px/.test(css), `${rel} missing >= 1920px rule`);
        assert.ok(/forced-colors:\s*active/.test(css), `${rel} missing forced-colors rule`);
        assert.ok(/backdrop-filter:\s*none/.test(css), `${rel} missing backdrop-filter: none mobile/touch rule`);
    }
});

// ── 3. JS/NAV-SHELL.JS CSP & HYGIENE ───────────────────────────────────────
console.log('\n--- 3. js/nav-shell.js CSP & Hygiene ---');

const navShellPath = path.join(ROOT_DIR, 'js/nav-shell.js');
const navShellCode = fs.readFileSync(navShellPath, 'utf8');

check('JS 3.1: Zero innerHTML / outerHTML / document.write', () => {
    assert.ok(!/\binnerHTML\b/.test(navShellCode), 'nav-shell.js must not use innerHTML');
    assert.ok(!/\bouterHTML\b/.test(navShellCode), 'nav-shell.js must not use outerHTML');
    assert.ok(!/document\.write\b/.test(navShellCode), 'nav-shell.js must not use document.write');
});

check('JS 3.2: Zero inline style= or on*= assignments/templates', () => {
    assert.ok(!/\bstyle\s*=\s*["']/.test(navShellCode), 'nav-shell.js must not contain style="..."');
    assert.ok(!/\.style\./.test(navShellCode), 'nav-shell.js must not mutate element .style.* inline');
    assert.ok(!/\bon[a-z]+\s*=\s*["']/i.test(navShellCode), 'nav-shell.js must not contain on*= handler strings');
});

check('JS 3.3: Zero eval, new Function, or external URLs', () => {
    assert.ok(!/\beval\s*\(/.test(navShellCode), 'nav-shell.js must not call eval()');
    assert.ok(!/\bnew\s+Function\b/.test(navShellCode), 'nav-shell.js must not use new Function');
    assert.ok(!/https?:\/\//i.test(navShellCode), 'nav-shell.js must not contain external URLs');
});

check('JS 3.4: Implements required shell contract (theme, drawer, auto-hide, UMD)', () => {
    assert.ok(navShellCode.includes('zevsafe_theme'), 'Must synchronize zevsafe_theme key');
    assert.ok(navShellCode.includes('data-nav-shell-theme'), 'Must support data-nav-shell-theme opt-out');
    assert.ok(navShellCode.includes('data-zs-theme-managed'), 'Must expose data-zs-theme-managed attribute');
    assert.ok(navShellCode.includes('zs-nav-open'), 'Must lock body scroll with zs-nav-open');
    assert.ok(navShellCode.includes('zs-header--hidden'), 'Must toggle zs-header--hidden on scroll');
    assert.ok(navShellCode.includes('ZevNavShell'), 'Must expose window.ZevNavShell');
});

// ── SUMMARY ────────────────────────────────────────────────────────────────
console.log('\n===============================================================');
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('===============================================================');

if (failed > 0) {
    process.exit(1);
}
