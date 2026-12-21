/**
 * ZevSafe — IEEE 1619 AES-256-XTS Mode
 * js/veracrypt/xts.js
 *
 * Implements XTS-AES-256 (512-bit key = 32B data key || 32B tweak key) with
 * little-endian data-unit tweak encoding and GF(2^128) multiplication by x
 * modulo (x^128 + x^7 + x^2 + x + 1 -> 0x87 reduction).
 *
 * Supports:
 * - Standard 512-byte sectors (VeraCrypt data units)
 * - 448-byte header payloads (28 x 16-byte blocks at data unit 0)
 * - Ciphertext stealing (CTS) for trailing partial blocks on units > 16 bytes
 * - Uint8Array views with non-zero byteOffset without mutating caller inputs
 * - Complete key/state zeroization via .fill(0) in try...finally blocks
 *
 * UMD exports:
 *   Node CommonJS: require('./xts.js')
 *   Browser global: window.ZevVeraCryptXTS / globalThis.ZevVeraCryptXTS
 */

(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && typeof module.exports === 'object') {
        module.exports = factory(require('./aes256.js'));
    } else {
        const aes = root.ZevVeraCryptAES256 || (typeof globalThis !== 'undefined' ? globalThis.ZevVeraCryptAES256 : null);
        if (!aes) {
            throw new Error('ZevVeraCryptXTS requires ZevVeraCryptAES256 to be loaded first.');
        }
        const api = factory(aes);
        root.ZevVeraCryptXTS = api;
        if (typeof globalThis !== 'undefined') {
            globalThis.ZevVeraCryptXTS = api;
        }
    }
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function (AES256) {
    'use strict';

    const SECTOR_SIZE = 512;
    const BLOCK_SIZE = 16;
    const KEY_SIZE = 64;

    function validateKey64(key64) {
        if (!(key64 instanceof Uint8Array)) {
            throw new TypeError('XTS key must be a Uint8Array.');
        }
        if (key64.byteLength !== KEY_SIZE) {
            throw new RangeError('XTS AES-256 key must be exactly 64 bytes (got ' + key64.byteLength + ').');
        }
    }

    function validateData(data) {
        if (!(data instanceof Uint8Array)) {
            throw new TypeError('XTS data must be a Uint8Array.');
        }
    }

    function writeUnitIndexLE(out16, unitIndex) {
        out16.fill(0);
        if (typeof unitIndex === 'bigint') {
            if (unitIndex < 0n) {
                throw new RangeError('XTS data unit index must be non-negative.');
            }
            let v = unitIndex;
            for (let i = 0; i < 16 && v > 0n; i++) {
                out16[i] = Number(v & 0xFFn);
                v >>= 8n;
            }
            return;
        }
        const idx = unitIndex === undefined ? 0 : unitIndex;
        if (typeof idx !== 'number' || !Number.isFinite(idx) || !Number.isInteger(idx) || idx < 0) {
            throw new RangeError('XTS data unit index must be a non-negative integer or BigInt.');
        }
        if (!Number.isSafeInteger(idx)) {
            throw new RangeError('XTS numeric data unit index exceeds MAX_SAFE_INTEGER; pass a BigInt instead.');
        }
        let lo = idx >>> 0;
        let hi = Math.floor(idx / 0x100000000) >>> 0;
        out16[0] = lo & 0xFF;
        out16[1] = (lo >>> 8) & 0xFF;
        out16[2] = (lo >>> 16) & 0xFF;
        out16[3] = (lo >>> 24) & 0xFF;
        out16[4] = hi & 0xFF;
        out16[5] = (hi >>> 8) & 0xFF;
        out16[6] = (hi >>> 16) & 0xFF;
        out16[7] = (hi >>> 24) & 0xFF;
    }

    function nextUnitIndex(unitIndex) {
        if (typeof unitIndex === 'bigint') {
            return unitIndex + 1n;
        }
        return unitIndex + 1;
    }

    function gf128MulAlpha(tweak) {
        let carry = 0;
        for (let i = 0; i < 16; i++) {
            const nextCarry = (tweak[i] & 0x80) !== 0 ? 1 : 0;
            tweak[i] = ((tweak[i] << 1) | carry) & 0xFF;
            carry = nextCarry;
        }
        if (carry !== 0) {
            tweak[0] ^= 0x87;
        }
    }

    function processUnit(cipher1, cipher2, src, srcOffset, dst, dstOffset, unitLen, unitIndex, isEncrypt, tweak, tmp, tweak2) {
        if (unitLen < BLOCK_SIZE) {
            throw new RangeError('XTS data unit length must be at least 16 bytes (got ' + unitLen + ').');
        }

        writeUnitIndexLE(tweak, unitIndex);
        cipher2.encryptBlock(tweak, tweak);

        const fullBlocks = Math.floor(unitLen / BLOCK_SIZE);
        const tailLen = unitLen % BLOCK_SIZE;
        const limit = tailLen === 0 ? fullBlocks : fullBlocks - 1;

        for (let b = 0; b < limit; b++) {
            const sOff = srcOffset + b * BLOCK_SIZE;
            const dOff = dstOffset + b * BLOCK_SIZE;

            for (let k = 0; k < BLOCK_SIZE; k++) {
                tmp[k] = src[sOff + k] ^ tweak[k];
            }
            if (isEncrypt) {
                cipher1.encryptBlock(tmp, tmp);
            } else {
                cipher1.decryptBlock(tmp, tmp);
            }
            for (let k = 0; k < BLOCK_SIZE; k++) {
                dst[dOff + k] = tmp[k] ^ tweak[k];
            }
            gf128MulAlpha(tweak);
        }

        // IEEE 1619 Ciphertext Stealing (CTS) for non-multiple-of-16 trailing bytes
        if (tailLen > 0) {
            const mOff = srcOffset + limit * BLOCK_SIZE;
            const lastOff = mOff + BLOCK_SIZE;
            const dmOff = dstOffset + limit * BLOCK_SIZE;
            const dLastOff = dmOff + BLOCK_SIZE;

            if (isEncrypt) {
                // Step 1: PP = E(K1, P[m-1] ^ T) ^ T
                for (let k = 0; k < BLOCK_SIZE; k++) {
                    tmp[k] = src[mOff + k] ^ tweak[k];
                }
                cipher1.encryptBlock(tmp, tmp);
                for (let k = 0; k < BLOCK_SIZE; k++) {
                    tmp[k] ^= tweak[k];
                }
                // C[m] = first tailLen bytes of PP
                for (let k = 0; k < tailLen; k++) {
                    dst[dLastOff + k] = tmp[k];
                }
                // Build stolen block: P[m] (tailLen bytes) || PP[tailLen..15]
                for (let k = 0; k < tailLen; k++) {
                    tmp[k] = src[lastOff + k];
                }
                // Advance tweak for final block
                gf128MulAlpha(tweak);
                for (let k = 0; k < BLOCK_SIZE; k++) {
                    tmp[k] ^= tweak[k];
                }
                cipher1.encryptBlock(tmp, tmp);
                for (let k = 0; k < BLOCK_SIZE; k++) {
                    dst[dmOff + k] = tmp[k] ^ tweak[k];
                }
            } else {
                // For decryption, tweak currently holds T[m-1]; compute T[m]
                tweak2.set(tweak);
                gf128MulAlpha(tweak2);

                // Step 1: PP = D(K1, C[m-1] ^ T[m]) ^ T[m]
                for (let k = 0; k < BLOCK_SIZE; k++) {
                    tmp[k] = src[mOff + k] ^ tweak2[k];
                }
                cipher1.decryptBlock(tmp, tmp);
                for (let k = 0; k < BLOCK_SIZE; k++) {
                    tmp[k] ^= tweak2[k];
                }
                // P[m] = first tailLen bytes of PP
                for (let k = 0; k < tailLen; k++) {
                    dst[dLastOff + k] = tmp[k];
                }
                // Build block: C[m] (tailLen bytes) || PP[tailLen..15]
                for (let k = 0; k < tailLen; k++) {
                    tmp[k] = src[lastOff + k];
                }
                for (let k = 0; k < BLOCK_SIZE; k++) {
                    tmp[k] ^= tweak[k];
                }
                cipher1.decryptBlock(tmp, tmp);
                for (let k = 0; k < BLOCK_SIZE; k++) {
                    dst[dmOff + k] = tmp[k] ^ tweak[k];
                }
            }
        }
    }

    function transformSectors(key64, data, startUnitIndex, isEncrypt) {
        validateKey64(key64);
        validateData(data);

        const len = data.byteLength;
        if (len === 0) {
            return new Uint8Array(0);
        }
        if (len < BLOCK_SIZE) {
            throw new RangeError('XTS input must be at least 16 bytes (got ' + len + ').');
        }

        const out = new Uint8Array(len);
        const key1 = new Uint8Array(32);
        const key2 = new Uint8Array(32);
        const tweak = new Uint8Array(BLOCK_SIZE);
        const tweak2 = new Uint8Array(BLOCK_SIZE);
        const tmp = new Uint8Array(BLOCK_SIZE);
        let cipher1 = null;
        let cipher2 = null;

        try {
            key1.set(key64.subarray(0, 32));
            key2.set(key64.subarray(32, 64));
            cipher1 = AES256.createCipher(key1);
            cipher2 = AES256.createCipher(key2);

            let unitIndex = startUnitIndex === undefined ? 0 : startUnitIndex;
            let offset = 0;
            while (offset < len) {
                const remaining = len - offset;
                const chunkLen = remaining >= SECTOR_SIZE ? SECTOR_SIZE : remaining;
                processUnit(cipher1, cipher2, data, offset, out, offset, chunkLen, unitIndex, isEncrypt, tweak, tmp, tweak2);
                offset += chunkLen;
                unitIndex = nextUnitIndex(unitIndex);
            }
            return out;
        } catch (err) {
            out.fill(0);
            throw err;
        } finally {
            key1.fill(0);
            key2.fill(0);
            tweak.fill(0);
            tweak2.fill(0);
            tmp.fill(0);
            if (cipher1) cipher1.wipe();
            if (cipher2) cipher2.wipe();
        }
    }

    function encryptSectors(key64, data, startUnitIndex) {
        return transformSectors(key64, data, startUnitIndex, true);
    }

    function decryptSectors(key64, data, startUnitIndex) {
        return transformSectors(key64, data, startUnitIndex, false);
    }

    function encryptSector(key64, block512, unitIndex) {
        validateData(block512);
        if (block512.byteLength !== SECTOR_SIZE) {
            throw new RangeError('encryptSector requires exactly 512 bytes (got ' + block512.byteLength + ').');
        }
        return transformSectors(key64, block512, unitIndex, true);
    }

    function decryptSector(key64, block512, unitIndex) {
        validateData(block512);
        if (block512.byteLength !== SECTOR_SIZE) {
            throw new RangeError('decryptSector requires exactly 512 bytes (got ' + block512.byteLength + ').');
        }
        return transformSectors(key64, block512, unitIndex, false);
    }

    return {
        SECTOR_SIZE: SECTOR_SIZE,
        encryptSectors: encryptSectors,
        decryptSectors: decryptSectors,
        encryptSector: encryptSector,
        decryptSector: decryptSector
    };
}));
