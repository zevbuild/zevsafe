/**
 * Test Suite: Default Encryption Method Preference (localStorage)
 *
 * Verifies:
 *  - Plain-English dropdown labels (no "Lakh", no "(600k)/(1.2M)/(2.4M)")
 *  - Strict storage allowlist, invalid/corrupt/XSS fallback to '600000'
 *  - Throwing localStorage (private browsing) graceful handling
 *  - Save / Reset / temporary override behavior without auto-overwriting default
 *  - Initial load keeps #max-security-collapsible collapsed while highlighting pill
 *  - Pure ML-KEM-1024 mode disables "Set as default" and explains KDF isn't used
 *  - Hybrid mode combines pill badge (e.g. "Argon2id · PQ")
 *  - device-power/ Use Recommended + manual default picker share zevsafe_default_kdf
 *  - Strict CSP compliance (no inline style= or inline handlers on added elements)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const stylesCss = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const dpHtml = fs.readFileSync(path.join(ROOT, 'device-power/index.html'), 'utf8');
const dpJs = fs.readFileSync(path.join(ROOT, 'device-power/device-power.js'), 'utf8');

console.log('===============================================================');
console.log('  TEST SUITE: DEFAULT ENCRYPTION METHOD PREFERENCE             ');
console.log('===============================================================\n');

// Minimal DOM mock for isolated function evaluation
function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
        add: (...cls) => cls.forEach((c) => set.add(c)),
        remove: (...cls) => cls.forEach((c) => set.delete(c)),
        contains: (c) => set.has(c),
        toggle: (c, force) => {
            if (force === undefined) {
                if (set.has(c)) { set.delete(c); return false; }
                set.add(c); return true;
            }
            if (force) set.add(c); else set.delete(c);
            return !!force;
        }
    };
}

function makeEl(id, overrides = {}) {
    const listeners = {};
    return Object.assign({
        id,
        value: '',
        checked: false,
        disabled: false,
        hidden: false,
        textContent: '',
        style: {},
        dataset: {},
        attrs: {},
        classList: makeClassList(),
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k]; },
        addEventListener(type, fn) {
            listeners[type] = listeners[type] || [];
            listeners[type].push(fn);
        },
        dispatchEvent(ev) {
            (listeners[ev.type] || []).forEach((fn) => fn(ev));
        }
    }, overrides);
}

function makeStorage(initial = {}, shouldThrow = false) {
    const map = new Map(Object.entries(initial));
    return {
        _map: map,
        getItem(k) {
            if (shouldThrow) throw new Error('Storage blocked');
            return map.has(k) ? map.get(k) : null;
        },
        setItem(k, v) {
            if (shouldThrow) throw new Error('Storage blocked');
            map.set(k, String(v));
        },
        removeItem(k) {
            if (shouldThrow) throw new Error('Storage blocked');
            map.delete(k);
        }
    };
}

function extractMainKdfSection() {
    const start = appJs.indexOf('// DEFAULT ENCRYPTION METHOD PREFERENCE (LOCALSTORAGE)');
    const end = appJs.indexOf("if (document.readyState === 'loading') {", start);
    assert.ok(start !== -1 && end > start, 'Found default KDF and collapsible controller block in app.js');
    return appJs.slice(start, end);
}

function mountMainSandbox(storage) {
    const els = {
        'btn-toggle-max-security': makeEl('btn-toggle-max-security'),
        'max-security-collapsible': makeEl('max-security-collapsible', { classList: makeClassList(['d-none']) }),
        'max-security-chevron': makeEl('max-security-chevron'),
        'encrypt-kdf-select': makeEl('encrypt-kdf-select', { value: '600000' }),
        'encrypt-pqc-mode': makeEl('encrypt-pqc-mode', { value: 'off' }),
        'polyglot-mode-toggle': makeEl('polyglot-mode-toggle', { checked: false }),
        'duress-mode-toggle': makeEl('duress-mode-toggle', { checked: false }),
        'btn-set-default-kdf': makeEl('btn-set-default-kdf'),
        'btn-reset-default-kdf': makeEl('btn-reset-default-kdf', { classList: makeClassList(['d-none']) }),
        'default-kdf-status': makeEl('default-kdf-status'),
        'adv-kdf-pill-badge': makeEl('adv-kdf-pill-badge', { classList: makeClassList(['d-none']) })
    };
    const toasts = [];
    const ctx = {
        console,
        window: {},
        document: { getElementById: (id) => els[id] || null },
        localStorage: storage,
        Event: class Event { constructor(type) { this.type = type; } },
        showToast: (msg, type) => toasts.push({ msg, type })
    };
    vm.createContext(ctx);
    vm.runInContext(extractMainKdfSection(), ctx);
    ctx.initDefaultKdfPreference();
    ctx.initMaxSecurityCollapsible();
    return { ctx, els, toasts };
}

// --- 1. Plain-English labels & strict CSP markup checks ---
const kdfSelectMatch = indexHtml.match(/<select[^>]*id="encrypt-kdf-select"[^>]*>([\s\S]*?)<\/select>/);
assert.ok(kdfSelectMatch, 'index.html contains #encrypt-kdf-select');
const kdfSelectHtml = kdfSelectMatch[1];
assert.ok(kdfSelectHtml.includes('>Standard (Recommended)</option>'), 'Standard plain-English label present');
assert.ok(kdfSelectHtml.includes('>High Security</option>'), 'High Security plain-English label present');
assert.ok(kdfSelectHtml.includes('>Maximum Security</option>'), 'Maximum Security plain-English label present');
assert.ok(kdfSelectHtml.includes('>Ultra (Argon2id)</option>'), 'Ultra (Argon2id) plain-English label present');
assert.ok(!/lakh|\(600k\)|\(1\.2M\)|\(2\.4M\)/i.test(kdfSelectHtml), 'No Lakh or numeric round clutter in #encrypt-kdf-select');

const defaultRowMatch = indexHtml.match(/<div[^>]*id="default-kdf-row"[\s\S]*?<\/div>/);
assert.ok(defaultRowMatch, 'index.html contains #default-kdf-row');
assert.ok(!/\sstyle=|\son[a-z]+=/i.test(defaultRowMatch[0]), 'Zero inline styles or handlers in #default-kdf-row');
assert.ok(indexHtml.includes('id="adv-kdf-pill-badge"'), 'index.html contains #adv-kdf-pill-badge');
assert.ok(stylesCss.includes('.adv-kdf-pill-badge'), 'styles.css styles .adv-kdf-pill-badge');
assert.ok(stylesCss.includes('.default-kdf-row'), 'styles.css styles .default-kdf-row');
assert.ok(stylesCss.includes('flex-shrink: 0;'), 'styles.css protects badge/chevron from mobile clipping');
console.log('  ✔ 1. Plain-English labels, markup IDs, CSS guards, and strict CSP verified');

// --- 2. Init ordering in app.js ---
const readyInitOrder = appJs.indexOf('initDefaultKdfPreference();\r\n        initMaxSecurityCollapsible();') !== -1
    || appJs.indexOf('initDefaultKdfPreference();\n        initMaxSecurityCollapsible();') !== -1;
const immediateInitOrder = appJs.indexOf('initDefaultKdfPreference();\r\n    initMaxSecurityCollapsible();') !== -1
    || appJs.indexOf('initDefaultKdfPreference();\n    initMaxSecurityCollapsible();') !== -1;
assert.ok(readyInitOrder && immediateInitOrder, 'initDefaultKdfPreference() runs before initMaxSecurityCollapsible() in both startup branches');
console.log('  ✔ 2. Startup initialization ordering verified');

// --- 3. Default missing / corrupt / invalid / XSS values ---
for (const badVal of [undefined, '', '100', 'xss<script>', 'null', 'none']) {
    const initMap = badVal === undefined ? {} : { zevsafe_default_kdf: badVal };
    const { ctx, els } = mountMainSandbox(makeStorage(initMap));
    assert.strictEqual(ctx.getSavedDefaultKdf(), '600000', `Invalid value "${badVal}" falls back to 600000`);
    assert.strictEqual(els['encrypt-kdf-select'].value, '600000');
    assert.strictEqual(els['btn-set-default-kdf'].disabled, true);
    assert.strictEqual(els['btn-set-default-kdf'].textContent, 'Saved as default');
    assert.strictEqual(els['btn-reset-default-kdf'].classList.contains('d-none'), true);
    assert.strictEqual(els['adv-kdf-pill-badge'].classList.contains('d-none'), true);
    assert.strictEqual(els['max-security-collapsible'].classList.contains('d-none'), true);
    assert.strictEqual(els['btn-toggle-max-security'].classList.contains('is-active'), false);
}
console.log('  ✔ 3. Missing, invalid, and tampered localStorage values safely fall back to 600000');

// --- 4. Valid modes persist & reload collapsed with pill badge ---
const expectedPills = { '600000': '', '1200000': 'High', '2400000': 'Max', 'argon2id': 'Argon2id' };
for (const mode of ['600000', '1200000', '2400000', 'argon2id']) {
    const storage = makeStorage();
    const first = mountMainSandbox(storage);
    assert.strictEqual(first.ctx.saveDefaultKdf(mode), true, `saveDefaultKdf("${mode}") succeeds`);
    assert.strictEqual(storage.getItem('zevsafe_default_kdf'), mode);
    if (mode === 'argon2id') {
        assert.ok(first.toasts.some((t) => /64 MB RAM/i.test(t.msg)), 'Argon2id default toast includes 64 MB RAM mobile note');
    }

    // Reload simulation
    const reloaded = mountMainSandbox(storage);
    assert.strictEqual(reloaded.els['encrypt-kdf-select'].value, mode);
    assert.strictEqual(reloaded.els['max-security-collapsible'].classList.contains('d-none'), true, `Reload with saved "${mode}" keeps panel collapsed`);
    if (mode === '600000') {
        assert.strictEqual(reloaded.els['btn-toggle-max-security'].classList.contains('is-active'), false);
        assert.strictEqual(reloaded.els['adv-kdf-pill-badge'].classList.contains('d-none'), true);
        assert.strictEqual(reloaded.els['btn-reset-default-kdf'].classList.contains('d-none'), true);
    } else {
        assert.strictEqual(reloaded.els['btn-toggle-max-security'].classList.contains('is-active'), true);
        assert.strictEqual(reloaded.els['adv-kdf-pill-badge'].textContent, expectedPills[mode]);
        assert.strictEqual(reloaded.els['adv-kdf-pill-badge'].classList.contains('d-none'), false);
        assert.strictEqual(reloaded.els['btn-reset-default-kdf'].classList.contains('d-none'), false);
    }
}
console.log('  ✔ 4. All valid KDF modes persist cleanly and keep panel collapsed on reload');

// --- 5. Temporary override does NOT overwrite saved default ---
{
    const storage = makeStorage({ zevsafe_default_kdf: 'argon2id' });
    const { els, ctx } = mountMainSandbox(storage);
    els['encrypt-kdf-select'].value = '600000';
    els['encrypt-kdf-select'].dispatchEvent({ type: 'change' });
    assert.strictEqual(storage.getItem('zevsafe_default_kdf'), 'argon2id', 'Dropdown change does not overwrite saved default');
    assert.strictEqual(els['default-kdf-status'].textContent, 'Default: Ultra (Argon2id)');
    assert.strictEqual(els['btn-set-default-kdf'].disabled, false);
    assert.strictEqual(els['btn-set-default-kdf'].textContent, 'Set as default');
    assert.strictEqual(els['btn-reset-default-kdf'].classList.contains('d-none'), false);
    assert.strictEqual(ctx.saveDefaultKdf('bad-mode'), false, 'Rejects invalid mode in saveDefaultKdf');
    assert.strictEqual(storage.getItem('zevsafe_default_kdf'), 'argon2id');
}
console.log('  ✔ 5. Temporary override preserves saved default and rejects invalid modes');

// --- 6. Reset clears storage and restores Standard ---
{
    const storage = makeStorage({ zevsafe_default_kdf: '2400000' });
    const { els, ctx } = mountMainSandbox(storage);
    assert.strictEqual(ctx.resetDefaultKdf(), true);
    assert.strictEqual(storage.getItem('zevsafe_default_kdf'), null);
    assert.strictEqual(els['encrypt-kdf-select'].value, '600000');
    assert.strictEqual(els['default-kdf-status'].textContent, 'Default: Standard');
    assert.strictEqual(els['btn-reset-default-kdf'].classList.contains('d-none'), true);
    assert.strictEqual(els['adv-kdf-pill-badge'].classList.contains('d-none'), true);
    assert.strictEqual(els['btn-toggle-max-security'].classList.contains('is-active'), false);
}
console.log('  ✔ 6. Reset clears localStorage and restores Standard state');

// --- 7. Post-Quantum interaction (pure & hybrid) ---
{
    const storage = makeStorage({ zevsafe_default_kdf: 'argon2id' });
    const { els } = mountMainSandbox(storage);
    els['encrypt-pqc-mode'].value = 'hybrid';
    els['encrypt-pqc-mode'].dispatchEvent({ type: 'change' });
    assert.strictEqual(els['adv-kdf-pill-badge'].textContent, 'Argon2id · PQ');
    assert.strictEqual(els['btn-set-default-kdf'].disabled, true);

    els['encrypt-pqc-mode'].value = 'pure';
    els['encrypt-pqc-mode'].dispatchEvent({ type: 'change' });
    assert.strictEqual(els['adv-kdf-pill-badge'].textContent, 'PQ');
    assert.strictEqual(els['default-kdf-status'].textContent, 'Not used in Pure ML-KEM-1024 mode');
    assert.strictEqual(els['btn-set-default-kdf'].disabled, true);
}
console.log('  ✔ 7. PQC pure and hybrid modes coordinate badge and button state');

// --- 8. Throwing localStorage (private browsing) fails gracefully ---
{
    const { ctx, els, toasts } = mountMainSandbox(makeStorage({}, true));
    assert.strictEqual(ctx.getSavedDefaultKdf(), '600000');
    assert.strictEqual(ctx.saveDefaultKdf('1200000'), false);
    assert.strictEqual(ctx.resetDefaultKdf(), false);
    assert.ok(toasts.length >= 2, 'Shows warning toast when localStorage throws');
    assert.strictEqual(els['default-kdf-status'].textContent, 'Default: Standard');
}
console.log('  ✔ 8. Blocked/throwing localStorage degrades safely without uncaught errors');

// --- 9. device-power/ Use Recommended + manual picker ---
{
    const dpSelectMatch = dpHtml.match(/<select[^>]*id="dp-default-kdf-select"[^>]*>([\s\S]*?)<\/select>/);
    assert.ok(dpSelectMatch, 'device-power/index.html contains #dp-default-kdf-select');
    assert.ok(dpSelectMatch[1].includes('>Standard (Recommended)</option>'));
    assert.ok(dpSelectMatch[1].includes('>High Security</option>'));
    assert.ok(dpSelectMatch[1].includes('>Maximum Security</option>'));
    assert.ok(dpSelectMatch[1].includes('>Ultra (Argon2id)</option>'));
    assert.ok(!/lakh|\(600k\)|\(1\.2M\)|\(2\.4M\)/i.test(dpSelectMatch[1]), 'No Lakh or numeric round clutter in #dp-default-kdf-select');
    assert.ok(dpHtml.includes('id="btn-use-recommended-kdf"'), 'device-power/index.html contains #btn-use-recommended-kdf');
    assert.ok(dpHtml.includes('id="btn-dp-save-default"'), 'device-power/index.html contains #btn-dp-save-default');
    assert.ok(dpHtml.includes('id="btn-dp-reset-default"'), 'device-power/index.html contains #btn-dp-reset-default');
    assert.ok(!/\son[a-z]+=/i.test(dpHtml), 'No inline event handlers in device-power/index.html');

    // Execute device-power.js with mocked benchmark returning 1200000
    const dpEls = {
        'hardware-hw-info': makeEl('hardware-hw-info'),
        'btn-run-benchmark': makeEl('btn-run-benchmark'),
        'btn-copy-report': makeEl('btn-copy-report'),
        'action-heading': makeEl('action-heading'),
        'action-subtext': makeEl('action-subtext'),
        'btn-use-recommended-kdf': makeEl('btn-use-recommended-kdf'),
        'dp-default-kdf-select': makeEl('dp-default-kdf-select', { value: '600000' }),
        'btn-dp-save-default': makeEl('btn-dp-save-default'),
        'btn-dp-reset-default': makeEl('btn-dp-reset-default', { hidden: true }),
        'dp-default-kdf-status': makeEl('dp-default-kdf-status'),
        'bar-kdf': makeEl('bar-kdf'),
        'bar-enc': makeEl('bar-enc'),
        'bar-dec': makeEl('bar-dec'),
        'tier-title': makeEl('tier-title'),
        'tier-desc': makeEl('tier-desc'),
        'tier-badge-giant': makeEl('tier-badge-giant'),
        'val-enc-speed': makeEl('val-enc-speed'),
        'sub-enc-status': makeEl('sub-enc-status'),
        'val-dec-speed': makeEl('val-dec-speed'),
        'sub-dec-status': makeEl('sub-dec-status'),
        'val-kdf-latency': makeEl('val-kdf-latency'),
        'sub-kdf-status': makeEl('sub-kdf-status'),
        'row-kdf-600-val': makeEl('row-kdf-600-val'),
        'row-kdf-600-sub': makeEl('row-kdf-600-sub'),
        'row-kdf-600-rating': makeEl('row-kdf-600-rating'),
        'row-kdf-1200-val': makeEl('row-kdf-1200-val'),
        'row-kdf-1200-sub': makeEl('row-kdf-1200-sub'),
        'row-kdf-1200-rating': makeEl('row-kdf-1200-rating'),
        'row-kdf-2400-val': makeEl('row-kdf-2400-val'),
        'row-kdf-2400-sub': makeEl('row-kdf-2400-sub'),
        'row-kdf-2400-rating': makeEl('row-kdf-2400-rating'),
        'rec-box': makeEl('rec-box'),
        'rec-title': makeEl('rec-title'),
        'rec-body': makeEl('rec-body')
    };
    const storage = makeStorage();
    let domReadyCb = null;
    const dpCtx = {
        console,
        navigator: { hardwareConcurrency: 8 },
        window: { addEventListener: () => {} },
        document: {
            getElementById: (id) => dpEls[id] || null,
            addEventListener: (ev, cb) => { if (ev === 'DOMContentLoaded') domReadyCb = cb; }
        },
        localStorage: storage,
        DeviceBenchmark: {
            runFullBenchmark: async () => ({
                timestamp: '2026-12-28T06:00:00Z',
                hardware: { logicalCores: 8 },
                tier: { title: 'Class S', description: 'Fast', badge: 'S', color: '#34d399' },
                aes: { encryptSpeedMBps: 900, decryptSpeedMBps: 880, encMs: 10, decMs: 10 },
                kdf: {
                    600000: { elapsedMs: 150, roundsPerSec: 4000000 },
                    1200000: { elapsedMs: 300, roundsPerSec: 4000000 },
                    2400000: { elapsedMs: 600, roundsPerSec: 4000000 }
                },
                recommendation: { recommendedRounds: 1200000, recommendedTierName: '1,200,000 Rounds (Hardened)', reason: 'Fast CPU' }
            })
        }
    };
    vm.createContext(dpCtx);
    vm.runInContext(dpJs, dpCtx);
    domReadyCb();

    (async () => {
        const clickHandlers = [];
        // Re-trigger via direct async call: dispatchEvent runs listener
        dpEls['btn-run-benchmark'].dispatchEvent({ type: 'click' });
        await new Promise((r) => setTimeout(r, 20));

        assert.strictEqual(dpEls['rec-title'].textContent, 'Recommendation: Use High Security');
        assert.strictEqual(dpEls['btn-use-recommended-kdf'].disabled, false);

        // Click "Use Recommended"
        dpEls['btn-use-recommended-kdf'].dispatchEvent({ type: 'click' });
        assert.strictEqual(storage.getItem('zevsafe_default_kdf'), '1200000');
        assert.strictEqual(dpEls['btn-use-recommended-kdf'].disabled, true);
        assert.strictEqual(dpEls['btn-use-recommended-kdf'].textContent, 'Using Recommended');
        assert.strictEqual(dpEls['btn-dp-reset-default'].hidden, false);

        // User changes manually to Argon2id
        dpEls['dp-default-kdf-select'].value = 'argon2id';
        dpEls['dp-default-kdf-select'].dispatchEvent({ type: 'change' });
        assert.strictEqual(dpEls['btn-dp-save-default'].disabled, false);
        dpEls['btn-dp-save-default'].dispatchEvent({ type: 'click' });
        assert.strictEqual(storage.getItem('zevsafe_default_kdf'), 'argon2id');
        assert.ok(/64 MB RAM/i.test(dpEls['dp-default-kdf-status'].textContent));
        assert.strictEqual(dpEls['btn-use-recommended-kdf'].disabled, false);

        // Reset back to Standard
        dpEls['btn-dp-reset-default'].dispatchEvent({ type: 'click' });
        assert.strictEqual(storage.getItem('zevsafe_default_kdf'), null);
        assert.strictEqual(dpEls['dp-default-kdf-select'].value, '600000');
        assert.strictEqual(dpEls['btn-dp-reset-default'].hidden, true);
        console.log('  ✔ 9. /device-power/ Use Recommended, manual change, and Reset share zevsafe_default_kdf');

        // --- 10. Startup block must appear after KDF const declarations (no TDZ on defer) ---
        const startupIdx = appJs.indexOf('initDefaultKdfPreference();\r\n        initMaxSecurityCollapsible();') !== -1
            ? appJs.indexOf('initDefaultKdfPreference();\r\n        initMaxSecurityCollapsible();')
            : appJs.indexOf('initDefaultKdfPreference();\n        initMaxSecurityCollapsible();');
        assert.ok(startupIdx !== -1, 'Found initDefaultKdfPreference() startup call in app.js');
        const immediateIdx = appJs.indexOf('initDefaultKdfPreference();\r\n    initMaxSecurityCollapsible();') !== -1
            ? appJs.indexOf('initDefaultKdfPreference();\r\n    initMaxSecurityCollapsible();')
            : appJs.indexOf('initDefaultKdfPreference();\n    initMaxSecurityCollapsible();');
        assert.ok(immediateIdx !== -1, 'Found immediate initDefaultKdfPreference() startup call in app.js');
        for (const decl of [
            'const DEFAULT_KDF_STORAGE_KEY =',
            'const ALLOWED_KDF_MODES =',
            'const DEFAULT_KDF_LABELS ='
        ]) {
            const declIdx = appJs.indexOf(decl);
            assert.ok(declIdx !== -1, `Found declaration: ${decl}`);
            assert.ok(declIdx < startupIdx && declIdx < immediateIdx, `${decl} must be declared before the readyState startup block to avoid TDZ ReferenceError with defer`);
        }
        console.log('  ✔ 10. Startup readyState block executes after DEFAULT_KDF_* declarations (no TDZ)');

        console.log('\n===============================================================');
        console.log('  ALL 10/10 DEFAULT ENCRYPTION METHOD TESTS PASSED (100%)      ');
        console.log('===============================================================');
    })().catch((err) => {
        console.error('Test failure:', err);
        process.exit(1);
    });
}
