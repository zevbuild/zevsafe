/**
 * ZevSafe — Post-Quantum Container Envelope & Armored Keyfile Engine
 * js/pqc-envelope.js
 *
 * Implements:
 * 1. Binary PQC Trailer Envelope (`PQ1\0`, 18-byte header + ML-KEM-1024 ciphertext):
 *    [ Magic 'PQ1\0' (4B) | Version 0x01 (1B) | SuiteID (1B) | KdfMode (1B) | Reserved (1B) |
 *      CtLen uint16 BE (2B) | KeyFp (8B) | Ciphertext (1568B) ]
 *    Total size for ML-KEM-1024: 1,586 bytes.
 * 2. Armored `.zpk` public key encoder / decoder.
 * 3. Passphrase-protected `.zsk` secret key encoder / decoder (Argon2id + AES-256-GCM).
 *
 * Zero external dependencies. 100% client-side, air-gapped.
 */

(function (root, factory) {
    if (typeof module === 'object' && typeof module.exports === 'object') {
        module.exports = factory();
    } else {
        const exports = factory();
        root.PqcEnvelope = exports;
        if (typeof globalThis !== 'undefined') {
            globalThis.PqcEnvelope = exports;
        }
    }
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    // =========================================================================
    // CONSTANTS & SUITE DEFINITIONS
    // =========================================================================

    const PQC_MAGIC = new Uint8Array([0x50, 0x51, 0x31, 0x00]); // 'PQ1\0'
    const PQC_VERSION = 0x01;
    const PQC_HEADER_SIZE = 18; // 4 + 1 + 1 + 1 + 1 + 2 + 8

    /** Suite IDs */
    const PQC_SUITE_MLKEM1024_PURE = 0x01;
    const PQC_SUITE_MLKEM1024_HYBRID = 0x02;

    /** KDF Mode IDs stored in PQC envelope */
    const PQC_KDF_NONE = 0x00;
    const PQC_KDF_PBKDF2_SHA512 = 0x01;
    const PQC_KDF_ARGON2ID = 0x02;

    /** Standard ML-KEM-1024 ciphertext length */
    const MLKEM1024_CT_LEN = 1568;
    const MLKEM1024_PK_LEN = 1568;
    const MLKEM1024_SK_LEN = 3168;
    const MLKEM1024_ENVELOPE_SIZE = PQC_HEADER_SIZE + MLKEM1024_CT_LEN; // 1586 bytes

    /** Keyfile ASCII armor markers */
    const PK_ARMOR_BEGIN = '-----BEGIN ZEVSAFE ML-KEM-1024 PUBLIC KEY-----';
    const PK_ARMOR_END   = '-----END ZEVSAFE ML-KEM-1024 PUBLIC KEY-----';
    const SK_ARMOR_BEGIN = '-----BEGIN ZEVSAFE ML-KEM-1024 ENCRYPTED SECRET KEY-----';
    const SK_ARMOR_END   = '-----END ZEVSAFE ML-KEM-1024 ENCRYPTED SECRET KEY-----';

    /** Encrypted secret key blob header: 'ZSK1' (4B) | KdfMode (1B) | Flags (1B) | Param (4B) | Salt (32B) | IV (12B) = 54B */
    const ZSK_MAGIC = new Uint8Array([0x5A, 0x53, 0x4B, 0x31]);
    const ZSK_HEADER_SIZE = 54;
    const ZSK_FLAG_ARGON2ID = 0x01;
    const ZSK_FLAG_PBKDF2 = 0x02;

    /** ZSK1 KDF policy bounds (Contract #2) */
    const PBKDF2_DEFAULT_ITERATIONS = 600000;
    const PBKDF2_MIN_ITERATIONS = 100000;
    const PBKDF2_MAX_ITERATIONS = 10000000;
    const ARGON2ID_DEFAULT_MEMORY = 65536;
    const ARGON2ID_MIN_MEMORY = 65536;
    const ARGON2ID_MAX_MEMORY = 262144;
    const ARGON2ID_FIXED_TIME = 3;
    const ARGON2ID_FIXED_PARALLELISM = 4;

    function toUint8Array(input, label) {
        if (input instanceof Uint8Array) return input;
        if (input instanceof ArrayBuffer || Object.prototype.toString.call(input) === '[object ArrayBuffer]') {
            return new Uint8Array(input);
        }
        if (ArrayBuffer.isView(input)) {
            return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        }
        throw new TypeError(`${label || 'Input'} must be a Uint8Array, ArrayBuffer, or ArrayBuffer view`);
    }

    function constantTimeEqual(a, b) {
        if (a.byteLength !== b.byteLength) return false;
        let diff = 0;
        for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
        return diff === 0;
    }

    function isValidSuiteAndKdf(suiteId, kdfMode) {
        return (suiteId === PQC_SUITE_MLKEM1024_PURE && kdfMode === PQC_KDF_NONE) ||
            (suiteId === PQC_SUITE_MLKEM1024_HYBRID && (kdfMode === PQC_KDF_PBKDF2_SHA512 || kdfMode === PQC_KDF_ARGON2ID));
    }

    function sanitizeLabel(label) {
        if (typeof label !== 'string') return '';
        return label.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 64);
    }

    function getSubtleCrypto() {
        if (typeof crypto !== 'undefined' && crypto.subtle) return crypto.subtle;
        if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) return globalThis.crypto.subtle;
        if (typeof window !== 'undefined' && window.crypto && window.crypto.subtle) return window.crypto.subtle;
        throw new Error('Web Crypto API (subtle) is not available in this environment');
    }

    function getRandomValues(arr) {
        if (typeof crypto !== 'undefined' && crypto.getRandomValues) return crypto.getRandomValues(arr);
        if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.getRandomValues) return globalThis.crypto.getRandomValues(arr);
        if (typeof window !== 'undefined' && window.crypto && window.crypto.getRandomValues) return window.crypto.getRandomValues(arr);
        throw new Error('Web Crypto getRandomValues is not available in this environment');
    }

    function getArgon2id() {
        if (typeof Argon2id !== 'undefined') return Argon2id;
        if (typeof globalThis !== 'undefined' && globalThis.Argon2id) return globalThis.Argon2id;
        if (typeof window !== 'undefined' && window.Argon2id) return window.Argon2id;
        if (typeof self !== 'undefined' && self.Argon2id) return self.Argon2id;
        if (typeof require === 'function') {
            try { return require('./argon2id.js'); } catch (_) {}
            try { return require('../js/argon2id.js'); } catch (_) {}
        }
        throw new Error('Argon2id engine is not available in this environment');
    }

    function getMLKEM() {
        if (typeof MLKEM !== 'undefined') return MLKEM;
        if (typeof globalThis !== 'undefined' && globalThis.MLKEM) return globalThis.MLKEM;
        if (typeof window !== 'undefined' && window.MLKEM) return window.MLKEM;
        if (typeof self !== 'undefined' && self.MLKEM) return self.MLKEM;
        if (typeof require === 'function') {
            try { return require('./ml-kem.js'); } catch (_) {}
            try { return require('../js/ml-kem.js'); } catch (_) {}
        }
        throw new Error('MLKEM module is not available in this environment');
    }

    function createOperationError(message) {
        if (typeof DOMException !== 'undefined') return new DOMException(message, 'OperationError');
        const err = new Error(message);
        err.name = 'OperationError';
        return err;
    }

    function bytesToBase64(bytes) {
        if (typeof Buffer !== 'undefined') {
            return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
        }
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
    }

    function base64ToBytes(b64) {
        const clean = b64.replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
            throw createOperationError('Invalid Base64 encoding in PQC keyfile');
        }
        let out;
        if (typeof Buffer !== 'undefined') {
            const buf = Buffer.from(clean, 'base64');
            out = new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
        } else {
            const binary = atob(clean);
            out = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        }
        if (bytesToBase64(out) !== clean) {
            throw createOperationError('Non-canonical Base64 encoding in PQC keyfile');
        }
        return out;
    }

    function wrapLines(str, width = 64) {
        const lines = [];
        for (let i = 0; i < str.length; i += width) lines.push(str.slice(i, i + width));
        return lines.join('\n');
    }

    function formatFingerprint(fpBytes) {
        if (fpBytes === null || fpBytes === undefined) return '';
        const bytes = toUint8Array(fpBytes, 'fpBytes');
        if (bytes.byteLength < 8) return '';
        let hex = '';
        for (let i = 0; i < 8; i++) hex += bytes[i].toString(16).toUpperCase().padStart(2, '0');
        return hex.match(/.{1,4}/g).join('-');
    }

    function extractArmorHeaderAndBody(text, beginMarker, endMarker, labelForError) {
        const firstBegin = text.indexOf(beginMarker);
        const firstEnd = text.indexOf(endMarker);
        if (firstBegin === -1 || firstEnd === -1 || firstEnd <= firstBegin) {
            throw createOperationError(`Invalid ZevSafe ${labelForError} armor headers`);
        }
        if (text.indexOf(beginMarker, firstBegin + beginMarker.length) !== -1) {
            throw createOperationError(`Invalid ZevSafe ${labelForError}: multiple BEGIN markers found`);
        }
        if (text.indexOf(endMarker, firstEnd + endMarker.length) !== -1) {
            throw createOperationError(`Invalid ZevSafe ${labelForError}: multiple END markers found`);
        }
        const inner = text.slice(firstBegin + beginMarker.length, firstEnd);
        const lines = inner.split(/\r?\n/);
        let i = 0;
        if (lines.length > 0 && lines[0] === '') {
            i = 1;
        } else {
            throw createOperationError(`Invalid ZevSafe ${labelForError}: unexpected content on BEGIN marker line`);
        }
        const headers = Object.create(null);
        const b64Lines = [];
        let inBody = false;
        let sawTrailingBlank = false;
        for (; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (!inBody) {
                if (trimmed === '') {
                    inBody = true;
                    continue;
                }
                const colonIdx = trimmed.indexOf(':');
                if (colonIdx === -1) {
                    throw createOperationError(`Invalid ZevSafe ${labelForError}: malformed header line`);
                }
                const key = trimmed.slice(0, colonIdx).trim();
                const val = trimmed.slice(colonIdx + 1).trim();
                if (!/^[A-Za-z0-9-]+$/.test(key)) {
                    throw createOperationError(`Invalid ZevSafe ${labelForError}: invalid header key`);
                }
                const lowerKey = key.toLowerCase();
                if (Object.prototype.hasOwnProperty.call(headers, lowerKey)) {
                    throw createOperationError(`Invalid ZevSafe ${labelForError}: duplicate header "${key}"`);
                }
                headers[lowerKey] = val;
            } else {
                if (trimmed === '') {
                    if (b64Lines.length > 0) sawTrailingBlank = true;
                    continue;
                }
                if (sawTrailingBlank) {
                    throw createOperationError(`Invalid ZevSafe ${labelForError}: unexpected blank line in Base64 body`);
                }
                if (!/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
                    throw createOperationError(`Invalid ZevSafe ${labelForError}: invalid characters in Base64 body`);
                }
                b64Lines.push(trimmed);
            }
        }
        if (b64Lines.length === 0) {
            throw createOperationError(`Invalid ZevSafe ${labelForError}: empty Base64 payload`);
        }
        return { headers, b64: b64Lines.join('') };
    }

    // =========================================================================
    // BINARY PQC TRAILER ENVELOPE (PQ1\0)
    // =========================================================================

    function encodePqcEnvelope(params = {}) {
        if (!params || typeof params !== 'object') {
            throw new TypeError('Envelope parameters object is required');
        }
        const { suiteId, keyFp, ciphertext } = params;
        let { kdfMode } = params;
        if (suiteId !== PQC_SUITE_MLKEM1024_PURE && suiteId !== PQC_SUITE_MLKEM1024_HYBRID) {
            throw new RangeError(`Unsupported PQC suiteId: ${suiteId}`);
        }
        if (kdfMode === undefined) {
            if (suiteId === PQC_SUITE_MLKEM1024_PURE) {
                kdfMode = PQC_KDF_NONE;
            } else {
                throw new RangeError('Explicit kdfMode (0x01 PBKDF2 or 0x02 Argon2id) is required for Hybrid PQC suite');
            }
        }
        if (kdfMode !== PQC_KDF_NONE && kdfMode !== PQC_KDF_PBKDF2_SHA512 && kdfMode !== PQC_KDF_ARGON2ID) {
            throw new RangeError(`Unsupported PQC kdfMode: ${kdfMode}`);
        }
        if (!isValidSuiteAndKdf(suiteId, kdfMode)) {
            throw new RangeError(`Invalid PQC suiteId/kdfMode combination: suiteId=${suiteId}, kdfMode=${kdfMode}`);
        }
        const fpBytes = toUint8Array(keyFp, 'keyFp');
        if (fpBytes.byteLength < 8) {
            throw new TypeError('keyFp must be at least 8 bytes');
        }
        const ct = toUint8Array(ciphertext, 'ciphertext');
        if (ct.byteLength !== MLKEM1024_CT_LEN) {
            throw new RangeError(`Invalid ML-KEM-1024 ciphertext length: ${ct.byteLength} (expected ${MLKEM1024_CT_LEN})`);
        }

        const out = new Uint8Array(PQC_HEADER_SIZE + ct.byteLength);
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        out.set(PQC_MAGIC, 0);
        out[4] = PQC_VERSION;
        out[5] = suiteId & 0xff;
        out[6] = kdfMode & 0xff;
        out[7] = 0x00; // reserved
        view.setUint16(8, ct.byteLength, false);
        out.set(fpBytes.subarray(0, 8), 10);
        out.set(ct, PQC_HEADER_SIZE);
        return out;
    }

    function isPqcEnvelopeMagic(bytes) {
        if (bytes === null || bytes === undefined) return false;
        const b = toUint8Array(bytes, 'bytes');
        if (b.byteLength < 4) return false;
        return b[0] === PQC_MAGIC[0] && b[1] === PQC_MAGIC[1] && b[2] === PQC_MAGIC[2] && b[3] === PQC_MAGIC[3];
    }

    function parsePqcEnvelope(bytes) {
        if (bytes === null || bytes === undefined) {
            throw createOperationError('Invalid PQC envelope: buffer too small for header');
        }
        const arr = toUint8Array(bytes, 'bytes');
        if (arr.byteLength < PQC_HEADER_SIZE) {
            throw createOperationError('Invalid PQC envelope: buffer too small for header');
        }
        if (!isPqcEnvelopeMagic(arr)) {
            throw createOperationError('Invalid PQC envelope: bad magic identifier (expected PQ1\\0)');
        }
        const version = arr[4];
        if (version !== PQC_VERSION) {
            throw createOperationError(`Unsupported PQC envelope version: ${version}`);
        }
        const suiteId = arr[5];
        if (suiteId !== PQC_SUITE_MLKEM1024_PURE && suiteId !== PQC_SUITE_MLKEM1024_HYBRID) {
            throw createOperationError(`Unsupported PQC suite ID: ${suiteId}`);
        }
        const kdfMode = arr[6];
        if (kdfMode !== PQC_KDF_NONE && kdfMode !== PQC_KDF_PBKDF2_SHA512 && kdfMode !== PQC_KDF_ARGON2ID) {
            throw createOperationError(`Unsupported PQC KDF mode: ${kdfMode}`);
        }
        if (!isValidSuiteAndKdf(suiteId, kdfMode)) {
            throw createOperationError(`Invalid PQC suite/KDF combination: suiteId=${suiteId}, kdfMode=${kdfMode}`);
        }
        if (arr[7] !== 0x00) {
            throw createOperationError(`Invalid PQC envelope: non-zero reserved byte (${arr[7]})`);
        }
        const view = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
        const ctLen = view.getUint16(8, false);
        if (ctLen !== MLKEM1024_CT_LEN) {
            throw createOperationError(`Invalid PQC ciphertext length: ${ctLen} (expected ${MLKEM1024_CT_LEN})`);
        }
        const totalLength = PQC_HEADER_SIZE + ctLen;
        if (arr.byteLength < totalLength) {
            throw createOperationError('Invalid PQC envelope: ciphertext is truncated');
        }
        const keyFp = arr.slice(10, 18);
        const ciphertext = arr.slice(PQC_HEADER_SIZE, totalLength);
        return {
            version,
            suiteId,
            kdfMode,
            isHybrid: suiteId === PQC_SUITE_MLKEM1024_HYBRID,
            ctLen,
            keyFp,
            keyFpFormatted: formatFingerprint(keyFp),
            ciphertext,
            totalLength
        };
    }

    // =========================================================================
    // ARMORED PUBLIC KEY (.zpk) & ENCRYPTED SECRET KEY (.zsk)
    // =========================================================================

    function armorPublicKey(publicKey, label = '') {
        const pk = toUint8Array(publicKey, 'publicKey');
        if (pk.byteLength !== MLKEM1024_PK_LEN) {
            throw new RangeError(`Invalid ML-KEM-1024 public key length: ${pk.byteLength} (expected ${MLKEM1024_PK_LEN})`);
        }
        const fp = getMLKEM().publicKeyFingerprint(pk).formatted;
        const lines = [PK_ARMOR_BEGIN, `Fingerprint: ${fp}`];
        if (label && typeof label === 'string') {
            const safeLabel = sanitizeLabel(label.replace(/[\r\n]+/g, ' '));
            if (safeLabel) lines.push(`Label: ${safeLabel}`);
        }
        lines.push('');
        lines.push(wrapLines(bytesToBase64(pk), 64));
        lines.push(PK_ARMOR_END);
        return lines.join('\n') + '\n';
    }

    function parsePublicKeyArmor(text) {
        if (typeof text !== 'string') throw createOperationError('Public key file must be text');
        const { headers, b64 } = extractArmorHeaderAndBody(text, PK_ARMOR_BEGIN, PK_ARMOR_END, '.zpk public key');
        const label = sanitizeLabel(headers.label);
        const pk = base64ToBytes(b64);
        if (pk.byteLength !== MLKEM1024_PK_LEN) {
            throw createOperationError(`Invalid ML-KEM-1024 public key size: ${pk.byteLength} bytes (expected ${MLKEM1024_PK_LEN})`);
        }
        const mlkem = getMLKEM();
        if (!mlkem.validatePublicKey(pk)) {
            throw createOperationError('Invalid ML-KEM-1024 public key: modulus check failed');
        }
        const fp = mlkem.publicKeyFingerprint(pk);
        return { publicKey: pk, fingerprint: fp, label };
    }

    async function deriveZskWrappingKey(password, salt, useArgon2id, paramValue, deriveRawKey) {
        const subtle = getSubtleCrypto();
        const enc = new TextEncoder();
        const pwBytes = enc.encode(password);
        let rawBits = null;
        try {
            if (useArgon2id) {
                const m = paramValue;
                const t = ARGON2ID_FIXED_TIME;
                const p = ARGON2ID_FIXED_PARALLELISM;
                if (typeof m !== 'number' || !Number.isInteger(m) || m < ARGON2ID_MIN_MEMORY || m > ARGON2ID_MAX_MEMORY) {
                    throw createOperationError(`Invalid Argon2id memory parameter in .zsk: ${m} KiB (expected ${ARGON2ID_MIN_MEMORY}..${ARGON2ID_MAX_MEMORY})`);
                }
                if (deriveRawKey !== undefined) {
                    if (typeof deriveRawKey !== 'function') {
                        throw new TypeError('options.deriveRawKey must be a function');
                    }
                    const pwCopy = new Uint8Array(pwBytes);
                    const saltCopy = new Uint8Array(salt);
                    let result;
                    try {
                        result = await deriveRawKey(pwCopy, saltCopy, { m, t, p, hashLen: 32 });
                    } finally {
                        if (pwCopy.byteLength > 0) pwCopy.fill(0);
                        if (saltCopy.byteLength > 0) saltCopy.fill(0);
                    }
                    rawBits = toUint8Array(result, 'deriveRawKey result');
                    if (rawBits.byteLength !== 32) {
                        throw new RangeError(`deriveRawKey must return exactly 32 bytes (got ${rawBits.byteLength})`);
                    }
                } else {
                    const result = await getArgon2id().hash(pwBytes, salt, { m, t, p, hashLen: 32 });
                    rawBits = toUint8Array(result, 'Argon2id hash result');
                    if (rawBits.byteLength !== 32) {
                        throw new RangeError(`Argon2id hash must return exactly 32 bytes (got ${rawBits.byteLength})`);
                    }
                }
            } else {
                if (typeof paramValue !== 'number' || !Number.isInteger(paramValue) || paramValue < PBKDF2_MIN_ITERATIONS || paramValue > PBKDF2_MAX_ITERATIONS) {
                    throw createOperationError(`Invalid PBKDF2 iteration count: ${paramValue} (expected ${PBKDF2_MIN_ITERATIONS}..${PBKDF2_MAX_ITERATIONS})`);
                }
                const km = await subtle.importKey('raw', pwBytes, { name: 'PBKDF2' }, false, ['deriveBits']);
                const derived = await subtle.deriveBits(
                    { name: 'PBKDF2', salt, iterations: paramValue, hash: 'SHA-512' },
                    km,
                    256
                );
                rawBits = new Uint8Array(derived);
            }
            return await subtle.importKey('raw', rawBits, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        } finally {
            if (pwBytes.byteLength > 0) pwBytes.fill(0);
            if (rawBits && rawBits.byteLength > 0) rawBits.fill(0);
        }
    }

    async function encryptSecretKey(secretKey, password, options = {}) {
        const sk = toUint8Array(secretKey, 'secretKey');
        if (sk.byteLength !== MLKEM1024_SK_LEN) {
            throw new RangeError(`Invalid ML-KEM-1024 secret key length: ${sk.byteLength} (expected ${MLKEM1024_SK_LEN})`);
        }
        if (typeof password !== 'string' || password.length === 0) {
            throw new TypeError('A non-empty password is required to protect the ML-KEM-1024 secret key');
        }
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
            throw new TypeError('options must be an object');
        }
        if (options.kdf !== undefined && options.kdf !== 'argon2id' && options.kdf !== 'pbkdf2') {
            throw new RangeError(`Unsupported .zsk KDF: ${options.kdf}`);
        }
        if (options.deriveRawKey !== undefined && typeof options.deriveRawKey !== 'function') {
            throw new TypeError('options.deriveRawKey must be a function');
        }

        const mlkem = getMLKEM();
        const ekPKE = sk.subarray(1536, 3104);
        if (!mlkem.validatePublicKey(ekPKE)) {
            throw new RangeError('Invalid ML-KEM-1024 secret key: embedded public key modulus check failed');
        }
        const hEk = mlkem.sha3_256(ekPKE);
        if (!constantTimeEqual(hEk, sk.subarray(3104, 3136))) {
            throw new RangeError('Invalid ML-KEM-1024 secret key: embedded public key hash check failed');
        }

        const useArgon2id = options.kdf !== 'pbkdf2';
        let paramValue;
        if (useArgon2id) {
            const ap = options.argonParams !== undefined ? options.argonParams : {};
            if (!ap || typeof ap !== 'object' || Array.isArray(ap)) {
                throw new TypeError('options.argonParams must be an object');
            }
            const m = ap.m !== undefined ? ap.m : ARGON2ID_DEFAULT_MEMORY;
            const t = ap.t !== undefined ? ap.t : ARGON2ID_FIXED_TIME;
            const p = ap.p !== undefined ? ap.p : ARGON2ID_FIXED_PARALLELISM;
            if (typeof m !== 'number' || !Number.isInteger(m) || m < ARGON2ID_MIN_MEMORY || m > ARGON2ID_MAX_MEMORY) {
                throw new RangeError(`Argon2id memory m must be an integer between ${ARGON2ID_MIN_MEMORY} and ${ARGON2ID_MAX_MEMORY} KiB`);
            }
            if (t !== ARGON2ID_FIXED_TIME) {
                throw new RangeError(`Argon2id time cost t must be ${ARGON2ID_FIXED_TIME} for ZSK1 format`);
            }
            if (p !== ARGON2ID_FIXED_PARALLELISM) {
                throw new RangeError(`Argon2id parallelism p must be ${ARGON2ID_FIXED_PARALLELISM} for ZSK1 format`);
            }
            paramValue = m;
        } else {
            const iterations = options.iterations !== undefined ? options.iterations : PBKDF2_DEFAULT_ITERATIONS;
            if (typeof iterations !== 'number' || !Number.isInteger(iterations) || iterations < PBKDF2_MIN_ITERATIONS || iterations > PBKDF2_MAX_ITERATIONS) {
                throw new RangeError(`PBKDF2 iterations must be an integer between ${PBKDF2_MIN_ITERATIONS} and ${PBKDF2_MAX_ITERATIONS}`);
            }
            paramValue = iterations;
        }

        const salt = getRandomValues(new Uint8Array(32));
        const iv = getRandomValues(new Uint8Array(12));
        const header = new Uint8Array(ZSK_HEADER_SIZE);
        const hView = new DataView(header.buffer, header.byteOffset, header.byteLength);
        header.set(ZSK_MAGIC, 0);
        header[4] = useArgon2id ? ZSK_FLAG_ARGON2ID : ZSK_FLAG_PBKDF2;
        header[5] = 0x00;
        // Store either Argon2id memory KiB or PBKDF2 iterations
        hView.setUint32(6, paramValue, false);
        header.set(salt, 10);
        header.set(iv, 42);

        const key = await deriveZskWrappingKey(password, salt, useArgon2id, paramValue, options.deriveRawKey);
        const ctBuf = await getSubtleCrypto().encrypt(
            { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
            key,
            sk
        );
        const ctBytes = new Uint8Array(ctBuf);
        const payload = new Uint8Array(ZSK_HEADER_SIZE + ctBytes.byteLength);
        payload.set(header, 0);
        payload.set(ctBytes, ZSK_HEADER_SIZE);

        // Compute public key fingerprint from embedded ekPKE inside sk (bytes 1536..3104)
        const fp = mlkem.publicKeyFingerprint(ekPKE).formatted;
        const lines = [SK_ARMOR_BEGIN, `Fingerprint: ${fp}`];
        if (options.label && typeof options.label === 'string') {
            const safeLabel = sanitizeLabel(options.label.replace(/[\r\n]+/g, ' '));
            if (safeLabel) lines.push(`Label: ${safeLabel}`);
        }
        lines.push(`KDF: ${useArgon2id ? 'Argon2id' : 'PBKDF2-SHA512'}`);
        lines.push('');
        lines.push(wrapLines(bytesToBase64(payload), 64));
        lines.push(SK_ARMOR_END);
        return lines.join('\n') + '\n';
    }

    async function decryptSecretKey(armoredText, password, options = {}) {
        if (typeof armoredText !== 'string') throw createOperationError('Secret key file must be text');
        if (typeof password !== 'string' || password.length === 0) {
            throw createOperationError('Password is required to unlock the ML-KEM-1024 secret key');
        }
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
            throw new TypeError('options must be an object');
        }
        if (options.deriveRawKey !== undefined && typeof options.deriveRawKey !== 'function') {
            throw new TypeError('options.deriveRawKey must be a function');
        }

        const { headers, b64 } = extractArmorHeaderAndBody(armoredText, SK_ARMOR_BEGIN, SK_ARMOR_END, '.zsk secret key');
        const label = sanitizeLabel(headers.label);

        const payload = base64ToBytes(b64);
        const expectedPayloadLen = ZSK_HEADER_SIZE + MLKEM1024_SK_LEN + 16;
        if (payload.byteLength < expectedPayloadLen) {
            throw createOperationError('Invalid .zsk secret key: payload is truncated');
        }
        if (payload.byteLength !== expectedPayloadLen) {
            throw createOperationError('Invalid .zsk secret key: unexpected trailing bytes in payload');
        }
        const header = payload.subarray(0, ZSK_HEADER_SIZE);
        for (let i = 0; i < 4; i++) {
            if (header[i] !== ZSK_MAGIC[i]) {
                throw createOperationError('Invalid .zsk secret key: bad binary magic');
            }
        }
        const kdfFlag = header[4];
        const useArgon2id = (kdfFlag === ZSK_FLAG_ARGON2ID);
        if (!useArgon2id && kdfFlag !== ZSK_FLAG_PBKDF2) {
            throw createOperationError(`Unsupported .zsk KDF mode: ${kdfFlag}`);
        }
        if (header[5] !== 0x00) {
            throw createOperationError(`Invalid .zsk secret key: non-zero reserved byte (${header[5]})`);
        }
        const hView = new DataView(header.buffer, header.byteOffset, header.byteLength);
        const paramValue = hView.getUint32(6, false);
        const salt = header.slice(10, 42);
        const iv = header.slice(42, 54);
        const ct = payload.subarray(ZSK_HEADER_SIZE);

        // Contract #2: always use header paramValue with fixed t=3, p=4 for Argon2id; ignore options.argonParams
        const key = await deriveZskWrappingKey(password, salt, useArgon2id, paramValue, options.deriveRawKey);

        let secretKey = null;
        let returned = false;
        try {
            const plainBuf = await getSubtleCrypto().decrypt(
                { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
                key,
                ct
            );
            secretKey = new Uint8Array(plainBuf);
            if (secretKey.byteLength !== MLKEM1024_SK_LEN) {
                throw createOperationError('Decrypted .zsk secret key has unexpected length');
            }
            const mlkem = getMLKEM();
            const ekPKE = secretKey.subarray(1536, 3104);
            if (!mlkem.validatePublicKey(ekPKE)) {
                throw createOperationError('Decrypted .zsk secret key failed embedded public key modulus check');
            }
            const hEk = mlkem.sha3_256(ekPKE);
            if (!constantTimeEqual(hEk, secretKey.subarray(3104, 3136))) {
                throw createOperationError('Decrypted .zsk secret key failed embedded public key hash check');
            }
            const fingerprint = mlkem.publicKeyFingerprint(ekPKE);
            returned = true;
            return { secretKey, fingerprint, label };
        } catch (err) {
            if (err && err.name === 'OperationError') {
                if (err.message && err.message.startsWith('Decrypted .zsk secret key')) {
                    throw createOperationError(err.message);
                }
                throw createOperationError('Failed to unlock .zsk secret key: wrong password or corrupted keyfile');
            }
            throw err;
        } finally {
            if (!returned && secretKey) {
                secretKey.fill(0);
            }
        }
    }

    function peekKeyArmorFingerprint(text) {
        if (typeof text !== 'string') return '';
        const candidates = [
            [PK_ARMOR_BEGIN, PK_ARMOR_END],
            [SK_ARMOR_BEGIN, SK_ARMOR_END]
        ];
        let best = null;
        for (const [begin, end] of candidates) {
            const bIdx = text.indexOf(begin);
            if (bIdx === -1) continue;
            const eIdx = text.indexOf(end, bIdx + begin.length);
            if (eIdx === -1) continue;
            if (!best || bIdx < best.bIdx) {
                best = { bIdx, beginLen: begin.length, eIdx };
            }
        }
        if (!best) return '';
        const inner = text.slice(best.bIdx + best.beginLen, best.eIdx);
        const lines = inner.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
        if (lines[0] !== '') return '';
        const headerLines = [];
        for (let i = 1; i < lines.length; i++) {
            if (lines[i].trim() === '') break;
            headerLines.push(lines[i]);
        }
        const m = headerLines.join('\n').match(/^Fingerprint:[ \t]*([0-9A-Fa-f]{4}(?:-[0-9A-Fa-f]{4}){3})[ \t]*$/m);
        return m ? m[1].toUpperCase() : '';
    }

    return {
        PQC_MAGIC,
        PQC_VERSION,
        PQC_HEADER_SIZE,
        PQC_SUITE_MLKEM1024_PURE,
        PQC_SUITE_MLKEM1024_HYBRID,
        PQC_KDF_NONE,
        PQC_KDF_PBKDF2_SHA512,
        PQC_KDF_ARGON2ID,
        MLKEM1024_CT_LEN,
        MLKEM1024_PK_LEN,
        MLKEM1024_SK_LEN,
        MLKEM1024_ENVELOPE_SIZE,
        PK_ARMOR_BEGIN,
        PK_ARMOR_END,
        SK_ARMOR_BEGIN,
        SK_ARMOR_END,

        encodePqcEnvelope,
        parsePqcEnvelope,
        isPqcEnvelopeMagic,
        formatFingerprint,

        armorPublicKey,
        parsePublicKeyArmor,
        encryptSecretKey,
        decryptSecretKey,
        peekKeyArmorFingerprint
    };
}));
