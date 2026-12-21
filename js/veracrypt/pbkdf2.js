/**
 * ZevSafe — VeraCrypt PBKDF2-HMAC-SHA-512 Key Derivation
 * js/veracrypt/pbkdf2.js
 *
 * Uses native WebCrypto (globalThis.crypto.subtle in browsers or
 * require('crypto').webcrypto.subtle in Node) for fast, zero-dependency
 * PBKDF2-HMAC-SHA-512 derivation of 64-byte VeraCrypt header keys.
 *
 * Iteration count rules (VeraCrypt non-boot volume specification):
 *   - Blank / null / undefined / 0 PIM -> 500,000 iterations
 *   - Positive integer PIM -> 15,000 + (PIM * 1,000) iterations
 *
 * UMD exports:
 *   Node CommonJS: require('./pbkdf2.js')
 *   Browser global: window.ZevVeraCryptPBKDF2 / globalThis.ZevVeraCryptPBKDF2
 */

(function (root, factory) {
    'use strict';
    let nodeWebCrypto = null;
    if (typeof module === 'object' && typeof module.exports === 'object') {
        try {
            const nodeCrypto = require('crypto');
            nodeWebCrypto = nodeCrypto && nodeCrypto.webcrypto ? nodeCrypto.webcrypto : null;
        } catch (_err) {
            nodeWebCrypto = null;
        }
        module.exports = factory(nodeWebCrypto);
    } else {
        const api = factory(null);
        root.ZevVeraCryptPBKDF2 = api;
        if (typeof globalThis !== 'undefined') {
            globalThis.ZevVeraCryptPBKDF2 = api;
        }
    }
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function (nodeWebCrypto) {
    'use strict';

    const DEFAULT_ITERATIONS = 500000;
    const MAX_PASSWORD_BYTES = 128;
    const SALT_SIZE = 64;
    const DERIVED_KEY_BITS = 512; // 64 bytes (32B AES key + 32B XTS tweak key)
    const MAX_PIM = 100000; // 100,015,000 rounds (strictly <= 0xFFFFFFFF WebIDL uint32 limit)

    function getSubtle() {
        if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) {
            return globalThis.crypto.subtle;
        }
        if (nodeWebCrypto && nodeWebCrypto.subtle) {
            return nodeWebCrypto.subtle;
        }
        throw new Error('WebCrypto subtle API is unavailable in this environment.');
    }

    /**
     * Resolve VeraCrypt PBKDF2-HMAC-SHA-512 iteration count from optional PIM.
     * Blank / null / undefined / 0 -> 500,000.
     * Positive integer -> 15,000 + PIM * 1,000.
     */
    function getIterations(pim) {
        if (pim === undefined || pim === null) {
            return DEFAULT_ITERATIONS;
        }
        let value = pim;
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed === '') {
                return DEFAULT_ITERATIONS;
            }
            if (!/^\d+$/.test(trimmed)) {
                throw new RangeError('PIM must be a positive integer (or blank/0 for default 500,000 iterations).');
            }
            value = Number(trimmed);
        }
        if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
            throw new RangeError('PIM must be a positive integer (or blank/0 for default 500,000 iterations).');
        }
        if (value === 0) {
            return DEFAULT_ITERATIONS;
        }
        if (value < 0 || !Number.isSafeInteger(value)) {
            throw new RangeError('PIM must be a positive integer (or blank/0 for default 500,000 iterations).');
        }
        if (value > MAX_PIM) {
            throw new RangeError(
                'PIM exceeds maximum supported value of ' + MAX_PIM.toLocaleString('en-US') +
                ' (' + (15000 + MAX_PIM * 1000).toLocaleString('en-US') + ' PBKDF2-HMAC-SHA-512 rounds).'
            );
        }
        return 15000 + value * 1000;
    }

    /**
     * Derive 64-byte VeraCrypt header key material (AES-256 + XTS tweak key)
     * via PBKDF2-HMAC-SHA-512.
     */
    async function deriveHeaderKeys(passwordBytes, salt64, pim, onProgress) {
        if (!(passwordBytes instanceof Uint8Array)) {
            throw new TypeError('passwordBytes must be a Uint8Array.');
        }
        if (passwordBytes.byteLength > MAX_PASSWORD_BYTES) {
            throw new RangeError(
                'Password exceeds VeraCrypt maximum of ' + MAX_PASSWORD_BYTES +
                ' UTF-8 bytes (got ' + passwordBytes.byteLength + ').'
            );
        }
        if (!(salt64 instanceof Uint8Array)) {
            throw new TypeError('salt64 must be a Uint8Array.');
        }
        if (salt64.byteLength !== SALT_SIZE) {
            throw new RangeError('Salt must be exactly ' + SALT_SIZE + ' bytes (got ' + salt64.byteLength + ').');
        }

        const iterations = getIterations(pim);
        const subtle = getSubtle();

        const pwCopy = new Uint8Array(passwordBytes.byteLength);
        const saltCopy = new Uint8Array(SALT_SIZE);

        try {
            pwCopy.set(passwordBytes);
            saltCopy.set(salt64);

            if (typeof onProgress === 'function') {
                onProgress({
                    phase: 'pbkdf2',
                    progress: 0,
                    iterations: iterations,
                    message: 'Deriving header key (' + iterations.toLocaleString('en-US') + ' PBKDF2-HMAC-SHA-512 rounds)…'
                });
            }

            const baseKey = await subtle.importKey(
                'raw',
                pwCopy,
                'PBKDF2',
                false,
                ['deriveBits']
            );

            const derivedBits = await subtle.deriveBits(
                {
                    name: 'PBKDF2',
                    hash: 'SHA-512',
                    salt: saltCopy,
                    iterations: iterations
                },
                baseKey,
                DERIVED_KEY_BITS
            );

            if (typeof onProgress === 'function') {
                onProgress({
                    phase: 'pbkdf2',
                    progress: 1,
                    iterations: iterations,
                    message: 'Header key derived.'
                });
            }

            return new Uint8Array(derivedBits);
        } finally {
            pwCopy.fill(0);
            saltCopy.fill(0);
        }
    }

    return {
        DEFAULT_ITERATIONS: DEFAULT_ITERATIONS,
        MAX_PIM: MAX_PIM,
        getIterations: getIterations,
        deriveHeaderKeys: deriveHeaderKeys
    };
}));
