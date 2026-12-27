/**
 * ZevSafe v3 Streaming Decryption, Selective Extraction & Backward Compatibility Engine
 * js/stream-unpacker.js
 *
 * Implements low-memory streaming decryption and selective extraction conforming to
 * the 5 GB streaming architecture specification:
 * - Automatic format sniffing & header parsing (v1 legacy, v2 standard, v3 streaming)
 * - 100% backward-compatible v1 & v2 vault decryptors (PBKDF2-SHA256 / PBKDF2-SHA512 + keyfile)
 * - Instant v3 encrypted manifest trailer reader (< 100 ms, < 15 MB RAM)
 * - Selective single-file extraction with chunk range reads, CRC-32 check & native decompression
 * - Selective batch extraction with chunk caching
 * - Full streaming vault decryption pipeline via Web Streams API (createStreamingVaultDecryptor)
 * - Unified automatic route selector (decryptVault)
 */

(function (root, factory) {
    if (typeof module === 'object' && typeof module.exports === 'object') {
        module.exports = factory();
    } else {
        const exports = factory();
        root.StreamUnpacker = exports;
        if (typeof globalThis !== 'undefined') {
            globalThis.StreamUnpacker = exports;
        }
    }
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    // =========================================================================
    // CONSTANTS & CONTAINER SPECIFICATIONS
    // =========================================================================

    /** 4-byte magic identifier for ZevSafe v3 vaults: 'ZV3\0' */
    const V3_MAGIC = new Uint8Array([0x5A, 0x56, 0x33, 0x00]);

    /** 4-byte magic identifier for ZevSafe v2 vaults: 'ZV2\0' */
    const V2_MAGIC = new Uint8Array([0x5A, 0x56, 0x32, 0x00]);

    /** Format version numbers */
    const V3_VERSION = 0x03;
    const V2_VERSION = 0x02;
    const V1_VERSION = 0x01;

    /** Header sizes in bytes */
    const V3_HEADER_SIZE = 57;
    const V2_HEADER_SIZE = 50;
    const V1_HEADER_SIZE = 28;

    /** Minimum size for any valid vault (16B salt + 12B IV + 16B GCM auth tag = 44B) */
    const MIN_VAULT_SIZE = 44;

    /** V3 chunk framing: 4B uint32 BE length prefix + 16B GCM tag = 20B overhead */
    const CHUNK_HEADER_SIZE = 4;
    const TAG_LENGTH = 16;
    const CHUNK_FRAME_OVERHEAD = CHUNK_HEADER_SIZE + TAG_LENGTH; // 20 bytes

    /** Default chunk payload size (4 MB = 4,194,304 bytes) */
    const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;

    /** Manifest trailer envelope layout */
    const MANIFEST_SALT_LENGTH = 32;
    const MANIFEST_IV_LENGTH = 12;
    const MANIFEST_LEN_SIZE = 4;
    const MANIFEST_HEADER_SIZE = MANIFEST_SALT_LENGTH + MANIFEST_IV_LENGTH + MANIFEST_LEN_SIZE; // 48 bytes

    /** Flags bitfield */
    const FLAG_KEYFILE = 0x01;
    const FLAG_DURESS = 0x02;
    const FLAG_ARGON2ID = 0x04;
    const FLAG_PQC = 0x08;

    /** Standard PKWARE ZIP signatures */
    const ZIP_SIGNATURES = {
        LOCAL_FILE_HEADER: 0x04034b50,
        DATA_DESCRIPTOR: 0x08074b50,
        CENTRAL_DIRECTORY: 0x02014b50
    };

    // =========================================================================
    // ENVIRONMENT & DEPENDENCY RESOLUTION
    // =========================================================================

    function getSubtleCrypto() {
        if (typeof crypto !== 'undefined' && crypto.subtle) {
            return crypto.subtle;
        }
        if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) {
            return globalThis.crypto.subtle;
        }
        if (typeof window !== 'undefined' && window.crypto && window.crypto.subtle) {
            return window.crypto.subtle;
        }
        throw new Error('Web Crypto API (subtle) is not available in this environment');
    }

    function createOperationError(message) {
        if (typeof DOMException !== 'undefined') {
            return new DOMException(message, 'OperationError');
        }
        const err = new Error(message);
        err.name = 'OperationError';
        return err;
    }

    function isCryptoKeyObject(v) {
        return Boolean(v && typeof v === 'object' && v.algorithm);
    }

    function validatePqcSuiteAndKdf(pqcEnvelope) {
        const isPure = pqcEnvelope.suiteId === 0x01 && pqcEnvelope.kdfMode === 0x00;
        const isHybrid = pqcEnvelope.suiteId === 0x02 && (pqcEnvelope.kdfMode === 0x01 || pqcEnvelope.kdfMode === 0x02);
        if (!isPure && !isHybrid) {
            throw createOperationError(`Invalid PQC suite/KDF combination: suiteId=0x${Number(pqcEnvelope.suiteId).toString(16)}, kdfMode=0x${Number(pqcEnvelope.kdfMode).toString(16)}`);
        }
    }

    function isRandomAccessSource(source) {
        return Boolean(
            source && (
                typeof source === 'function' ||
                typeof source.readRange === 'function' ||
                typeof source.slice === 'function' ||
                source instanceof Uint8Array ||
                source instanceof ArrayBuffer ||
                ArrayBuffer.isView(source)
            )
        );
    }

    async function tryDecryptManifestWithKey(envelopeBytes, env0TotalLen, testKey) {
        const env0Bytes = (envelopeBytes.byteLength > env0TotalLen)
            ? envelopeBytes.subarray(0, env0TotalLen)
            : envelopeBytes;
        try {
            const parsedRaw = await parseManifestEnvelope(env0Bytes, testKey);
            return { parsedRaw, isDuressDecoy: false };
        } catch (env0Err) {
            if (envelopeBytes.byteLength >= env0TotalLen + MANIFEST_HEADER_SIZE + TAG_LENGTH) {
                const env1Bytes = envelopeBytes.subarray(env0TotalLen);
                const parsedRaw = await parseManifestEnvelope(env1Bytes, testKey);
                return { parsedRaw, isDuressDecoy: true };
            }
            throw env0Err;
        }
    }

    /**
     * Resolves a v3 container's master AES-GCM CryptoKey from either a pre-derived
     * CryptoKey, a Post-Quantum ML-KEM-1024 envelope + .zsk secret key (+ optional
     * password for Hybrid mode), or a classical Argon2id / PBKDF2-SHA512 password.
     *
     * @param {*} vaultSource - Vault source (seekable required for PQC unless pre-parsed)
     * @param {Object} header - Parsed v3 container header
     * @param {string|CryptoKey} passwordOrKey - Password string or CryptoKey
     * @param {Object} [opts={}] - Options (keyfileBytes, pqcSecretKey, pqc, iterations, argonParams, kdf, allowFallbackOnManifestFail)
     * @returns {Promise<CryptoKey>}
     */
    async function resolveV3MasterKey(vaultSource, header, passwordOrKey, opts = {}) {
        const options = opts || {};
        if (isCryptoKeyObject(passwordOrKey)) {
            return passwordOrKey;
        }

        const keyfileBytes = options.keyfileBytes || null;
        const hasKeyfile = Boolean(header && (header.hasKeyfile || (header.flags & FLAG_KEYFILE) !== 0));
        if (hasKeyfile && !keyfileBytes) {
            throw createOperationError('This v3 vault was encrypted with a keyfile. Please provide the keyfile.');
        }

        const StreamCrypto = getStreamCrypto();
        const hasPqc = Boolean(header && (header.hasPqc || (header.flags & FLAG_PQC) !== 0));

        if (hasPqc) {
            let pqcEnvelope = options.pqcEnvelope || null;
            let envelopeBytes = options.manifestEnvelopeBytes || null;

            if (!pqcEnvelope || (!envelopeBytes && !options.iterations)) {
                if (!isRandomAccessSource(vaultSource)) {
                    throw createOperationError('Cannot decrypt a Post-Quantum vault from a non-seekable stream without a pre-derived CryptoKey masterKey. Call readVaultManifest first or pass a File/Blob/Uint8Array source.');
                }
                const manifestStart = Number(header.manifestOffset);
                const totalVaultSize = getSourceTotalSize(vaultSource);
                const manifestEnd = totalVaultSize !== null ? totalVaultSize : undefined;
                const rawTrailerBytes = await readRange(vaultSource, manifestStart, manifestEnd);
                pqcEnvelope = getPqcEnvelope().parsePqcEnvelope(rawTrailerBytes);
                envelopeBytes = rawTrailerBytes.subarray(pqcEnvelope.totalLength);
            }

            validatePqcSuiteAndKdf(pqcEnvelope);

            const pqcSk = options.pqcSecretKey || (options.pqc && options.pqc.secretKey);
            if (!pqcSk) {
                throw createOperationError(`This vault uses Post-Quantum ML-KEM-1024 encryption (Key ID: ${pqcEnvelope.keyFpFormatted}). Please provide the matching .zsk secret key.`);
            }

            let sharedSecret = null;
            try {
                sharedSecret = getMLKEM().decapsulate(pqcSk, pqcEnvelope.ciphertext);

                if (pqcEnvelope.kdfMode === 0x00) {
                    return await StreamCrypto.deriveMasterKeyPqc({
                        sharedSecret,
                        password: null,
                        salt: header.salt,
                        suiteId: pqcEnvelope.suiteId,
                        kdfMode: 0x00,
                        keyfileBytes
                    });
                }

                if (typeof passwordOrKey !== 'string' || passwordOrKey.length === 0) {
                    throw createOperationError('Password is required for Hybrid Post-Quantum vault.');
                }

                if (pqcEnvelope.kdfMode === 0x02) {
                    return await StreamCrypto.deriveMasterKeyPqc({
                        sharedSecret,
                        password: passwordOrKey,
                        salt: header.salt,
                        suiteId: pqcEnvelope.suiteId,
                        kdfMode: 0x02,
                        argonParams: options.argonParams || {},
                        keyfileBytes
                    });
                }

                // Hybrid PBKDF2-SHA512 (kdfMode === 0x01)
                if (options.iterations) {
                    return await StreamCrypto.deriveMasterKeyPqc({
                        sharedSecret,
                        password: passwordOrKey,
                        salt: header.salt,
                        suiteId: pqcEnvelope.suiteId,
                        kdfMode: 0x01,
                        iterations: options.iterations,
                        keyfileBytes
                    });
                }

                if (!envelopeBytes || envelopeBytes.byteLength < MANIFEST_HEADER_SIZE + TAG_LENGTH) {
                    if (options.allowFallbackOnManifestFail) {
                        return await StreamCrypto.deriveMasterKeyPqc({
                            sharedSecret,
                            password: passwordOrKey,
                            salt: header.salt,
                            suiteId: pqcEnvelope.suiteId,
                            kdfMode: 0x01,
                            iterations: 600000,
                            keyfileBytes
                        });
                    }
                    throw createOperationError('Manifest envelope at trailer is truncated or missing');
                }

                const envView = new DataView(envelopeBytes.buffer, envelopeBytes.byteOffset, envelopeBytes.byteLength);
                const declaredLen0 = envView.getUint32(MANIFEST_SALT_LENGTH + MANIFEST_IV_LENGTH, false);
                const env0TotalLen = MANIFEST_HEADER_SIZE + declaredLen0 + TAG_LENGTH;
                const candidateTiers = [600000, 1200000, 2400000];
                let lastAuthError = null;
                let firstKey = null;

                for (const tierRounds of candidateTiers) {
                    const testKey = await StreamCrypto.deriveMasterKeyPqc({
                        sharedSecret,
                        password: passwordOrKey,
                        salt: header.salt,
                        suiteId: pqcEnvelope.suiteId,
                        kdfMode: 0x01,
                        iterations: tierRounds,
                        keyfileBytes
                    });
                    if (!firstKey) firstKey = testKey;
                    try {
                        await tryDecryptManifestWithKey(envelopeBytes, env0TotalLen, testKey);
                        return testKey;
                    } catch (err) {
                        lastAuthError = err;
                    }
                }

                if (options.allowFallbackOnManifestFail && firstKey) {
                    return firstKey;
                }
                throw lastAuthError || createOperationError('Failed to decrypt Post-Quantum vault manifest (wrong .zsk secret key, password, keyfile, or corrupted trailer)');
            } finally {
                if (sharedSecret) sharedSecret.fill(0);
            }
        }

        if (typeof passwordOrKey !== 'string') {
            throw new TypeError('passwordOrKey must be a string password or AES-GCM CryptoKey');
        }

        const isArgon = (header.flags & StreamCrypto.V3_FLAG_ARGON2ID) !== 0 || options.kdf === 'argon2id';
        return isArgon
            ? await StreamCrypto.deriveMasterKeyArgon2id(
                passwordOrKey,
                header.salt,
                options.argonParams || {},
                keyfileBytes
            )
            : await StreamCrypto.deriveMasterKey(
                passwordOrKey,
                header.salt,
                options.iterations || 600000,
                keyfileBytes
            );
    }

    function getStreamCrypto() {
        if (typeof StreamCrypto !== 'undefined') {
            return StreamCrypto;
        }
        if (typeof globalThis !== 'undefined' && globalThis.StreamCrypto) {
            return globalThis.StreamCrypto;
        }
        if (typeof require === 'function') {
            try {
                return require('./stream-crypto.js');
            } catch (_) {
                try {
                    return require('../js/stream-crypto.js');
                } catch (__) {}
            }
        }
        throw new Error('StreamCrypto module is required but could not be loaded');
    }

    function getMLKEM() {
        if (typeof MLKEM !== 'undefined') return MLKEM;
        if (typeof globalThis !== 'undefined' && globalThis.MLKEM) return globalThis.MLKEM;
        if (typeof window !== 'undefined' && window.MLKEM) return window.MLKEM;
        if (typeof require === 'function') {
            try { return require('./ml-kem.js'); } catch (_) {}
            try { return require('../js/ml-kem.js'); } catch (_) {}
        }
        throw new Error('MLKEM module is required for Post-Quantum vaults but could not be loaded');
    }

    function getPqcEnvelope() {
        if (typeof PqcEnvelope !== 'undefined') return PqcEnvelope;
        if (typeof globalThis !== 'undefined' && globalThis.PqcEnvelope) return globalThis.PqcEnvelope;
        if (typeof window !== 'undefined' && window.PqcEnvelope) return window.PqcEnvelope;
        if (typeof require === 'function') {
            try { return require('./pqc-envelope.js'); } catch (_) {}
            try { return require('../js/pqc-envelope.js'); } catch (_) {}
        }
        throw new Error('PqcEnvelope module is required for Post-Quantum vaults but could not be loaded');
    }

    function concatBuffers(a, b) {
        if (!a || a.byteLength === 0) return b || new Uint8Array(0);
        if (!b || b.byteLength === 0) return a || new Uint8Array(0);
        const out = new Uint8Array(a.byteLength + b.byteLength);
        out.set(a instanceof Uint8Array ? a : new Uint8Array(a), 0);
        out.set(b instanceof Uint8Array ? b : new Uint8Array(b), a.byteLength);
        return out;
    }

    function xorBytes(a, b) {
        const len = Math.min(a.length, b.length);
        const result = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            result[i] = a[i] ^ b[i];
        }
        return result;
    }

    // =========================================================================
    // CRC-32 TABLE & VERIFIER (IEEE 802.3 Standard)
    // =========================================================================

    const CRC32_TABLE = new Uint32Array(256);
    (function initCRC32Table() {
        const polynomial = 0xEDB88320;
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let k = 0; k < 8; k++) {
                c = (c & 1) ? (polynomial ^ (c >>> 1)) : (c >>> 1);
            }
            CRC32_TABLE[i] = c >>> 0;
        }
    })();

    class CRC32 {
        constructor() {
            this.reset();
        }
        reset() {
            this.crc = 0xFFFFFFFF;
            return this;
        }
        update(chunk) {
            if (!chunk || chunk.byteLength === 0) return this;
            const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            let c = this.crc;
            const len = bytes.length;
            for (let i = 0; i < len; i++) {
                c = (c >>> 8) ^ CRC32_TABLE[(c ^ bytes[i]) & 0xFF];
            }
            this.crc = c >>> 0;
            return this;
        }
        digest() {
            return (this.crc ^ 0xFFFFFFFF) >>> 0;
        }
    }

    function crc32(data) {
        const calculator = new CRC32();
        if (typeof data === 'string') {
            calculator.update(new TextEncoder().encode(data));
        } else {
            calculator.update(data);
        }
        return calculator.digest();
    }

    // =========================================================================
    // NATIVE DECOMPRESSION (RFC 1951 Deflate-Raw)
    // =========================================================================

    const HARD_MAX_DECOMPRESS_BYTES = 512 * 1024 * 1024; // 512 MB safety ceiling

    /**
     * Decompresses raw DEFLATE bytes (RFC 1951) using native DecompressionStream.
     *
     * @param {Uint8Array} compressedBytes - Raw compressed bytes
     * @param {number} [maxOutputBytes] - Optional expected uncompressed size ceiling
     * @returns {Promise<Uint8Array>} Uncompressed plaintext bytes
     */
    async function decompressDeflateRaw(compressedBytes, maxOutputBytes) {
        if (!compressedBytes || compressedBytes.byteLength === 0) {
            return new Uint8Array(0);
        }

        if (typeof DecompressionStream === 'undefined') {
            throw new Error('DecompressionStream is not supported in this environment');
        }

        const effectiveMax = (typeof maxOutputBytes === 'number' && Number.isFinite(maxOutputBytes) && maxOutputBytes >= 0)
            ? Math.min(maxOutputBytes, HARD_MAX_DECOMPRESS_BYTES)
            : HARD_MAX_DECOMPRESS_BYTES;

        const ds = new DecompressionStream('deflate-raw');
        const writer = ds.writable.getWriter();
        const reader = ds.readable.getReader();

        let writeErr = null;
        // Write compressed bytes and close writable side
        const writePromise = (async () => {
            try {
                await writer.write(compressedBytes);
                await writer.close();
            } catch (err) {
                writeErr = err;
            }
        })();
        writePromise.catch(() => {});

        const chunks = [];
        let totalLen = 0;

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                    totalLen += value.byteLength;
                    if (totalLen > effectiveMax) {
                        try { await reader.cancel('Decompressed output exceeded maximum allowed size'); } catch (_) {}
                        try { await writer.abort('Decompressed output exceeded maximum allowed size'); } catch (_) {}
                        throw createOperationError(`Decompression limit exceeded: output exceeds ${effectiveMax} bytes`);
                    }
                    chunks.push(value);
                }
            }
        } finally {
            await writePromise;
        }

        if (writeErr) {
            throw writeErr;
        }

        const out = new Uint8Array(totalLen);
        let offset = 0;
        for (const c of chunks) {
            out.set(c, offset);
            offset += c.byteLength;
        }
        return out;
    }

    // =========================================================================
    // UNIVERSAL BYTE RANGE READER
    // =========================================================================

    /**
     * Reads a byte range [start, end) from an arbitrary vault source:
     * - Blob / File (via .slice(start, end).arrayBuffer())
     * - Uint8Array (via .subarray(start, end))
     * - ArrayBuffer (via new Uint8Array(buf, start, end - start))
     * - Function (async (start, end) => Uint8Array)
     * - Object with .readRange or .slice
     *
     * @param {*} source - Vault source
     * @param {number} start - 0-based start byte offset
     * @param {number} [end] - 0-based end byte offset (exclusive)
     * @returns {Promise<Uint8Array>}
     */
    async function readRange(source, start, end) {
        if (!source) {
            throw new TypeError('Vault source is null or undefined');
        }

        // 1. Custom function reader: fn(start, end)
        if (typeof source === 'function') {
            const res = await source(start, end);
            return res instanceof Uint8Array ? res : new Uint8Array(res);
        }

        // 2. Object with .readRange method
        if (typeof source.readRange === 'function') {
            const res = await source.readRange(start, end);
            return res instanceof Uint8Array ? res : new Uint8Array(res);
        }

        // 3. Uint8Array
        if (source instanceof Uint8Array) {
            const len = end !== undefined ? Math.min(end, source.byteLength) : source.byteLength;
            return source.subarray(start, len);
        }

        // 4. ArrayBuffer
        if (source instanceof ArrayBuffer) {
            const len = end !== undefined ? Math.min(end, source.byteLength) : source.byteLength;
            return new Uint8Array(source, start, len - start);
        }

        // 5. Blob / File with .slice()
        if (typeof source.slice === 'function') {
            const sliceObj = end !== undefined ? source.slice(start, end) : source.slice(start);
            if (typeof sliceObj.arrayBuffer === 'function') {
                const ab = await sliceObj.arrayBuffer();
                return new Uint8Array(ab);
            }
            if (sliceObj instanceof Uint8Array) {
                return sliceObj;
            }
        }

        // 6. ArrayBufferView
        if (ArrayBuffer.isView(source)) {
            const u8 = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
            const len = end !== undefined ? Math.min(end, u8.byteLength) : u8.byteLength;
            return u8.subarray(start, len);
        }

        throw new TypeError('Unsupported vault source type for byte range reading');
    }

    /**
     * Determines the total size of a vault source if known.
     * @param {*} source
     * @returns {number|null}
     */
    function getSourceTotalSize(source) {
        if (!source) return null;
        if (typeof source.size === 'number') return source.size;
        if (typeof source.byteLength === 'number') return source.byteLength;
        if (source.buffer && typeof source.buffer.byteLength === 'number') return source.byteLength;
        return null;
    }

    // =========================================================================
    // 1. FORMAT SNIFFING & HEADER PARSING
    // =========================================================================

    /**
     * Normalizes initial vault bytes into a Uint8Array.
     */
    async function getInitialBytes(bufferOrSource, minBytes = V3_HEADER_SIZE) {
        if (!bufferOrSource) {
            throw createOperationError('File is too small to be a valid vault');
        }

        if (bufferOrSource instanceof Uint8Array) {
            return bufferOrSource;
        }
        if (bufferOrSource instanceof ArrayBuffer) {
            return new Uint8Array(bufferOrSource);
        }
        if (ArrayBuffer.isView(bufferOrSource)) {
            return new Uint8Array(bufferOrSource.buffer, bufferOrSource.byteOffset, bufferOrSource.byteLength);
        }

        // Stream or File/Blob
        return await readRange(bufferOrSource, 0, minBytes);
    }

    /**
     * Sniffs the initial bytes of a vault to detect its format version (1, 2, or 3).
     *
     * Rules:
     * - Size < 44 bytes: Throws explicit error "File is too small to be a valid vault"
     * - 0x5A 0x56 0x33 0x00 ('ZV3\0'): Returns 3 (v3 streaming vault)
     * - 0x5A 0x56 0x32 0x00 ('ZV2\0'): Returns 2 (v2 standard vault)
     * - Other (size >= 44 bytes): Returns 1 (v1 legacy headerless vault)
     *
     * @param {Uint8Array|ArrayBuffer|Blob|File|Function} bufferOrSource
     * @returns {Promise<number>|number} Format version (1, 2, or 3)
     */
    function detectVaultVersion(bufferOrSource) {
        // Synchronous fast-path for memory buffers
        if (bufferOrSource instanceof Uint8Array || bufferOrSource instanceof ArrayBuffer || ArrayBuffer.isView(bufferOrSource)) {
            const totalSize = bufferOrSource.byteLength;
            if (totalSize < MIN_VAULT_SIZE) {
                throw createOperationError('File is too small to be a valid vault');
            }
            const u8 = bufferOrSource instanceof Uint8Array
                ? bufferOrSource
                : (bufferOrSource instanceof ArrayBuffer
                    ? new Uint8Array(bufferOrSource)
                    : new Uint8Array(bufferOrSource.buffer, bufferOrSource.byteOffset, bufferOrSource.byteLength));

            // Check v3 magic: 0x5A 0x56 0x33 0x00
            if (u8[0] === V3_MAGIC[0] && u8[1] === V3_MAGIC[1] && u8[2] === V3_MAGIC[2] && u8[3] === V3_MAGIC[3]) {
                return 3;
            }
            // Check v2 magic: 0x5A 0x56 0x32 0x00
            if (u8[0] === V2_MAGIC[0] && u8[1] === V2_MAGIC[1] && u8[2] === V2_MAGIC[2] && u8[3] === V2_MAGIC[3]) {
                return 2;
            }
            return 1;
        }

        // Asynchronous path for File/Blob/Function sources
        return (async () => {
            const total = getSourceTotalSize(bufferOrSource);
            if (total !== null && total < MIN_VAULT_SIZE) {
                throw createOperationError('File is too small to be a valid vault');
            }
            const initial = await readRange(bufferOrSource, 0, Math.min(57, total || 57));
            if (initial.byteLength < MIN_VAULT_SIZE) {
                throw createOperationError('File is too small to be a valid vault');
            }
            if (initial[0] === V3_MAGIC[0] && initial[1] === V3_MAGIC[1] && initial[2] === V3_MAGIC[2] && initial[3] === V3_MAGIC[3]) {
                return 3;
            }
            if (initial[0] === V2_MAGIC[0] && initial[1] === V2_MAGIC[1] && initial[2] === V2_MAGIC[2] && initial[3] === V2_MAGIC[3]) {
                return 2;
            }
            return 1;
        })();
    }

    /**
     * Parses the vault header and extracts version-specific metadata.
     *
     * @param {Uint8Array|ArrayBuffer|Blob|File|Function} bufferOrSource
     * @returns {Promise<Object>} Parsed container header
     */
    async function parseVaultHeader(bufferOrSource, options = {}) {
        const opts = options || {};
        if (!bufferOrSource) {
            throw createOperationError('File is too small to be a valid vault');
        }

        const total = getSourceTotalSize(bufferOrSource);
        if (total !== null && total < MIN_VAULT_SIZE) {
            throw createOperationError('File is too small to be a valid vault');
        }

        const initial = await getInitialBytes(bufferOrSource, V3_HEADER_SIZE);
        if (initial.byteLength < MIN_VAULT_SIZE) {
            throw createOperationError('File is too small to be a valid vault');
        }

        // Sniff Magic
        const isV3Magic = initial[0] === V3_MAGIC[0] && initial[1] === V3_MAGIC[1] && initial[2] === V3_MAGIC[2] && initial[3] === V3_MAGIC[3];
        const isV2Magic = initial[0] === V2_MAGIC[0] && initial[1] === V2_MAGIC[1] && initial[2] === V2_MAGIC[2] && initial[3] === V2_MAGIC[3];

        if (isV3Magic) {
            if (initial.byteLength < V3_HEADER_SIZE) {
                throw createOperationError('v3 vault header is incomplete — file may be corrupted');
            }
            const version = initial[4];
            if (version !== V3_VERSION) {
                throw createOperationError(`Unsupported vault version: 0x${version.toString(16)} (expected 0x03)`);
            }
            const flags = initial[5];
            const hasKeyfile = (flags & FLAG_KEYFILE) !== 0;
            const isDuress = (flags & FLAG_DURESS) !== 0;
            const hasArgon2id = (flags & FLAG_ARGON2ID) !== 0;
            const hasPqc = (flags & FLAG_PQC) !== 0;
            const view = new DataView(initial.buffer, initial.byteOffset, initial.byteLength);
            const chunkSize = view.getUint32(6, false);
            const salt = initial.slice(10, 42);
            const baseIVPrefix = initial.slice(42, 49);
            const manifestOffset = view.getBigUint64(49, false);

            if (manifestOffset < 77n) {
                throw createOperationError(`Invalid v3 header: manifestOffset (${manifestOffset}) must be at least 77 bytes`);
            }

            return {
                version: 3,
                magic: 'ZV3\0',
                magicBytes: initial.slice(0, 4),
                flags,
                hasKeyfile,
                isDuress,
                hasArgon2id,
                hasPqc,
                chunkSize,
                salt,
                baseIVPrefix,
                manifestOffset,
                headerSize: V3_HEADER_SIZE
            };
        }

        if (isV2Magic) {
            if (initial.byteLength < V2_HEADER_SIZE) {
                throw createOperationError('v2 vault header is incomplete — file may be corrupted');
            }
            const version = initial[4];
            if (version !== V2_VERSION) {
                throw createOperationError(`Unsupported vault version: 0x${version.toString(16)} (expected 0x02)`);
            }
            const flags = initial[5];
            const hasKeyfile = (flags & FLAG_KEYFILE) !== 0;
            const salt = initial.slice(6, 38);
            const iv = initial.slice(38, 50);

            return {
                version: 2,
                magic: 'ZV2\0',
                magicBytes: initial.slice(0, 4),
                flags,
                hasKeyfile,
                salt,
                iv,
                headerSize: V2_HEADER_SIZE
            };
        }

        // Version 1 Legacy Headerless
        const salt = initial.slice(0, 16);
        const iv = initial.slice(16, 28);

        return {
            version: 1,
            magic: null,
            magicBytes: null,
            flags: 0,
            hasKeyfile: false,
            salt,
            iv,
            headerSize: V1_HEADER_SIZE
        };
    }

    /**
     * Checks if buffer is v3 format.
     */
    function isV3Format(bufferOrBytes) {
        try {
            const v = detectVaultVersion(bufferOrBytes);
            return v === 3;
        } catch (_) {
            return false;
        }
    }

    /**
     * Checks if buffer is v2 format.
     */
    function isV2Format(bufferOrBytes) {
        try {
            const v = detectVaultVersion(bufferOrBytes);
            return v === 2;
        } catch (_) {
            return false;
        }
    }

    /**
     * Checks if buffer is v1 format.
     */
    function isV1Format(bufferOrBytes) {
        try {
            const v = detectVaultVersion(bufferOrBytes);
            return v === 1;
        } catch (_) {
            return false;
        }
    }

    // =========================================================================
    // 2. BACKWARD-COMPATIBLE DECRYPTORS (v1 & v2)
    // =========================================================================

    /**
     * Decrypts a legacy v1 vault container:
     * - Layout: [Salt (16B) | IV (12B) | Ciphertext + GCM Tag (16B)]
     * - Key Derivation: PBKDF2-SHA256, 100,000 iterations, 16-byte salt
     * - Cipher: AES-256-GCM
     *
     * @param {Uint8Array|ArrayBuffer} bufferOrBytes - Vault bytes
     * @param {string} password - Master password
     * @param {Object} [options={}] - Optional configuration (e.g. iterations override)
     * @returns {Promise<Uint8Array>} Decrypted plaintext bytes
     */
    async function decryptV1Vault(bufferOrBytes, password, options = {}) {
        const opts = options || {};
        if (typeof password !== 'string') {
            throw new TypeError('Password must be a string');
        }
        if (!bufferOrBytes) {
            throw createOperationError('File is too small to be a valid vault');
        }

        const u8 = bufferOrBytes instanceof Uint8Array
            ? bufferOrBytes
            : (bufferOrBytes instanceof ArrayBuffer
                ? new Uint8Array(bufferOrBytes)
                : new Uint8Array(bufferOrBytes.buffer, bufferOrBytes.byteOffset, bufferOrBytes.byteLength));

        if (u8.byteLength < MIN_VAULT_SIZE) {
            throw createOperationError('File is too small to be a valid vault');
        }

        const salt = u8.subarray(0, 16);
        const iv = u8.subarray(16, 28);
        const ciphertextWithTag = u8.subarray(28);

        const subtle = getSubtleCrypto();
        const enc = new TextEncoder();
        const keyMaterial = await subtle.importKey(
            'raw',
            enc.encode(password),
            { name: 'PBKDF2' },
            false,
            ['deriveKey']
        );

        const iterations = opts.iterations || 100000;
        const key = await subtle.deriveKey(
            {
                name: 'PBKDF2',
                salt: salt,
                iterations: iterations,
                hash: 'SHA-256'
            },
            keyMaterial,
            { name: 'AES-GCM', length: 256 },
            false,
            ['decrypt']
        );

        try {
            const decryptedBuf = await subtle.decrypt(
                {
                    name: 'AES-GCM',
                    iv: iv,
                    tagLength: 128
                },
                key,
                ciphertextWithTag
            );
            return new Uint8Array(decryptedBuf);
        } catch (err) {
            throw createOperationError('v1 decryption failed: incorrect password or corrupted vault data');
        }
    }

    /**
     * Decrypts a standard v2 vault container:
     * - Layout: [Magic 'ZV2\0' (4B) | Version 0x02 (1B) | Flags (1B) | Salt (32B) | IV (12B) | Ciphertext + GCM Tag]
     * - Key Derivation: PBKDF2-SHA512, 600,000 iterations, 32-byte salt, with optional SHA-256 keyfile XOR
     * - Cipher: AES-256-GCM
     *
     * @param {Uint8Array|ArrayBuffer} bufferOrBytes - Vault bytes
     * @param {string} password - Master password
     * @param {Uint8Array|ArrayBuffer|null} [keyfileBytes=null] - Optional keyfile bytes for 2FA
     * @param {Object} [options={}] - Optional configuration (e.g. iterations override)
     * @returns {Promise<Uint8Array>} Decrypted plaintext bytes
     */
    async function decryptV2Vault(bufferOrBytes, password, keyfileBytes = null, options = {}) {
        const opts = options || {};
        if (typeof password !== 'string') {
            throw new TypeError('Password must be a string');
        }
        if (!bufferOrBytes) {
            throw createOperationError('File is too small to be a valid vault');
        }

        const u8 = bufferOrBytes instanceof Uint8Array
            ? bufferOrBytes
            : (bufferOrBytes instanceof ArrayBuffer
                ? new Uint8Array(bufferOrBytes)
                : new Uint8Array(bufferOrBytes.buffer, bufferOrBytes.byteOffset, bufferOrBytes.byteLength));

        if (u8.byteLength < V2_HEADER_SIZE + TAG_LENGTH) {
            throw createOperationError('File is too small to be a valid vault');
        }

        // Validate v2 magic & version
        if (u8[0] !== V2_MAGIC[0] || u8[1] !== V2_MAGIC[1] || u8[2] !== V2_MAGIC[2] || u8[3] !== V2_MAGIC[3]) {
            throw createOperationError('Invalid v2 vault: magic identifier does not match ZV2\\0');
        }
        if (u8[4] !== V2_VERSION) {
            throw createOperationError(`Invalid v2 vault version: 0x${u8[4].toString(16)} (expected 0x02)`);
        }

        const flags = u8[5];
        const hasKeyfile = (flags & FLAG_KEYFILE) !== 0;

        if (hasKeyfile && (keyfileBytes === null || keyfileBytes === undefined)) {
            throw createOperationError('This v2 vault was encrypted with a keyfile. Please provide the keyfile.');
        }

        const salt = u8.subarray(6, 38);
        const iv = u8.subarray(38, 50);
        const ciphertextWithTag = u8.subarray(50);

        const subtle = getSubtleCrypto();
        const enc = new TextEncoder();
        const pwBytes = enc.encode(password);
        let rawKeyBytes = null;
        let kHash = null;
        let kHashOwned = false;
        let key;

        try {
            const keyMaterial = await subtle.importKey(
                'raw',
                pwBytes,
                { name: 'PBKDF2' },
                false,
                ['deriveBits']
            );

            const isNodeTestEnv = (typeof process !== 'undefined' && process.versions && process.versions.node && typeof window === 'undefined');
            const minIterations = isNodeTestEnv ? 1 : 100000;
            const iterations = opts.iterations !== undefined ? Number(opts.iterations) : 600000;
            if (!Number.isInteger(iterations) || iterations < minIterations || iterations > 0xFFFFFFFF) {
                throw new RangeError(`Invalid PBKDF2 iteration count: ${iterations} (minimum ${minIterations} required)`);
            }

            const derivedBits = await subtle.deriveBits(
                {
                    name: 'PBKDF2',
                    salt: salt,
                    iterations: iterations,
                    hash: 'SHA-512'
                },
                keyMaterial,
                256
            );

            rawKeyBytes = new Uint8Array(derivedBits);

            // Keyfile 2FA XOR Mixing
            if (keyfileBytes !== null && keyfileBytes !== undefined) {
                const kBuf = keyfileBytes instanceof Uint8Array ? keyfileBytes : new Uint8Array(keyfileBytes);
                if (opts.alreadyHashed && kBuf.byteLength === 32) {
                    kHash = kBuf;
                } else {
                    const digestBuf = await subtle.digest('SHA-256', kBuf);
                    kHash = new Uint8Array(digestBuf);
                    kHashOwned = true;
                }
                const mixed = xorBytes(rawKeyBytes, kHash);
                rawKeyBytes.fill(0);
                rawKeyBytes = mixed;
            }

            key = await subtle.importKey(
                'raw',
                rawKeyBytes,
                { name: 'AES-GCM', length: 256 },
                false,
                ['decrypt']
            );
        } finally {
            pwBytes.fill(0);
            if (rawKeyBytes) rawKeyBytes.fill(0);
            if (kHashOwned && kHash) kHash.fill(0);
        }

        try {
            const decryptedBuf = await subtle.decrypt(
                {
                    name: 'AES-GCM',
                    iv: iv,
                    tagLength: 128
                },
                key,
                ciphertextWithTag
            );
            return new Uint8Array(decryptedBuf);
        } catch (err) {
            throw createOperationError('v2 decryption failed: incorrect password, wrong keyfile, or corrupted vault data');
        }
    }

    // =========================================================================
    // 3. v3 ENCRYPTED MANIFEST READER & INSTANT BROWSING
    // =========================================================================

    /**
     * Decrypts and parses a standalone encrypted manifest envelope.
     * Envelope layout: [Salt (32B) || IV (12B) || Length (4B uint32 BE) || Ciphertext + Tag (16B)]
     *
     * @param {Uint8Array} envelopeBytes - Manifest envelope byte buffer
     * @param {CryptoKey} key - Master AES-GCM CryptoKey
     * @returns {Promise<Object>} Parsed catalog JSON
     */
    async function parseManifestEnvelope(envelopeBytes, key) {
        if (!key) {
            throw new TypeError('CryptoKey is required to decrypt manifest');
        }
        if (!envelopeBytes || envelopeBytes.byteLength < MANIFEST_HEADER_SIZE + TAG_LENGTH) {
            throw createOperationError('Invalid manifest envelope: buffer too small for header and auth tag');
        }

        const env = envelopeBytes instanceof Uint8Array
            ? envelopeBytes
            : new Uint8Array(envelopeBytes);

        const iv = env.subarray(MANIFEST_SALT_LENGTH, MANIFEST_SALT_LENGTH + MANIFEST_IV_LENGTH);
        const view = new DataView(env.buffer, env.byteOffset, env.byteLength);
        const declaredLen = view.getUint32(MANIFEST_SALT_LENGTH + MANIFEST_IV_LENGTH, false);
        const ctWithTag = env.subarray(MANIFEST_HEADER_SIZE);

        if (ctWithTag.byteLength !== declaredLen + TAG_LENGTH) {
            throw createOperationError(`Invalid manifest envelope: declared length ${declaredLen} does not match ciphertext size ${ctWithTag.byteLength - TAG_LENGTH}`);
        }

        const subtle = getSubtleCrypto();
        let decryptedBuf;
        try {
            decryptedBuf = await subtle.decrypt(
                {
                    name: 'AES-GCM',
                    iv: iv,
                    tagLength: 128
                },
                key,
                ctWithTag
            );
        } catch (err) {
            throw createOperationError('Manifest decryption failed: invalid password, wrong keyfile, or corrupted envelope');
        }

        const jsonStr = new TextDecoder().decode(decryptedBuf);
        return JSON.parse(jsonStr);
    }

    /**
     * Normalizes a file entry from the catalog for uniform properties.
     */
    /**
     * Sanitizes a path string against directory traversal, drive letters, control characters,
     * colons, and Windows reserved device names (aligned with StreamPacker.sanitizeZipPath).
     */
    function sanitizeEntryPath(rawPath) {
        if (!rawPath || typeof rawPath !== 'string') return 'unnamed_file';

        // Filter null bytes and control characters (\x00-\x1F, \x7F)
        const stripped = rawPath.replace(/[\x00-\x1F\x7F]/g, '');

        // Normalize backslashes and strip Windows drive prefix (e.g. C:)
        const normalized = stripped.replace(/\\/g, '/').replace(/^[a-zA-Z]:/, '');

        const reservedNames = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

        // Resolve segments with stack to collapse '.' and '..'
        const rawSegments = normalized.split('/');
        const stack = [];
        for (const seg of rawSegments) {
            const s = seg.trim();
            if (!s || s === '.') {
                continue;
            }
            if (s === '..') {
                if (stack.length > 0) {
                    stack.pop();
                }
            } else if (!reservedNames.test(s)) {
                // Replace NTFS stream colons with underscore
                stack.push(s.replace(/:/g, '_'));
            }
        }

        if (stack.length === 0) {
            return 'unnamed_file';
        }

        return stack.join('/');
    }

    function normalizeCatalogEntry(entry, defaultChunkSize = DEFAULT_CHUNK_SIZE) {
        const rawPath = entry.path || entry.name || 'unnamed';
        const path = sanitizeEntryPath(rawPath);
        const uncompressedSize = entry.size !== undefined ? entry.size : (entry.uncompressedSize !== undefined ? entry.uncompressedSize : 0);
        const compressedSize = entry.compressedSize !== undefined ? entry.compressedSize : uncompressedSize;
        const localHeaderOffset = entry.localHeaderOffset !== undefined ? entry.localHeaderOffset : (entry.offset !== undefined ? entry.offset : 0);
        const compressed = entry.compressed !== undefined ? entry.compressed : (entry.compressionMethod === 8);

        // Approximate header overhead (~30B local header + filename bytes)
        const headerLen = 30 + new TextEncoder().encode(path).length;
        const totalFileSpan = BigInt(localHeaderOffset) + BigInt(headerLen) + BigInt(compressedSize);

        const chunkStart = entry.chunkStart !== undefined
            ? entry.chunkStart
            : Math.floor(Number(BigInt(localHeaderOffset) / BigInt(defaultChunkSize)));

        const chunkEnd = entry.chunkEnd !== undefined
            ? entry.chunkEnd
            : Math.floor(Number(totalFileSpan / BigInt(defaultChunkSize)));

        return {
            path: path,
            name: path,
            size: uncompressedSize,
            uncompressedSize: uncompressedSize,
            compressedSize: compressedSize,
            offset: localHeaderOffset,
            localHeaderOffset: localHeaderOffset,
            compressed: !!compressed,
            compressionMethod: compressed ? 8 : 0,
            chunkStart: chunkStart,
            chunkEnd: Math.max(chunkStart, chunkEnd),
            crc32: entry.crc32 !== undefined ? (entry.crc32 >>> 0) : undefined,
            lastModified: entry.lastModified
        };
    }

    /**
     * Reads and decrypts the encrypted manifest trailer from a v3 vault in < 100 ms with < 15 MB RAM.
     * Slices only the trailer slice (file.slice(manifestOffset)), derives master key, and decrypts.
     *
     * Returns structured catalog:
     * {
     *   version: 3,
     *   totalSize: number,
     *   fileCount: number,
     *   files: Array<{ path, size, offset, compressed, chunkStart, chunkEnd, crc32 }>
     * }
     *
     * @param {*} vaultSource - Vault File, Blob, Uint8Array, ArrayBuffer, or reader function
     * @param {string|CryptoKey} passwordOrKey - Master password or derived CryptoKey
     * @param {Uint8Array|ArrayBuffer|ArrayBufferView|Object|null} [keyfileBytesOrOptions=null] - Positional keyfile bytes or options bag
     * @param {Object} [maybeOptions={}] - Optional configuration (e.g. iterations override)
     * @returns {Promise<Object>} Structured catalog
     */
    async function readVaultManifest(vaultSource, passwordOrKey, keyfileBytesOrOptions = null, maybeOptions = {}) {
        let keyfileBytes = null;
        let opts = {};

        if (keyfileBytesOrOptions === null || keyfileBytesOrOptions === undefined) {
            opts = maybeOptions || {};
            keyfileBytes = opts.keyfileBytes || null;
        } else if (ArrayBuffer.isView(keyfileBytesOrOptions)) {
            keyfileBytes = new Uint8Array(
                keyfileBytesOrOptions.buffer,
                keyfileBytesOrOptions.byteOffset,
                keyfileBytesOrOptions.byteLength
            );
            opts = maybeOptions || {};
        } else if (keyfileBytesOrOptions instanceof ArrayBuffer) {
            keyfileBytes = new Uint8Array(keyfileBytesOrOptions);
            opts = maybeOptions || {};
        } else if (typeof keyfileBytesOrOptions === 'object') {
            opts = keyfileBytesOrOptions || {};
            keyfileBytes = opts.keyfileBytes || null;
        } else {
            opts = maybeOptions || {};
            keyfileBytes = opts.keyfileBytes || null;
        }
        opts = opts || {};

        if (!vaultSource) {
            throw createOperationError('File is too small to be a valid vault');
        }

        // 1. Read and parse 57-byte container header
        const headerBytes = await readRange(vaultSource, 0, V3_HEADER_SIZE);
        const header = await parseVaultHeader(headerBytes, opts);

        if (header.version !== 3) {
            throw createOperationError(`Manifest reading is only supported for v3 streaming vaults (found v${header.version})`);
        }

        if (header.manifestOffset <= 0n) {
            throw createOperationError('Vault does not contain a valid manifest offset');
        }

        if (header.hasKeyfile && !keyfileBytes && !isCryptoKeyObject(passwordOrKey)) {
            throw createOperationError('This v3 vault was encrypted with a keyfile. Please provide the keyfile.');
        }

        let masterKey = null;
        let parsedRaw = null;
        let isDuressDecoy = false;

        // 3. Slice and read manifest envelope (and optional PQC encapsulation envelope) from vault trailer
        const manifestStart = Number(header.manifestOffset);
        const totalVaultSize = getSourceTotalSize(vaultSource);
        const manifestEnd = totalVaultSize !== null ? totalVaultSize : undefined;

        const rawTrailerBytes = await readRange(vaultSource, manifestStart, manifestEnd);
        let envelopeBytes = rawTrailerBytes;
        let pqcEnvelope = null;

        if (header.hasPqc) {
            pqcEnvelope = getPqcEnvelope().parsePqcEnvelope(rawTrailerBytes);
            validatePqcSuiteAndKdf(pqcEnvelope);
            envelopeBytes = rawTrailerBytes.subarray(pqcEnvelope.totalLength);
        }

        if (!envelopeBytes || envelopeBytes.byteLength < MANIFEST_HEADER_SIZE + TAG_LENGTH) {
            throw createOperationError('Manifest envelope at trailer is truncated or missing');
        }

        // Compute total byte length of Envelope 0
        const envView = new DataView(envelopeBytes.buffer, envelopeBytes.byteOffset, envelopeBytes.byteLength);
        const declaredLen0 = envView.getUint32(MANIFEST_SALT_LENGTH + MANIFEST_IV_LENGTH, false);
        const env0TotalLen = MANIFEST_HEADER_SIZE + declaredLen0 + TAG_LENGTH;

        if (isCryptoKeyObject(passwordOrKey)) {
            // Master CryptoKey supplied directly
            masterKey = passwordOrKey;
            const res = await tryDecryptManifestWithKey(envelopeBytes, env0TotalLen, masterKey);
            parsedRaw = res.parsedRaw;
            isDuressDecoy = res.isDuressDecoy;
        } else if (header.hasPqc && pqcEnvelope) {
            const pqcSk = opts.pqcSecretKey || (opts.pqc && opts.pqc.secretKey);
            if (!pqcSk) {
                throw createOperationError(`This vault uses Post-Quantum ML-KEM-1024 encryption (Key ID: ${pqcEnvelope.keyFpFormatted}). Please provide the matching .zsk secret key.`);
            }
            const StreamCrypto = getStreamCrypto();
            let sharedSecret = null;
            let lastAuthError = null;
            try {
                sharedSecret = getMLKEM().decapsulate(pqcSk, pqcEnvelope.ciphertext);
                const tryManifest = async (testKey) => {
                    try {
                        const res = await tryDecryptManifestWithKey(envelopeBytes, env0TotalLen, testKey);
                        parsedRaw = res.parsedRaw;
                        isDuressDecoy = res.isDuressDecoy;
                        masterKey = testKey;
                        return true;
                    } catch (err) {
                        lastAuthError = err;
                        return false;
                    }
                };

                if (pqcEnvelope.kdfMode === 0x00) {
                    const testKey = await StreamCrypto.deriveMasterKeyPqc({
                        sharedSecret,
                        password: null,
                        salt: header.salt,
                        suiteId: pqcEnvelope.suiteId,
                        kdfMode: 0x00,
                        keyfileBytes
                    });
                    await tryManifest(testKey);
                } else if (pqcEnvelope.kdfMode === 0x02) {
                    if (typeof passwordOrKey !== 'string' || passwordOrKey.length === 0) {
                        throw createOperationError('Password is required for Hybrid Post-Quantum vault.');
                    }
                    const testKey = await StreamCrypto.deriveMasterKeyPqc({
                        sharedSecret,
                        password: passwordOrKey,
                        salt: header.salt,
                        suiteId: pqcEnvelope.suiteId,
                        kdfMode: 0x02,
                        argonParams: opts.argonParams || {},
                        keyfileBytes
                    });
                    await tryManifest(testKey);
                } else {
                    if (typeof passwordOrKey !== 'string' || passwordOrKey.length === 0) {
                        throw createOperationError('Password is required for Hybrid Post-Quantum vault.');
                    }
                    const candidateTiers = opts.iterations ? [opts.iterations] : [600000, 1200000, 2400000];
                    for (const tierRounds of candidateTiers) {
                        const testKey = await StreamCrypto.deriveMasterKeyPqc({
                            sharedSecret,
                            password: passwordOrKey,
                            salt: header.salt,
                            suiteId: pqcEnvelope.suiteId,
                            kdfMode: 0x01,
                            iterations: tierRounds,
                            keyfileBytes
                        });
                        if (await tryManifest(testKey)) break;
                    }
                }
            } finally {
                if (sharedSecret) sharedSecret.fill(0);
            }

            if (!masterKey || !parsedRaw) {
                throw lastAuthError || createOperationError('Failed to decrypt Post-Quantum vault manifest (wrong .zsk secret key, password, keyfile, or corrupted trailer)');
            }
        } else if (typeof passwordOrKey === 'string') {
            const StreamCrypto = getStreamCrypto();
            const isArgon = (header.flags & StreamCrypto.V3_FLAG_ARGON2ID) !== 0 || opts.kdf === 'argon2id';
            let lastAuthError = null;

            if (isArgon) {
                try {
                    const testKey = await StreamCrypto.deriveMasterKeyArgon2id(
                        passwordOrKey,
                        header.salt,
                        opts.argonParams || {},
                        keyfileBytes
                    );

                    // Test Envelope 0 (Primary)
                    try {
                        const env0Bytes = (envelopeBytes.byteLength > env0TotalLen)
                            ? envelopeBytes.subarray(0, env0TotalLen)
                            : envelopeBytes;
                        parsedRaw = await parseManifestEnvelope(env0Bytes, testKey);
                        isDuressDecoy = false;
                        masterKey = testKey;
                    } catch (env0Err) {
                        // Test Envelope 1 (Duress Decoy)
                        if (envelopeBytes.byteLength >= env0TotalLen + MANIFEST_HEADER_SIZE + TAG_LENGTH) {
                            try {
                                const env1Bytes = envelopeBytes.subarray(env0TotalLen);
                                parsedRaw = await parseManifestEnvelope(env1Bytes, testKey);
                                isDuressDecoy = true;
                                masterKey = testKey;
                            } catch (env1Err) {
                                lastAuthError = env0Err;
                            }
                        } else {
                            lastAuthError = env0Err;
                        }
                    }
                } catch (dErr) {
                    lastAuthError = dErr;
                }
            } else {
                const candidateTiers = opts.iterations ? [opts.iterations] : [600000, 1200000, 2400000];

                for (const tierRounds of candidateTiers) {
                    try {
                        const testKey = await StreamCrypto.deriveMasterKey(
                            passwordOrKey,
                            header.salt,
                            tierRounds,
                            keyfileBytes
                        );

                        // Test Envelope 0 (Primary)
                        try {
                            const env0Bytes = (envelopeBytes.byteLength > env0TotalLen)
                                ? envelopeBytes.subarray(0, env0TotalLen)
                                : envelopeBytes;
                            parsedRaw = await parseManifestEnvelope(env0Bytes, testKey);
                            isDuressDecoy = false;
                            masterKey = testKey;
                            break;
                        } catch (env0Err) {
                            // Test Envelope 1 (Duress Decoy)
                            if (envelopeBytes.byteLength >= env0TotalLen + MANIFEST_HEADER_SIZE + TAG_LENGTH) {
                                try {
                                    const env1Bytes = envelopeBytes.subarray(env0TotalLen);
                                    parsedRaw = await parseManifestEnvelope(env1Bytes, testKey);
                                    isDuressDecoy = true;
                                    masterKey = testKey;
                                    break;
                                } catch (env1Err) {
                                    lastAuthError = env0Err;
                                }
                            } else {
                                lastAuthError = env0Err;
                            }
                        }
                    } catch (dErr) {
                        lastAuthError = dErr;
                    }
                }
            }

            if (!masterKey || !parsedRaw) {
                throw lastAuthError || createOperationError('Failed to decrypt vault manifest (invalid password, keyfile, or corrupted trailer)');
            }
        } else {
            throw new TypeError('passwordOrKey must be a string password or AES-GCM CryptoKey');
        }

        // 5. Build structured catalog
        let filesArray = [];
        let totalSize = 0;
        let fileCount = 0;

        if (Array.isArray(parsedRaw)) {
            filesArray = parsedRaw.map(f => normalizeCatalogEntry(f, header.chunkSize));
            totalSize = filesArray.reduce((acc, f) => acc + (f.size || 0), 0);
            fileCount = filesArray.length;
        } else if (parsedRaw && typeof parsedRaw === 'object') {
            const rawFiles = Array.isArray(parsedRaw.files) ? parsedRaw.files : [];
            filesArray = rawFiles.map(f => normalizeCatalogEntry(f, header.chunkSize));
            fileCount = parsedRaw.fileCount !== undefined ? parsedRaw.fileCount : filesArray.length;
            totalSize = parsedRaw.totalSize !== undefined ? parsedRaw.totalSize : filesArray.reduce((acc, f) => acc + (f.size || 0), 0);
        }

        return {
            version: 3,
            totalSize,
            fileCount,
            files: filesArray,
            header,
            masterKey,
            isDuressDecoy,
            pqcEnvelope
        };
    }

    // =========================================================================
    // 4. SELECTIVE SINGLE-FILE EXTRACTION
    // =========================================================================

    /**
     * Creates an LRU bounded memory cache for decrypted plaintext chunks.
     * Enforces the < 150 MB memory ceiling (default 4 chunks = 16 MB max).
     *
     * Dual-Lifecycle Behavior:
     * - Eviction drops reference without in-place zeroization to avoid buffer aliasing
     *   during active multi-chunk extractions (> 16 MB).
     * - clear() and delete() perform cryptographic byte scrubbing with .fill(0).
     *
     * @param {number} [maxChunks=4] - Maximum number of 4 MB chunks to cache in RAM
     * @returns {Object} Bounded LRU cache interface compatible with Map
     */
    function createBoundedChunkCache(maxChunks = 4) {
        const map = new Map();
        const autoLimit = (typeof navigator !== 'undefined' && typeof navigator.deviceMemory === 'number')
            ? (navigator.deviceMemory >= 8 ? 8 : (navigator.deviceMemory <= 2 ? 2 : 4))
            : 4;
        const limit = Math.max(1, Number(maxChunks) || autoLimit);
        return {
            _map: map,
            _maxChunks: limit,
            has(key) { return map.has(key); },
            get(key) {
                if (!map.has(key)) return undefined;
                const val = map.get(key);
                map.delete(key);
                map.set(key, val);
                return val;
            },
            set(key, val) {
                if (map.has(key)) {
                    const oldVal = map.get(key);
                    if (oldVal && typeof oldVal.fill === 'function' && oldVal !== val) {
                        oldVal.fill(0);
                    }
                    map.delete(key);
                } else if (map.size >= limit) {
                    const oldestKey = map.keys().next().value;
                    const oldestVal = map.get(oldestKey);
                    if (oldestVal && typeof oldestVal.fill === 'function' && oldestVal !== val) {
                        oldestVal.fill(0);
                    }
                    map.delete(oldestKey);
                }
                map.set(key, val);
                return this;
            },
            delete(key) {
                const val = map.get(key);
                if (val && typeof val.fill === 'function') val.fill(0);
                return map.delete(key);
            },
            clear() {
                for (const chunk of map.values()) {
                    if (chunk && typeof chunk.fill === 'function') chunk.fill(0);
                }
                map.clear();
            },
            getMemoryStats() {
                let bytes = 0;
                for (const chunk of map.values()) {
                    if (chunk && chunk.byteLength) bytes += chunk.byteLength;
                }
                return {
                    cachedChunks: map.size,
                    cachedBytes: bytes,
                    maxChunks: limit,
                    maxBytes: limit * 4194304
                };
            },
            entries() { return map.entries(); },
            values() { return map.values(); },
            keys() { return map.keys(); },
            get size() { return map.size; }
        };
    }

    /**
     * Extracts a single file selectively on-demand:
     * - Reads only chunks [chunkStart, chunkEnd] from the vault file using byte range slicing.
     * - Decrypts only those chunks via StreamCrypto.decryptChunk.
     * - Slices out exact file bytes from decrypted chunk span.
     * - Decompresses via native DecompressionStream('deflate-raw') if compressed.
     * - Verifies CRC-32 against manifest entry.
     * - Zero buffering of the rest of the multi-gigabyte vault!
     *
     * @param {*} vaultSource - Vault File, Blob, Uint8Array, ArrayBuffer, or reader function
     * @param {string|CryptoKey} passwordOrKey - Master password or derived CryptoKey
     * @param {Object} targetEntry - Manifest file entry { path, size, offset, compressed, chunkStart, chunkEnd, crc32 }
     * @param {Object} [options={}] - Optional configuration (manifest, chunkCache, iterations, keyfileBytes)
     * @returns {Promise<Uint8Array>} Exact uncompressed original file bytes
     */
    async function extractSingleFile(vaultSource, passwordOrKey, targetEntry, options = {}) {
        const opts = options || {};
        if (!vaultSource) {
            throw createOperationError('Vault source is required');
        }
        // Support both (vaultSource, passwordOrKey, targetEntry, options) and (vaultSource, targetEntry, passwordOrKey, options)
        if (passwordOrKey && typeof passwordOrKey === 'object' && !passwordOrKey.algorithm && typeof passwordOrKey.path === 'string') {
            const tmp = passwordOrKey;
            passwordOrKey = targetEntry;
            targetEntry = tmp;
        }
        if (!targetEntry) {
            throw new TypeError('targetEntry descriptor is required');
        }

        const StreamCrypto = getStreamCrypto();

        // If targetEntry is a string filename and manifest is provided in options, find it
        let entry = targetEntry;
        if (typeof entry === 'string') {
            if (opts.manifest && Array.isArray(opts.manifest.files)) {
                const found = opts.manifest.files.find(f => f.path === entry || f.name === entry);
                if (!found) {
                    throw createOperationError(`File "${entry}" not found in manifest`);
                }
                entry = found;
            } else {
                throw new TypeError('targetEntry is a string path, but options.manifest was not provided');
            }
        } else if (typeof entry === 'object' && entry !== null && entry.localHeaderOffset === undefined && entry.offset === undefined) {
            // Defense-in-depth: If entry object lacks byte offset information, attempt lookup in manifest files
            if (opts.manifest && Array.isArray(opts.manifest.files)) {
                const lookupPath = entry.path || entry.name;
                const found = opts.manifest.files.find(f => f.path === lookupPath || f.name === lookupPath);
                if (found) {
                    entry = { ...found, ...entry };
                }
            }
        }

        // 1. Read vault container header (57 bytes) or reuse pre-parsed header
        const header = (opts.header || (opts.manifest && opts.manifest.header))
            ? (opts.header || opts.manifest.header)
            : await parseVaultHeader(await readRange(vaultSource, 0, V3_HEADER_SIZE), opts);

        if (header.version !== 3) {
            throw createOperationError(`Selective extraction is only supported for v3 streaming vaults (found v${header.version})`);
        }

        // 2. Resolve Master CryptoKey
        const masterKey = await resolveV3MasterKey(vaultSource, header, passwordOrKey, opts);

        // 3. Compute chunk span & vault offsets
        const chunkSize = header.chunkSize || DEFAULT_CHUNK_SIZE;
        const manifestOffset = header.manifestOffset;
        const totalFramedChunkSize = chunkSize + CHUNK_FRAME_OVERHEAD; // 4MB + 20B

        // Determine final chunk index
        // All full chunks are (chunkSize + 20) bytes. The trailer starts at manifestOffset.
        const lastChunkIndex = Number((manifestOffset - 58n) / BigInt(totalFramedChunkSize));

        // Determine target chunk span
        const normalized = normalizeCatalogEntry(entry, chunkSize);
        const chunkStart = Math.max(0, normalized.chunkStart);
        const chunkEnd = Math.min(lastChunkIndex, Math.max(chunkStart, normalized.chunkEnd));

        const chunkCache = opts.chunkCache || null;

        // 4. Read and decrypt chunks [chunkStart, chunkEnd]
        const decryptedChunks = [];

        for (let i = chunkStart; i <= chunkEnd; i++) {
            // Check cache if available
            if (chunkCache && chunkCache.has(i)) {
                const cached = chunkCache.get(i);
                // Retain an independent slice for active span assembly so LRU eviction zeroization cannot corrupt it
                decryptedChunks.push(new Uint8Array(cached.slice(0)));
                continue;
            }

            const isLast = (i === lastChunkIndex);
            const chunkVaultStart = V3_HEADER_SIZE + i * totalFramedChunkSize;

            let chunkVaultEnd;
            if (isLast) {
                chunkVaultEnd = Number(manifestOffset);
            } else {
                chunkVaultEnd = chunkVaultStart + totalFramedChunkSize;
            }

            const chunkFramedBytes = await readRange(vaultSource, chunkVaultStart, chunkVaultEnd);
            const plainChunk = await StreamCrypto.decryptChunk(
                masterKey,
                chunkFramedBytes,
                header.baseIVPrefix,
                i,
                isLast,
                header.salt
            );

            if (chunkCache) {
                chunkCache.set(i, plainChunk);
                // Retain an independent slice for active span assembly so LRU eviction zeroization cannot corrupt it
                decryptedChunks.push(new Uint8Array(plainChunk.slice(0)));
            } else {
                decryptedChunks.push(plainChunk);
            }
        }

        // 5. Concatenate decrypted chunk span
        let spanBytes;
        if (decryptedChunks.length === 1) {
            spanBytes = decryptedChunks[0];
        } else {
            let totalSpanLen = 0;
            for (const c of decryptedChunks) totalSpanLen += c.byteLength;
            spanBytes = new Uint8Array(totalSpanLen);
            let offset = 0;
            for (const c of decryptedChunks) {
                spanBytes.set(c, offset);
                offset += c.byteLength;
            }
        }

        // 6. Locate file payload in span
        const spanBasePlaintextOffset = BigInt(chunkStart) * BigInt(chunkSize);
        const targetLocalHeaderOffset = BigInt(normalized.localHeaderOffset);
        const relPos = Number(targetLocalHeaderOffset - spanBasePlaintextOffset);

        let payloadStart = relPos;
        let payloadLength = normalized.compressedSize;

        // Inspect ZIP Local File Header if present at relPos
        if (relPos >= 0 && relPos + 30 <= spanBytes.byteLength) {
            const view = new DataView(spanBytes.buffer, spanBytes.byteOffset, spanBytes.byteLength);
            const sig = view.getUint32(relPos, true);
            if (sig === ZIP_SIGNATURES.LOCAL_FILE_HEADER) {
                const nameLen = view.getUint16(relPos + 26, true);
                const extraLen = view.getUint16(relPos + 28, true);
                payloadStart = relPos + 30 + nameLen + extraLen;
            }
        }

        if (payloadStart < 0 || payloadStart > spanBytes.byteLength) {
            throw createOperationError(`Invalid file payload position in decrypted chunk span for "${normalized.path}"`);
        }

        // Extract payload bytes
        const payloadEnd = Math.min(spanBytes.byteLength, payloadStart + payloadLength);
        const rawPayload = spanBytes.subarray(payloadStart, payloadEnd);

        // 7. Decompress if compressed
        let extractedBytes;
        if (normalized.compressed && rawPayload.byteLength > 0) {
            const expectedMax = (typeof normalized.size === 'number' && Number.isFinite(normalized.size) && normalized.size >= 0)
                ? normalized.size
                : undefined;
            extractedBytes = await decompressDeflateRaw(rawPayload, expectedMax);
        } else {
            extractedBytes = rawPayload;
        }

        // 8. CRC-32 verification
        if (normalized.crc32 !== undefined && normalized.crc32 !== null) {
            const computedCrc = crc32(extractedBytes);
            if ((computedCrc >>> 0) !== (normalized.crc32 >>> 0)) {
                throw createOperationError(
                    `CRC-32 checksum mismatch for "${normalized.path}": expected 0x${(normalized.crc32 >>> 0).toString(16).padStart(8, '0')}, calculated 0x${(computedCrc >>> 0).toString(16).padStart(8, '0')}`
                );
            }
        }

        try {
            Object.defineProperty(extractedBytes, 'data', {
                value: extractedBytes,
                enumerable: false,
                configurable: true
            });
        } catch (_) {}

        return extractedBytes;
    }

    /**
     * Extracts a specific uncompressed byte range [byteStart, byteEnd] of a file selectively
     * from an encrypted v3 vault without decrypting or loading the entire file into memory.
     *
     * Designed for video and audio on-demand streaming and seeking (< 60 MB RAM peak across multi-GB files).
     *
     * @param {*} vaultSource - Vault File, Blob, Uint8Array, ArrayBuffer, or reader function
     * @param {string|CryptoKey} passwordOrKey - Master password or derived CryptoKey
     * @param {Object|string} targetEntry - Manifest file entry or path string
     * @param {number} byteStart - Zero-indexed start byte in the uncompressed file
     * @param {number} byteEnd - Zero-indexed end byte in the uncompressed file (inclusive)
     * @param {Object} [options={}] - Configuration: { manifest, chunkCache, header, keyfileBytes, iterations }
     * @returns {Promise<Uint8Array>} The requested byte slice
     */
    async function extractFileRange(vaultSource, passwordOrKey, targetEntry, byteStart, byteEnd, options = {}) {
        const opts = options || {};
        if (!vaultSource) {
            throw createOperationError('Vault source is required');
        }
        // Support both (vaultSource, passwordOrKey, targetEntry, byteStart, byteEnd, options)
        // and (vaultSource, targetEntry, passwordOrKey, byteStart, byteEnd, options)
        let actualKey = passwordOrKey;
        let actualEntry = targetEntry;
        if (
            typeof actualKey === 'object' &&
            actualKey !== null &&
            !actualKey.algorithm &&
            (typeof actualEntry === 'string' || (actualEntry && actualEntry.algorithm))
        ) {
            const swap = actualKey;
            actualKey = actualEntry;
            actualEntry = swap;
        }

        if (!actualEntry) {
            throw new TypeError('targetEntry descriptor is required');
        }

        const StreamCrypto = getStreamCrypto();

        // If targetEntry is a string filename and manifest is provided in options, find it
        let entry = actualEntry;
        if (typeof entry === 'string') {
            if (opts.manifest && Array.isArray(opts.manifest.files)) {
                const found = opts.manifest.files.find(f => f.path === entry || f.name === entry);
                if (!found) {
                    throw createOperationError(`File "${entry}" not found in manifest`);
                }
                entry = found;
            } else {
                throw new TypeError('targetEntry is a string path, but options.manifest was not provided');
            }
        } else if (typeof entry === 'object' && entry !== null && entry.localHeaderOffset === undefined && entry.offset === undefined) {
            // Defense-in-depth: If entry object lacks byte offset information, attempt lookup in manifest files
            if (opts.manifest && Array.isArray(opts.manifest.files)) {
                const lookupPath = entry.path || entry.name;
                const found = opts.manifest.files.find(f => f.path === lookupPath || f.name === lookupPath);
                if (found) {
                    entry = { ...found, ...entry };
                }
            }
        }

        // 1. Read vault container header (57 bytes) or reuse pre-parsed header
        const header = (opts.header || (opts.manifest && opts.manifest.header))
            ? (opts.header || opts.manifest.header)
            : await parseVaultHeader(await readRange(vaultSource, 0, V3_HEADER_SIZE), opts);

        if (header.version !== 3) {
            throw createOperationError(`Selective range extraction is only supported for v3 streaming vaults (found v${header.version})`);
        }

        // 2. Resolve Master CryptoKey
        const masterKey = await resolveV3MasterKey(vaultSource, header, actualKey, opts);

        const chunkSize = header.chunkSize || DEFAULT_CHUNK_SIZE;
        const totalFramedChunkSize = chunkSize + 20;
        const manifestOffset = BigInt(header.manifestOffset);
        const lastChunkIndex = Number((manifestOffset - 58n) / BigInt(totalFramedChunkSize));

        const normalized = normalizeCatalogEntry(entry, chunkSize);

        // Fallback for compressed files: full extraction then slice
        if (normalized.compressed) {
            const fullBytes = await extractSingleFile(vaultSource, masterKey, entry, opts);
            const fileSize = fullBytes.byteLength;
            if (fileSize === 0) return new Uint8Array(0);
            const s = Math.max(0, Math.min(Number(byteStart) || 0, fileSize - 1));
            const e = Math.max(s, Math.min((byteEnd !== undefined && byteEnd !== null && !isNaN(Number(byteEnd))) ? Number(byteEnd) : (fileSize - 1), fileSize - 1));
            return fullBytes.slice(s, e + 1);
        }

        // Uncompressed (STORE mode, 0): 1:1 byte mapping to plaintext offsets!
        const localHeaderOffset = BigInt(normalized.localHeaderOffset);
        let headerLen = entry._headerLen;

        // Inspect Local File Header if not cached
        if (headerLen === undefined || headerLen === null) {
            const headerChunkIndex = Number(localHeaderOffset / BigInt(chunkSize));
            const headerRelOffset = Number(localHeaderOffset - BigInt(headerChunkIndex) * BigInt(chunkSize));

            let headerChunk;
            if (opts.chunkCache && opts.chunkCache.has(headerChunkIndex)) {
                headerChunk = opts.chunkCache.get(headerChunkIndex);
            } else {
                const isLast = (headerChunkIndex === lastChunkIndex);
                const chunkVaultStart = V3_HEADER_SIZE + headerChunkIndex * totalFramedChunkSize;
                const chunkVaultEnd = isLast ? Number(manifestOffset) : chunkVaultStart + totalFramedChunkSize;
                const chunkFramedBytes = await readRange(vaultSource, chunkVaultStart, chunkVaultEnd);
                headerChunk = await StreamCrypto.decryptChunk(
                    masterKey,
                    chunkFramedBytes,
                    header.baseIVPrefix,
                    headerChunkIndex,
                    isLast,
                    header.salt
                );
                if (opts.chunkCache) {
                    opts.chunkCache.set(headerChunkIndex, headerChunk);
                }
            }

            if (headerRelOffset >= 0 && headerRelOffset + 30 <= headerChunk.byteLength) {
                const view = new DataView(headerChunk.buffer, headerChunk.byteOffset, headerChunk.byteLength);
                const sig = view.getUint32(headerRelOffset, true);
                if (sig === ZIP_SIGNATURES.LOCAL_FILE_HEADER) {
                    const nameLen = view.getUint16(headerRelOffset + 26, true);
                    const extraLen = view.getUint16(headerRelOffset + 28, true);
                    headerLen = 30 + nameLen + extraLen;
                }
            }

            if (!headerLen) {
                headerLen = 30 + new TextEncoder().encode(normalized.path).length;
            }
            try { entry._headerLen = headerLen; } catch (_) {}
        }

        const payloadPlainOffset = localHeaderOffset + BigInt(headerLen);
        const fileSize = normalized.uncompressedSize;
        if (fileSize <= 0) return new Uint8Array(0);

        const start = Math.max(0, Math.min(Number(byteStart) || 0, fileSize - 1));
        const end = Math.max(start, Math.min((byteEnd !== undefined && byteEnd !== null && !isNaN(Number(byteEnd))) ? Number(byteEnd) : (fileSize - 1), fileSize - 1));
        const requestedLength = end - start + 1;
        if (requestedLength <= 0) return new Uint8Array(0);

        const plainStartPos = payloadPlainOffset + BigInt(start);
        const plainEndPos = payloadPlainOffset + BigInt(end);
        const firstChunkIndex = Number(plainStartPos / BigInt(chunkSize));
        const lastChunkIndexForRange = Number(plainEndPos / BigInt(chunkSize));

        // Read and decrypt only the chunks covering [firstChunkIndex, lastChunkIndexForRange]
        const rangeChunks = [];
        for (let i = firstChunkIndex; i <= lastChunkIndexForRange; i++) {
            if (opts.chunkCache && opts.chunkCache.has(i)) {
                rangeChunks.push({ index: i, chunk: opts.chunkCache.get(i) });
                continue;
            }

            const isLast = (i === lastChunkIndex);
            const chunkVaultStart = V3_HEADER_SIZE + i * totalFramedChunkSize;
            const chunkVaultEnd = isLast ? Number(manifestOffset) : chunkVaultStart + totalFramedChunkSize;

            const chunkFramedBytes = await readRange(vaultSource, chunkVaultStart, chunkVaultEnd);
            const plainChunk = await StreamCrypto.decryptChunk(
                masterKey,
                chunkFramedBytes,
                header.baseIVPrefix,
                i,
                isLast,
                header.salt
            );

            if (opts.chunkCache) {
                opts.chunkCache.set(i, plainChunk);
            }
            rangeChunks.push({ index: i, chunk: plainChunk });
        }

        if (rangeChunks.length === 1) {
            const { index, chunk } = rangeChunks[0];
            const chunkPlainBase = BigInt(index) * BigInt(chunkSize);
            const relStart = Number(plainStartPos - chunkPlainBase);
            return chunk.slice(relStart, relStart + requestedLength);
        } else {
            const result = new Uint8Array(requestedLength);
            let destOffset = 0;
            for (const { index, chunk } of rangeChunks) {
                const chunkPlainBase = BigInt(index) * BigInt(chunkSize);
                const chunkPlainEnd = chunkPlainBase + BigInt(chunk.byteLength);
                const overlapStart = plainStartPos > chunkPlainBase ? plainStartPos : chunkPlainBase;
                const overlapEnd = (plainEndPos + 1n) < chunkPlainEnd ? (plainEndPos + 1n) : chunkPlainEnd;
                if (overlapStart < overlapEnd) {
                    const srcOffset = Number(overlapStart - chunkPlainBase);
                    const copyLen = Number(overlapEnd - overlapStart);
                    result.set(chunk.subarray(srcOffset, srcOffset + copyLen), destOffset);
                    destOffset += copyLen;
                }
            }
            return result;
        }
    }

    /**
     * Selectively extracts multiple files from a vault, sharing decrypted chunk cache
     * so overlapping files in the same chunk are decrypted only once.
     *
     * @param {*} vaultSource - Vault source
     * @param {string|CryptoKey} passwordOrKey - Master password or CryptoKey
     * @param {Array<Object>} targetEntries - Array of manifest entries
     * @param {Object} [options={}]
     * @returns {Promise<Array<{ entry: Object, path: string, data: Uint8Array }>>}
     */
    async function extractMultipleFiles(vaultSource, passwordOrKey, targetEntries, options = {}) {
        const opts = options || {};
        if (!Array.isArray(targetEntries)) {
            throw new TypeError('targetEntries must be an Array');
        }

        const isInternalCache = !opts.chunkCache;
        const chunkCache = opts.chunkCache || createBoundedChunkCache(4);
        const results = [];

        try {
            for (const entry of targetEntries) {
                const data = await extractSingleFile(vaultSource, passwordOrKey, entry, {
                    ...opts,
                    chunkCache
                });
                results.push({
                    entry,
                    path: entry.path || entry.name,
                    data
                });
            }
            return results;
        } finally {
            if (isInternalCache && typeof chunkCache.clear === 'function') {
                chunkCache.clear();
            }
        }
    }

    /**
     * Verifies cryptographic authenticity and bit-rot status across all chunks
     * in a v3 vault without holding decrypted payloads in memory.
     *
     * @param {*} vaultSource - File, Blob, or Uint8Array
     * @param {string|CryptoKey} passwordOrKey - Vault password or derived Master CryptoKey
     * @param {Object} [options={}] - Options (iterations, keyfileBytes, onProgress)
     * @returns {Promise<Object>} Scan results { totalChunks, healthyChunks, damagedChunks, isIntact, header }
     */
    async function verifyAllVaultChunks(vaultSource, passwordOrKey, options = {}) {
        const opts = options || {};
        const StreamCrypto = getStreamCrypto();

        const headerBytes = await readRange(vaultSource, 0, V3_HEADER_SIZE);
        const header = await parseVaultHeader(headerBytes, opts);

        if (header.version !== 3) {
            throw createOperationError(`Deep chunk verification is only supported for v3 streaming vaults (found v${header.version})`);
        }

        const masterKey = await resolveV3MasterKey(vaultSource, header, passwordOrKey, opts);

        const chunkSize = header.chunkSize || DEFAULT_CHUNK_SIZE;
        const totalFramedChunkSize = chunkSize + CHUNK_FRAME_OVERHEAD;
        const manifestOffset = header.manifestOffset;
        const lastChunkIndex = Number((manifestOffset - 58n) / BigInt(totalFramedChunkSize));
        const totalChunks = Math.max(1, lastChunkIndex + 1);

        const healthyChunks = [];
        const damagedChunks = [];

        for (let i = 0; i <= lastChunkIndex; i++) {
            const isLast = (i === lastChunkIndex);
            const chunkVaultStart = V3_HEADER_SIZE + i * totalFramedChunkSize;
            const chunkVaultEnd = isLast ? Number(manifestOffset) : (chunkVaultStart + totalFramedChunkSize);

            try {
                const chunkFramedBytes = await readRange(vaultSource, chunkVaultStart, chunkVaultEnd);
                const plainChunk = await StreamCrypto.decryptChunk(
                    masterKey,
                    chunkFramedBytes,
                    header.baseIVPrefix,
                    i,
                    isLast,
                    header.salt
                );
                // Zeroize immediately to preserve memory bound (<150 MB)
                if (plainChunk && typeof plainChunk.fill === 'function') {
                    plainChunk.fill(0);
                }
                healthyChunks.push(i);
            } catch (err) {
                damagedChunks.push({
                    chunkIndex: i,
                    startOffset: chunkVaultStart,
                    endOffset: chunkVaultEnd,
                    error: err.message || 'AES-GCM authentication tag mismatch (bit-rot detected)'
                });
            }

            if (typeof opts.onProgress === 'function') {
                opts.onProgress({
                    current: i + 1,
                    total: totalChunks,
                    percent: Math.round(((i + 1) / totalChunks) * 100),
                    healthyCount: healthyChunks.length,
                    damagedCount: damagedChunks.length
                });
            }
        }

        return {
            totalChunks,
            healthyChunks,
            damagedChunks,
            isIntact: damagedChunks.length === 0,
            healthScore: Math.round((healthyChunks.length / totalChunks) * 100),
            header
        };
    }

    /**
     * Fault-tolerant vault salvage & recovery engine:
     * Rescues all undamaged files from a corrupted or bit-rotted vault archive.
     *
     * @param {*} vaultSource - File, Blob, or Uint8Array
     * @param {string|CryptoKey} passwordOrKey - Vault password or derived Master CryptoKey
     * @param {Object} [options={}] - Options (iterations, keyfileBytes, onProgress, vaultName)
     * @returns {Promise<Object>} Recovery result { rescuedFiles, corruptedFiles, reportText, totalFiles, rescueRate }
     */
    async function salvageVault(vaultSource, passwordOrKey, options = {}) {
        const opts = options || {};
        const StreamCrypto = getStreamCrypto();

        const headerBytes = await readRange(vaultSource, 0, V3_HEADER_SIZE);
        const header = await parseVaultHeader(headerBytes, opts);

        const masterKey = await resolveV3MasterKey(vaultSource, header, passwordOrKey, {
            ...opts,
            allowFallbackOnManifestFail: true
        });

        // Try reading manifest
        let manifest = null;
        try {
            manifest = await readVaultManifest(vaultSource, masterKey, opts);
        } catch (err) {
            console.warn('[StreamUnpacker.salvageVault] Manifest reading failed:', err);
        }

        const rescuedFiles = [];
        const corruptedFiles = [];
        const chunkSize = header.chunkSize || DEFAULT_CHUNK_SIZE;
        const chunkCache = createBoundedChunkCache(4);

        if (manifest && Array.isArray(manifest.files) && manifest.files.length > 0) {
            const files = manifest.files;
            for (let i = 0; i < files.length; i++) {
                const entry = files[i];
                if (typeof opts.onProgress === 'function') {
                    opts.onProgress({
                        file: entry.path,
                        current: i + 1,
                        total: files.length,
                        percent: Math.round(((i + 1) / files.length) * 100),
                        rescuedCount: rescuedFiles.length,
                        corruptedCount: corruptedFiles.length
                    });
                }

                try {
                    const data = await extractSingleFile(vaultSource, masterKey, entry, {
                        ...opts,
                        header,
                        manifest,
                        chunkCache
                    });
                    rescuedFiles.push({
                        entry,
                        path: entry.path,
                        size: entry.size,
                        data,
                        crc32: entry.crc32
                    });
                } catch (err) {
                    corruptedFiles.push({
                        entry,
                        path: entry.path,
                        size: entry.size,
                        error: err.message || 'Chunk decryption or CRC-32 integrity failure'
                    });
                }
            }
        } else {
            // Manifest trailer was corrupted: sweep intact chunks
            const manifestOffset = header.manifestOffset;
            const totalFramedChunkSize = chunkSize + CHUNK_FRAME_OVERHEAD;
            const lastChunkIndex = Number((manifestOffset - 58n) / BigInt(totalFramedChunkSize));

            const intactChunks = [];
            for (let i = 0; i <= lastChunkIndex; i++) {
                const isLast = (i === lastChunkIndex);
                const chunkVaultStart = V3_HEADER_SIZE + i * totalFramedChunkSize;
                const chunkVaultEnd = isLast ? Number(manifestOffset) : (chunkVaultStart + totalFramedChunkSize);
                try {
                    const chunkFramedBytes = await readRange(vaultSource, chunkVaultStart, chunkVaultEnd);
                    const plainChunk = await StreamCrypto.decryptChunk(
                        masterKey,
                        chunkFramedBytes,
                        header.baseIVPrefix,
                        i,
                        isLast,
                        header.salt
                    );
                    intactChunks.push({ index: i, data: plainChunk });
                } catch (err) {
                    corruptedFiles.push({
                        path: `[Damaged Chunk #${i}]`,
                        size: chunkSize,
                        error: err.message || 'AES-GCM authentication failure'
                    });
                }
            }

            if (intactChunks.length > 0) {
                let totalLen = 0;
                for (const c of intactChunks) totalLen += c.data.byteLength;
                const streamBytes = new Uint8Array(totalLen);
                let off = 0;
                for (const c of intactChunks) {
                    streamBytes.set(c.data, off);
                    off += c.data.byteLength;
                }
                rescuedFiles.push({
                    path: 'salvaged_stream_payload.bin',
                    size: streamBytes.byteLength,
                    data: streamBytes
                });
            }
        }

        chunkCache.clear();

        const totalEntries = rescuedFiles.length + corruptedFiles.length;
        const rescueRate = totalEntries > 0 ? ((rescuedFiles.length / totalEntries) * 100).toFixed(1) : '0.0';

        const reportLines = [
            '================================================================================',
            '           ZevSafe Fault-Tolerant Vault Salvage & Recovery Report               ',
            '================================================================================',
            `Date:                  ${new Date().toISOString()}`,
            `Vault File:            ${opts.vaultName || 'vault.zsafe'}`,
            `Container Version:     v${header.version} (ZV3\\0 Streaming AEAD)`,
            `Total Catalog Entries: ${totalEntries}`,
            `Successfully Rescued:  ${rescuedFiles.length} (${rescueRate}%)`,
            `Damaged / Quarantined: ${corruptedFiles.length} (${(100 - parseFloat(rescueRate)).toFixed(1)}%)`,
            '--------------------------------------------------------------------------------',
            'STATUS BREAKDOWN BY FILE:',
            '--------------------------------------------------------------------------------'
        ];

        for (const f of rescuedFiles) {
            reportLines.push(`  [RESCUED]   ${f.path} (${(f.size || 0).toLocaleString()} bytes)`);
        }
        for (const f of corruptedFiles) {
            reportLines.push(`  [QUARANTINE] ${f.path} (${(f.size || 0).toLocaleString()} bytes) - ${f.error}`);
        }

        reportLines.push('================================================================================');
        reportLines.push('Zero-Knowledge Assurance: All recovery operations were executed 100% locally in');
        reportLines.push('client-side volatile memory. Zero plaintext or telemetry was transmitted.');
        reportLines.push('================================================================================');

        const reportText = reportLines.join('\r\n');

        return {
            rescuedFiles,
            corruptedFiles,
            reportText,
            totalFiles: totalEntries,
            rescueRate
        };
    }

    /**
     * Scans an arbitrary buffer, File, or Blob to locate the byte offset
     * of an embedded ZevSafe v3 vault (ZV3\0).
     * Enables Steganographic Polyglot Media Camouflage:
     * Valid images/videos/audio with an appended encrypted vault can be unlocked seamlessly!
     *
     * @param {Uint8Array|ArrayBuffer|Blob|File} bufferOrSource
     * @returns {Promise<number>} Byte offset of vault container (0 if standard vault, >0 if polyglot, -1 if none)
     */
    async function findPolyglotVaultOffset(bufferOrSource) {
        if (!bufferOrSource) return -1;

        // Fast path for memory buffers
        if (bufferOrSource instanceof Uint8Array || bufferOrSource instanceof ArrayBuffer || ArrayBuffer.isView(bufferOrSource)) {
            const u8 = bufferOrSource instanceof Uint8Array
                ? bufferOrSource
                : (bufferOrSource instanceof ArrayBuffer ? new Uint8Array(bufferOrSource) : new Uint8Array(bufferOrSource.buffer, bufferOrSource.byteOffset, bufferOrSource.byteLength));

            if (u8.byteLength < MIN_VAULT_SIZE) return -1;

            // Direct check at offset 0
            if (u8[0] === V3_MAGIC[0] && u8[1] === V3_MAGIC[1] && u8[2] === V3_MAGIC[2] && u8[3] === V3_MAGIC[3]) {
                return 0;
            }
            if (u8[0] === V2_MAGIC[0] && u8[1] === V2_MAGIC[1] && u8[2] === V2_MAGIC[2] && u8[3] === V2_MAGIC[3]) {
                return 0;
            }

            // Scan for V3_MAGIC
            const limit = u8.byteLength - V3_HEADER_SIZE;
            for (let i = 1; i <= limit; i++) {
                if (u8[i] === 0x5A && u8[i+1] === 0x56 && u8[i+2] === 0x33 && u8[i+3] === 0x00 && u8[i+4] === 0x03) {
                    return i;
                }
            }
            return -1;
        }

        // Streaming/Chunked search for File / Blob sources
        const totalSize = getSourceTotalSize(bufferOrSource);
        if (totalSize !== null && totalSize < MIN_VAULT_SIZE) return -1;

        // Check offset 0 first
        const headerCheck = await readRange(bufferOrSource, 0, Math.min(57, totalSize || 57));
        if (headerCheck.byteLength >= 4) {
            if (headerCheck[0] === V3_MAGIC[0] && headerCheck[1] === V3_MAGIC[1] && headerCheck[2] === V3_MAGIC[2] && headerCheck[3] === V3_MAGIC[3]) {
                return 0;
            }
            if (headerCheck[0] === V2_MAGIC[0] && headerCheck[1] === V2_MAGIC[1] && headerCheck[2] === V2_MAGIC[2] && headerCheck[3] === V2_MAGIC[3]) {
                return 0;
            }
        }

        // Sliding window scan: scan in 256 KB blocks with 4-byte overlap
        const CHUNK_SCAN_SIZE = 256 * 1024;
        const scanLimit = totalSize !== null ? totalSize : 100 * 1024 * 1024;
        let currentPos = 0;

        while (currentPos < scanLimit) {
            const readEnd = Math.min(scanLimit, currentPos + CHUNK_SCAN_SIZE + 4);
            const block = await readRange(bufferOrSource, currentPos, readEnd);
            if (block.byteLength < 5) break;

            const blockLimit = block.byteLength - 5;
            for (let j = 0; j <= blockLimit; j++) {
                if (block[j] === 0x5A && block[j+1] === 0x56 && block[j+2] === 0x33 && block[j+3] === 0x00 && block[j+4] === 0x03) {
                    return currentPos + j;
                }
            }

            currentPos += CHUNK_SCAN_SIZE;
            if (readEnd >= scanLimit) break;
        }

        return -1;
    }

    // =========================================================================
    // 5. FULL STREAMING VAULT DECRYPTION (createStreamingVaultDecryptor)
    // =========================================================================

    /**
     * Creates a ReadableStream<Uint8Array> that decrypts a v3 streaming vault on the fly:
     * - Reads incoming vault stream
     * - Skips and parses 57-byte container header
     * - Pipes ciphertext chunks through StreamCrypto.createChunkDecryptorStream
     * - Discards encrypted manifest trailer so only original ZIP64 payload is emitted
     * - Streams decrypted ZIP64 payload chunk-by-chunk to an output consumer without buffering in memory
     *
     * @param {ReadableStream<Uint8Array>|File|Blob} vaultStream - Encrypted vault stream or source
     * @param {string|CryptoKey} passwordOrKey - Master password or AES-GCM CryptoKey
     * @param {Object} [options={}] - Optional configuration (iterations, keyfileBytes, onHeader)
     * @returns {ReadableStream<Uint8Array>} Decrypted ZIP64 payload stream
     */
    function createStreamingVaultDecryptor(vaultStream, passwordOrKey, options = {}) {
        if (!vaultStream) {
            throw new TypeError('vaultStream is required');
        }

        const opts = options || {};
        const StreamCrypto = getStreamCrypto();

        let sourceStream = vaultStream;
        if (typeof sourceStream.stream === 'function') {
            sourceStream = sourceStream.stream();
        }

        if (!sourceStream || typeof sourceStream.getReader !== 'function') {
            throw new TypeError('vaultStream must be a ReadableStream or object with .stream()');
        }

        let decryptorReader = null;
        let sourceReader = null;
        let pumpPromise = null;

        async function startPumping() {
            const reader = sourceStream.getReader();
            sourceReader = reader;
            let headerAccumulator = new Uint8Array(0);

            // 1. Read first 57 bytes for container header
            while (headerAccumulator.byteLength < V3_HEADER_SIZE) {
                const { done, value } = await reader.read();
                if (done) {
                    throw createOperationError('File is too small to be a valid vault');
                }
                if (value && value.byteLength > 0) {
                    headerAccumulator = concatBuffers(headerAccumulator, value);
                }
            }

            const headerBytes = headerAccumulator.subarray(0, V3_HEADER_SIZE);
            const initialCiphertext = headerAccumulator.subarray(V3_HEADER_SIZE);

            const header = await parseVaultHeader(headerBytes, opts);
            if (header.version !== 3) {
                throw createOperationError(`Streaming decryptor requires v3 vault container, got v${header.version}`);
            }

            if (header.hasKeyfile && !opts.keyfileBytes && !isCryptoKeyObject(passwordOrKey)) {
                throw createOperationError('This v3 vault was encrypted with a keyfile. Please provide the keyfile.');
            }

            // 2. Derive master key if string password or PQC key provided
            const masterKey = await resolveV3MasterKey(vaultStream, header, passwordOrKey, opts);

            if (typeof opts.onHeader === 'function') {
                opts.onHeader(header);
            }

            // 3. Create Chunk Decryptor TransformStream
            const decryptorTransform = StreamCrypto.createChunkDecryptorStream(
                masterKey,
                header.baseIVPrefix,
                header.salt,
                header.chunkSize
            );

            decryptorReader = decryptorTransform.readable.getReader();
            const writer = decryptorTransform.writable.getWriter();

            // Total ciphertext bytes before manifest trailer:
            const maxCiphertextBytes = header.manifestOffset > BigInt(V3_HEADER_SIZE)
                ? (header.manifestOffset - BigInt(V3_HEADER_SIZE))
                : -1n;

            let sentBytes = 0n;

            // 4. Background Pumping Task with Backpressure
            (async () => {
                try {
                    // Send leftover initial ciphertext if any
                    if (initialCiphertext.byteLength > 0) {
                        let toSend = initialCiphertext;
                        if (maxCiphertextBytes >= 0n) {
                            const rem = maxCiphertextBytes - sentBytes;
                            if (BigInt(toSend.byteLength) > rem) {
                                toSend = toSend.subarray(0, Number(rem));
                            }
                        }
                        if (toSend.byteLength > 0) {
                            sentBytes += BigInt(toSend.byteLength);
                            await writer.write(toSend);
                        }
                    }

                    // Pump remaining stream until stream end or trailer start
                    while (maxCiphertextBytes < 0n || sentBytes < maxCiphertextBytes) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (value && value.byteLength > 0) {
                            let toSend = value;
                            if (maxCiphertextBytes >= 0n) {
                                const rem = maxCiphertextBytes - sentBytes;
                                if (BigInt(toSend.byteLength) > rem) {
                                    toSend = toSend.subarray(0, Number(rem));
                                }
                            }
                            if (toSend.byteLength > 0) {
                                sentBytes += BigInt(toSend.byteLength);
                                await writer.write(toSend);
                            }
                            if (maxCiphertextBytes >= 0n && sentBytes >= maxCiphertextBytes) {
                                break;
                            }
                        }
                    }

                    await writer.close();
                } catch (pumpErr) {
                    await writer.abort(pumpErr).catch(() => {});
                    await reader.cancel(pumpErr).catch(() => {});
                } finally {
                    try {
                        reader.releaseLock();
                    } catch (_) {}
                }
            })();
        }

        pumpPromise = startPumping();

        return new ReadableStream({
            async pull(controller) {
                try {
                    await pumpPromise;
                    const { done, value } = await decryptorReader.read();
                    if (done) {
                        controller.close();
                    } else {
                        controller.enqueue(value);
                    }
                } catch (err) {
                    controller.error(err);
                }
            },

            async cancel(reason) {
                if (decryptorReader) {
                    await decryptorReader.cancel(reason).catch(() => {});
                }
                if (sourceReader) {
                    await sourceReader.cancel(reason).catch(() => {});
                }
            }
        });
    }

    // =========================================================================
    // 6. UNIFIED ROUTE SELECTOR (decryptVault)
    // =========================================================================

    /**
     * Unified automatic route selector:
     * - Detects format version (v1, v2, or v3)
     * - Routes to decryptV1Vault, decryptV2Vault, or streaming v3 decryptor
     * - Returns decrypted archive bytes
     *
     * @param {*} vaultSource - Vault buffer, Uint8Array, or File
     * @param {string} password - Master password
     * @param {Object} [options={}] - Optional configuration
     * @returns {Promise<Uint8Array>}
     */
    async function decryptVault(vaultSource, password, options = {}) {
        const opts = options || {};
        const version = await detectVaultVersion(vaultSource);

        if (version === 1) {
            const bytes = await readRange(vaultSource, 0, undefined);
            return await decryptV1Vault(bytes, password, opts);
        }

        if (version === 2) {
            const bytes = await readRange(vaultSource, 0, undefined);
            return await decryptV2Vault(bytes, password, opts.keyfileBytes, opts);
        }

        if (version === 3) {
            let effectivePasswordOrKey = password;
            if (!isCryptoKeyObject(password)) {
                const headerBytes = await readRange(vaultSource, 0, V3_HEADER_SIZE);
                const header = await parseVaultHeader(headerBytes, opts);
                if (header.hasPqc) {
                    effectivePasswordOrKey = await resolveV3MasterKey(vaultSource, header, password, opts);
                }
            }

            // If vaultSource is already an in-memory buffer or File, stream-decrypt to Uint8Array
            let stream;
            if (vaultSource && typeof vaultSource.stream === 'function') {
                stream = vaultSource.stream();
            } else {
                const bytes = await readRange(vaultSource, 0, undefined);
                stream = new ReadableStream({
                    start(ctrl) {
                        ctrl.enqueue(bytes);
                        ctrl.close();
                    }
                });
            }

            const decryptStream = createStreamingVaultDecryptor(stream, effectivePasswordOrKey, opts);
            const reader = decryptStream.getReader();
            const chunks = [];
            let totalLen = 0;

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                    chunks.push(value);
                    totalLen += value.byteLength;
                }
            }

            const out = new Uint8Array(totalLen);
            let offset = 0;
            for (const c of chunks) {
                out.set(c, offset);
                offset += c.byteLength;
            }
            return out;
        }

        throw createOperationError(`Unsupported vault format version: ${version}`);
    }

    // =========================================================================
    // EXPORTS
    // =========================================================================

    return {
        // Constants
        V3_MAGIC,
        V2_MAGIC,
        V3_VERSION,
        V2_VERSION,
        V1_VERSION,
        V3_HEADER_SIZE,
        V2_HEADER_SIZE,
        V1_HEADER_SIZE,
        MIN_VAULT_SIZE,
        DEFAULT_CHUNK_SIZE,
        MANIFEST_HEADER_SIZE,
        FLAG_KEYFILE,
        FLAG_DURESS,
        FLAG_ARGON2ID,
        FLAG_PQC,

        // CRC-32 & Decompression Primitives
        CRC32,
        crc32,
        decompressDeflateRaw,

        // Format Sniffing & Header Parsing
        detectVaultVersion,
        parseVaultHeader,
        isV3Format,
        isV2Format,
        isV1Format,

        // Backward-Compatible Decryptors
        decryptV1Vault,
        decryptV2Vault,
        decryptVault,

        // Manifest Reading & Instant Browsing
        parseManifestEnvelope,
        readVaultManifest,
        resolveV3MasterKey,
        isCryptoKeyObject,
        sanitizeEntryPath,

        // Selective Extraction
        createBoundedChunkCache,
        extractSingleFile,
        extractFileRange,
        extractMultipleFiles,

        // Vault Health & Fault-Tolerant Partial Recovery
        verifyAllVaultChunks,
        salvageVault,

        // Steganographic Forensic Camouflage (Polyglot Offset Locator)
        findPolyglotVaultOffset,

        // Full Streaming Decryption
        createStreamingVaultDecryptor,

        // Range Reader Utility
        readRange
    };
}));
