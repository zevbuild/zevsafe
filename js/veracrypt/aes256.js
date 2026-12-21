/**
 * ZevSafe — Pure-JS FIPS-197 AES-256 Block Cipher
 * js/veracrypt/aes256.js
 *
 * 100% client-side, zero-dependency, zero-network AES-256 ECB single-block
 * cipher for IEEE 1619 AES-256-XTS (VeraCrypt container support).
 *
 * Uses precomputed T-tables (forward) and Equivalent Inverse Cipher tables
 * (reverse) derived strictly from FIPS-197 GF(2^8) polynomial 0x11B for fast
 * multi-megabyte volume processing in browser RAM.
 *
 * UMD exports:
 *   Node CommonJS: require('./aes256.js')
 *   Browser global: window.ZevVeraCryptAES256 / globalThis.ZevVeraCryptAES256
 */

(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && typeof module.exports === 'object') {
        module.exports = factory();
    } else {
        const api = factory();
        root.ZevVeraCryptAES256 = api;
        if (typeof globalThis !== 'undefined') {
            globalThis.ZevVeraCryptAES256 = api;
        }
    }
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    // =========================================================================
    // FIPS-197 S-BOX & TABLE GENERATION
    // =========================================================================

    function gfMul(a, b) {
        let p = 0;
        let aa = a & 0xFF;
        let bb = b & 0xFF;
        for (let i = 0; i < 8; i++) {
            if (bb & 1) p ^= aa;
            const hi = aa & 0x80;
            aa = (aa << 1) & 0xFF;
            if (hi) aa ^= 0x1B;
            bb >>>= 1;
        }
        return p & 0xFF;
    }

    function gfInv(a) {
        if (a === 0) return 0;
        // a^254 in GF(2^8)
        let r = 1;
        let base = a & 0xFF;
        let exp = 254;
        while (exp > 0) {
            if (exp & 1) r = gfMul(r, base);
            base = gfMul(base, base);
            exp >>>= 1;
        }
        return r;
    }

    function rotl8(x, n) {
        return ((x << n) | (x >>> (8 - n))) & 0xFF;
    }

    function rotr32(x, n) {
        return ((x >>> n) | (x << (32 - n))) >>> 0;
    }

    const SBOX = new Uint8Array(256);
    const INV_SBOX = new Uint8Array(256);

    for (let x = 0; x < 256; x++) {
        const inv = gfInv(x);
        const s = (inv ^ rotl8(inv, 1) ^ rotl8(inv, 2) ^ rotl8(inv, 3) ^ rotl8(inv, 4) ^ 0x63) & 0xFF;
        SBOX[x] = s;
        INV_SBOX[s] = x;
    }

    // Forward T-tables (big-endian word packing)
    const T0 = new Uint32Array(256);
    const T1 = new Uint32Array(256);
    const T2 = new Uint32Array(256);
    const T3 = new Uint32Array(256);

    // Inverse T-tables for Equivalent Inverse Cipher (big-endian word packing)
    const TD0 = new Uint32Array(256);
    const TD1 = new Uint32Array(256);
    const TD2 = new Uint32Array(256);
    const TD3 = new Uint32Array(256);

    // InvMixColumns helper table (used to convert middle decryption round keys)
    const U0 = new Uint32Array(256);
    const U1 = new Uint32Array(256);
    const U2 = new Uint32Array(256);
    const U3 = new Uint32Array(256);

    for (let x = 0; x < 256; x++) {
        const s = SBOX[x];
        const s2 = gfMul(s, 2);
        const s3 = gfMul(s, 3);
        const t = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
        T0[x] = t;
        T1[x] = rotr32(t, 8);
        T2[x] = rotr32(t, 16);
        T3[x] = rotr32(t, 24);

        const si = INV_SBOX[x];
        const td = (
            (gfMul(si, 0x0E) << 24) |
            (gfMul(si, 0x09) << 16) |
            (gfMul(si, 0x0D) << 8) |
            gfMul(si, 0x0B)
        ) >>> 0;
        TD0[x] = td;
        TD1[x] = rotr32(td, 8);
        TD2[x] = rotr32(td, 16);
        TD3[x] = rotr32(td, 24);

        const u = (
            (gfMul(x, 0x0E) << 24) |
            (gfMul(x, 0x09) << 16) |
            (gfMul(x, 0x0D) << 8) |
            gfMul(x, 0x0B)
        ) >>> 0;
        U0[x] = u;
        U1[x] = rotr32(u, 8);
        U2[x] = rotr32(u, 16);
        U3[x] = rotr32(u, 24);
    }

    const RCON = new Uint8Array([
        0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40
    ]);

    function readU32BE(buf, offset) {
        return (
            ((buf[offset] << 24) |
             (buf[offset + 1] << 16) |
             (buf[offset + 2] << 8) |
             buf[offset + 3]) >>> 0
        );
    }

    function writeU32BE(buf, offset, val) {
        buf[offset] = (val >>> 24) & 0xFF;
        buf[offset + 1] = (val >>> 16) & 0xFF;
        buf[offset + 2] = (val >>> 8) & 0xFF;
        buf[offset + 3] = val & 0xFF;
    }

    // =========================================================================
    // AES-256 KEY EXPANSION & CIPHER INSTANCE
    // =========================================================================

    function assertBytes(val, exactLen, minLen, label) {
        if (!(val instanceof Uint8Array)) {
            throw new TypeError(label + ' must be a Uint8Array.');
        }
        if (exactLen !== null && val.byteLength !== exactLen) {
            throw new RangeError(label + ' must be exactly ' + exactLen + ' bytes (got ' + val.byteLength + ').');
        }
        if (minLen !== null && val.byteLength < minLen) {
            throw new RangeError(label + ' must be at least ' + minLen + ' bytes (got ' + val.byteLength + ').');
        }
    }

    function createCipher(key32) {
        assertBytes(key32, 32, null, 'AES-256 key');

        const encKeys = new Uint32Array(60); // 15 rounds * 4 words
        const decKeys = new Uint32Array(60);
        let wiped = false;

        // Initial 8 words from 256-bit key
        for (let i = 0; i < 8; i++) {
            encKeys[i] = readU32BE(key32, i * 4);
        }

        // AES-256 key expansion (Nk = 8, Nr = 14)
        for (let i = 8; i < 60; i++) {
            let temp = encKeys[i - 1];
            const mod = i & 7;
            if (mod === 0) {
                temp = (
                    (SBOX[(temp >>> 16) & 0xFF] << 24) |
                    (SBOX[(temp >>> 8) & 0xFF] << 16) |
                    (SBOX[temp & 0xFF] << 8) |
                    SBOX[(temp >>> 24) & 0xFF]
                ) >>> 0;
                temp = (temp ^ (RCON[(i >>> 3) - 1] << 24)) >>> 0;
            } else if (mod === 4) {
                temp = (
                    (SBOX[(temp >>> 24) & 0xFF] << 24) |
                    (SBOX[(temp >>> 16) & 0xFF] << 16) |
                    (SBOX[(temp >>> 8) & 0xFF] << 8) |
                    SBOX[temp & 0xFF]
                ) >>> 0;
            }
            encKeys[i] = (encKeys[i - 8] ^ temp) >>> 0;
        }

        // Equivalent Inverse Cipher decryption round keys
        for (let i = 0; i < 4; i++) {
            decKeys[i] = encKeys[56 + i];
            decKeys[56 + i] = encKeys[i];
        }
        for (let r = 1; r < 14; r++) {
            const srcBase = (14 - r) * 4;
            const dstBase = r * 4;
            for (let j = 0; j < 4; j++) {
                const w = encKeys[srcBase + j];
                decKeys[dstBase + j] = (
                    U0[(w >>> 24) & 0xFF] ^
                    U1[(w >>> 16) & 0xFF] ^
                    U2[(w >>> 8) & 0xFF] ^
                    U3[w & 0xFF]
                ) >>> 0;
            }
        }

        function encryptBlock(in16, out16) {
            if (wiped) {
                throw new Error('AES-256 cipher instance has been wiped.');
            }
            assertBytes(in16, null, 16, 'AES-256 input block');
            const dst = out16 === undefined ? new Uint8Array(16) : out16;
            assertBytes(dst, null, 16, 'AES-256 output block');

            let s0 = (readU32BE(in16, 0) ^ encKeys[0]) >>> 0;
            let s1 = (readU32BE(in16, 4) ^ encKeys[1]) >>> 0;
            let s2 = (readU32BE(in16, 8) ^ encKeys[2]) >>> 0;
            let s3 = (readU32BE(in16, 12) ^ encKeys[3]) >>> 0;

            let t0, t1, t2, t3;
            let k = 4;
            for (let r = 1; r < 14; r++) {
                t0 = (T0[s0 >>> 24] ^ T1[(s1 >>> 16) & 0xFF] ^ T2[(s2 >>> 8) & 0xFF] ^ T3[s3 & 0xFF] ^ encKeys[k++]) >>> 0;
                t1 = (T0[s1 >>> 24] ^ T1[(s2 >>> 16) & 0xFF] ^ T2[(s3 >>> 8) & 0xFF] ^ T3[s0 & 0xFF] ^ encKeys[k++]) >>> 0;
                t2 = (T0[s2 >>> 24] ^ T1[(s3 >>> 16) & 0xFF] ^ T2[(s0 >>> 8) & 0xFF] ^ T3[s1 & 0xFF] ^ encKeys[k++]) >>> 0;
                t3 = (T0[s3 >>> 24] ^ T1[(s0 >>> 16) & 0xFF] ^ T2[(s1 >>> 8) & 0xFF] ^ T3[s2 & 0xFF] ^ encKeys[k++]) >>> 0;
                s0 = t0;
                s1 = t1;
                s2 = t2;
                s3 = t3;
            }

            // Final round (SubBytes + ShiftRows + AddRoundKey)
            t0 = (
                ((SBOX[s0 >>> 24] << 24) |
                 (SBOX[(s1 >>> 16) & 0xFF] << 16) |
                 (SBOX[(s2 >>> 8) & 0xFF] << 8) |
                 SBOX[s3 & 0xFF]) ^ encKeys[k++]
            ) >>> 0;
            t1 = (
                ((SBOX[s1 >>> 24] << 24) |
                 (SBOX[(s2 >>> 16) & 0xFF] << 16) |
                 (SBOX[(s3 >>> 8) & 0xFF] << 8) |
                 SBOX[s0 & 0xFF]) ^ encKeys[k++]
            ) >>> 0;
            t2 = (
                ((SBOX[s2 >>> 24] << 24) |
                 (SBOX[(s3 >>> 16) & 0xFF] << 16) |
                 (SBOX[(s0 >>> 8) & 0xFF] << 8) |
                 SBOX[s1 & 0xFF]) ^ encKeys[k++]
            ) >>> 0;
            t3 = (
                ((SBOX[s3 >>> 24] << 24) |
                 (SBOX[(s0 >>> 16) & 0xFF] << 16) |
                 (SBOX[(s1 >>> 8) & 0xFF] << 8) |
                 SBOX[s2 & 0xFF]) ^ encKeys[k++]
            ) >>> 0;

            writeU32BE(dst, 0, t0);
            writeU32BE(dst, 4, t1);
            writeU32BE(dst, 8, t2);
            writeU32BE(dst, 12, t3);
            return dst;
        }

        function decryptBlock(in16, out16) {
            if (wiped) {
                throw new Error('AES-256 cipher instance has been wiped.');
            }
            assertBytes(in16, null, 16, 'AES-256 input block');
            const dst = out16 === undefined ? new Uint8Array(16) : out16;
            assertBytes(dst, null, 16, 'AES-256 output block');

            let s0 = (readU32BE(in16, 0) ^ decKeys[0]) >>> 0;
            let s1 = (readU32BE(in16, 4) ^ decKeys[1]) >>> 0;
            let s2 = (readU32BE(in16, 8) ^ decKeys[2]) >>> 0;
            let s3 = (readU32BE(in16, 12) ^ decKeys[3]) >>> 0;

            let t0, t1, t2, t3;
            let k = 4;
            for (let r = 1; r < 14; r++) {
                t0 = (TD0[s0 >>> 24] ^ TD1[(s3 >>> 16) & 0xFF] ^ TD2[(s2 >>> 8) & 0xFF] ^ TD3[s1 & 0xFF] ^ decKeys[k++]) >>> 0;
                t1 = (TD0[s1 >>> 24] ^ TD1[(s0 >>> 16) & 0xFF] ^ TD2[(s3 >>> 8) & 0xFF] ^ TD3[s2 & 0xFF] ^ decKeys[k++]) >>> 0;
                t2 = (TD0[s2 >>> 24] ^ TD1[(s1 >>> 16) & 0xFF] ^ TD2[(s0 >>> 8) & 0xFF] ^ TD3[s3 & 0xFF] ^ decKeys[k++]) >>> 0;
                t3 = (TD0[s3 >>> 24] ^ TD1[(s2 >>> 16) & 0xFF] ^ TD2[(s1 >>> 8) & 0xFF] ^ TD3[s0 & 0xFF] ^ decKeys[k++]) >>> 0;
                s0 = t0;
                s1 = t1;
                s2 = t2;
                s3 = t3;
            }

            // Final round (InvSubBytes + InvShiftRows + AddRoundKey)
            t0 = (
                ((INV_SBOX[s0 >>> 24] << 24) |
                 (INV_SBOX[(s3 >>> 16) & 0xFF] << 16) |
                 (INV_SBOX[(s2 >>> 8) & 0xFF] << 8) |
                 INV_SBOX[s1 & 0xFF]) ^ decKeys[k++]
            ) >>> 0;
            t1 = (
                ((INV_SBOX[s1 >>> 24] << 24) |
                 (INV_SBOX[(s0 >>> 16) & 0xFF] << 16) |
                 (INV_SBOX[(s3 >>> 8) & 0xFF] << 8) |
                 INV_SBOX[s2 & 0xFF]) ^ decKeys[k++]
            ) >>> 0;
            t2 = (
                ((INV_SBOX[s2 >>> 24] << 24) |
                 (INV_SBOX[(s1 >>> 16) & 0xFF] << 16) |
                 (INV_SBOX[(s0 >>> 8) & 0xFF] << 8) |
                 INV_SBOX[s3 & 0xFF]) ^ decKeys[k++]
            ) >>> 0;
            t3 = (
                ((INV_SBOX[s3 >>> 24] << 24) |
                 (INV_SBOX[(s2 >>> 16) & 0xFF] << 16) |
                 (INV_SBOX[(s1 >>> 8) & 0xFF] << 8) |
                 INV_SBOX[s0 & 0xFF]) ^ decKeys[k++]
            ) >>> 0;

            writeU32BE(dst, 0, t0);
            writeU32BE(dst, 4, t1);
            writeU32BE(dst, 8, t2);
            writeU32BE(dst, 12, t3);
            return dst;
        }

        function wipe() {
            encKeys.fill(0);
            decKeys.fill(0);
            wiped = true;
        }

        return {
            encryptBlock: encryptBlock,
            decryptBlock: decryptBlock,
            wipe: wipe
        };
    }

    return {
        createCipher: createCipher
    };
}));
