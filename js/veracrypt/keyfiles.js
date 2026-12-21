/**
 * ZevSafe — VeraCrypt Keyfile Pool Mixer
 * js/veracrypt/keyfiles.js
 *
 * Implements the VeraCrypt keyfile mixing algorithm (matching VeraCrypt's
 * src/Volume/Keyfile.cpp and src/Common/Keyfiles.c):
 *   - 64-byte keyfile pool initialized to zero
 *   - For each keyfile:
 *       * Running IEEE CRC-32 initialized to 0xFFFFFFFF (NO final XOR)
 *       * Pool write cursor reset to 0
 *       * Only the first 1,048,576 bytes (1 MiB) are processed
 *       * For each byte: update CRC-32, add 4 bytes (MSB first: >>24, >>16,
 *         >>8, >>0) modulo 256 into pool[writePos++] wrapping at 64
 *   - Note: Because writePos and crc reset per keyfile and mixing is modular
 *     addition (+ mod 256), keyfile order is commutative (matching desktop
 *     VeraCrypt).
 *   - Combining with password:
 *       * Max password length: 128 UTF-8 bytes
 *       * If NO keyfiles are supplied, return a copy of passwordBytes without
 *         padding.
 *       * If >= 1 keyfiles are supplied, pad password with zeros up to at
 *         least 64 bytes (preserving length if 65..128 bytes), then XOR
 *         pool[0..63] into output[0..63].
 *
 * UMD exports:
 *   Node CommonJS: require('./keyfiles.js')
 *   Browser global: window.ZevVeraCryptKeyfiles / globalThis.ZevVeraCryptKeyfiles
 */

(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && typeof module.exports === 'object') {
        module.exports = factory();
    } else {
        const api = factory();
        root.ZevVeraCryptKeyfiles = api;
        if (typeof globalThis !== 'undefined') {
            globalThis.ZevVeraCryptKeyfiles = api;
        }
    }
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    const MAX_PASSWORD_BYTES = 128;
    const POOL_SIZE = 64;
    const KEYFILE_MAX_READ = 1048576; // 1 MiB

    // Standard IEEE 802.3 reflected CRC-32 lookup table (polynomial 0xEDB88320)
    const CRC32_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        CRC32_TABLE[i] = c >>> 0;
    }

    function toUint8View(buf, label) {
        if (buf instanceof Uint8Array) {
            return buf;
        }
        if (buf instanceof ArrayBuffer) {
            return new Uint8Array(buf);
        }
        if (ArrayBuffer.isView(buf)) {
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        }
        throw new TypeError(label + ' must be a Uint8Array, ArrayBuffer, or TypedArray.');
    }

    /**
     * Running CRC-32 update (UPDC32) with NO final XOR.
     * Caller passes initial seed 0xFFFFFFFF (defaults to 0xFFFFFFFF if omitted).
     */
    function crc32Running(crc, bytes) {
        const data = toUint8View(bytes, 'CRC-32 input');
        let c = (crc === undefined ? 0xFFFFFFFF : crc) >>> 0;
        for (let i = 0; i < data.byteLength; i++) {
            c = (CRC32_TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8)) >>> 0;
        }
        return c >>> 0;
    }

    /**
     * Mix keyfiles into password bytes using VeraCrypt's 64-byte CRC-32 pool.
     * Returns a freshly allocated Uint8Array (does not mutate inputs).
     */
    function applyKeyfiles(passwordBytes, keyfileBuffers) {
        const pw = passwordBytes === undefined || passwordBytes === null
            ? new Uint8Array(0)
            : toUint8View(passwordBytes, 'passwordBytes');

        if (pw.byteLength > MAX_PASSWORD_BYTES) {
            throw new RangeError(
                'Password exceeds VeraCrypt maximum of ' + MAX_PASSWORD_BYTES +
                ' UTF-8 bytes (got ' + pw.byteLength + ').'
            );
        }

        if (!keyfileBuffers || keyfileBuffers.length === 0) {
            const copy = new Uint8Array(pw.byteLength);
            copy.set(pw);
            return copy;
        }

        if (!Array.isArray(keyfileBuffers)) {
            throw new TypeError('keyfileBuffers must be an array of Uint8Array/ArrayBuffer values.');
        }

        const pool = new Uint8Array(POOL_SIZE);
        const outLen = Math.max(pw.byteLength, POOL_SIZE);
        const out = new Uint8Array(outLen);

        try {
            for (let f = 0; f < keyfileBuffers.length; f++) {
                const kf = toUint8View(keyfileBuffers[f], 'keyfileBuffers[' + f + ']');
                const limit = Math.min(kf.byteLength, KEYFILE_MAX_READ);
                let crc = 0xFFFFFFFF;
                let writePos = 0;

                for (let i = 0; i < limit; i++) {
                    crc = (CRC32_TABLE[(crc ^ kf[i]) & 0xFF] ^ (crc >>> 8)) >>> 0;
                    pool[writePos] = (pool[writePos] + ((crc >>> 24) & 0xFF)) & 0xFF;
                    writePos++;
                    pool[writePos] = (pool[writePos] + ((crc >>> 16) & 0xFF)) & 0xFF;
                    writePos++;
                    pool[writePos] = (pool[writePos] + ((crc >>> 8) & 0xFF)) & 0xFF;
                    writePos++;
                    pool[writePos] = (pool[writePos] + (crc & 0xFF)) & 0xFF;
                    writePos++;
                    if (writePos >= POOL_SIZE) {
                        writePos = 0;
                    }
                }
            }

            // Copy password (bytes >= pw.byteLength remain zero-padded)
            out.set(pw);

            // XOR 64-byte keyfile pool into first 64 bytes of password
            for (let i = 0; i < POOL_SIZE; i++) {
                out[i] ^= pool[i];
            }

            return out;
        } catch (err) {
            out.fill(0);
            throw err;
        } finally {
            pool.fill(0);
        }
    }

    return {
        MAX_PASSWORD_BYTES: MAX_PASSWORD_BYTES,
        POOL_SIZE: POOL_SIZE,
        KEYFILE_MAX_READ: KEYFILE_MAX_READ,
        crc32Running: crc32Running,
        applyKeyfiles: applyKeyfiles
    };
}));
