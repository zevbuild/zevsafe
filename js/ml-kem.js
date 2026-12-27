/**
 * ZevSafe — Pure JavaScript FIPS 203 ML-KEM (Module-Lattice-Based Key-Encapsulation Mechanism)
 * js/ml-kem.js
 *
 * Implements:
 * - FIPS 202 Keccak-f[1600], SHA3-256, SHA3-512, SHAKE128 (streaming XOF), SHAKE256
 * - FIPS 203 ML-KEM-1024 (default, NIST Security Category 5 / CNSA 2.0) and ML-KEM-768
 * - Modulus check on encapsulation keys (FIPS 203 §7.2)
 * - Decapsulation key hash check & branchless implicit rejection (FIPS 203 §7.3)
 * - Deterministic internal APIs for official FIPS 203 Known-Answer Test (KAT) verification
 *
 * Zero dependencies, zero WASM, zero eval — preserves strict CSP `script-src 'self'`.
 * Note: JavaScript engines do not provide hardware constant-time guarantees, so this module
 * uses branchless masking for implicit rejection and modular reduction while immediately
 * zeroizing ephemeral secret buffers.
 */

(function (root, factory) {
    if (typeof module === 'object' && typeof module.exports === 'object') {
        module.exports = factory();
    } else {
        const exports = factory();
        root.MLKEM = exports;
        if (typeof globalThis !== 'undefined') {
            globalThis.MLKEM = exports;
        }
    }
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    // =========================================================================
    // FIPS 202 KECCAK-f[1600], SHA3 & SHAKE (32-bit lane pair arithmetic)
    // =========================================================================

    const KECCAK_ROUNDS = 24;

    // Rotation offsets rho[x + 5*y]
    const RHO_OFFSETS = [
         0,  1, 62, 28, 27,
        36, 44,  6, 55, 20,
         3, 10, 43, 25, 39,
        41, 45, 15, 21,  8,
        18,  2, 61, 56, 14
    ];

    // pi permutation destination indices
    const PI_INDEX = [
         0, 10, 20,  5, 15,
        16,  1, 11, 21,  6,
         7, 17,  2, 12, 22,
        23,  8, 18,  3, 13,
        14, 24,  9, 19,  4
    ];

    // Round constants RC[r] as [lo, hi] uint32 pairs
    const RC_LO = new Uint32Array([
        0x00000001, 0x00008082, 0x0000808a, 0x80008000,
        0x0000808b, 0x80000001, 0x80008081, 0x00008009,
        0x0000008a, 0x00000088, 0x80008009, 0x8000000a,
        0x8000808b, 0x0000008b, 0x00008089, 0x00008003,
        0x00008002, 0x00000080, 0x0000800a, 0x8000000a,
        0x80008081, 0x00008080, 0x80000001, 0x80008008
    ]);
    const RC_HI = new Uint32Array([
        0x00000000, 0x00000000, 0x80000000, 0x80000000,
        0x00000000, 0x00000000, 0x80000000, 0x80000000,
        0x00000000, 0x00000000, 0x00000000, 0x00000000,
        0x00000000, 0x80000000, 0x80000000, 0x80000000,
        0x80000000, 0x80000000, 0x00000000, 0x80000000,
        0x80000000, 0x80000000, 0x00000000, 0x80000000
    ]);

    function keccakF1600(stateLo, stateHi) {
        const cLo = new Uint32Array(5);
        const cHi = new Uint32Array(5);
        const dLo = new Uint32Array(5);
        const dHi = new Uint32Array(5);
        const bLo = new Uint32Array(25);
        const bHi = new Uint32Array(25);

        for (let r = 0; r < KECCAK_ROUNDS; r++) {
            // Theta
            for (let x = 0; x < 5; x++) {
                cLo[x] = stateLo[x] ^ stateLo[x + 5] ^ stateLo[x + 10] ^ stateLo[x + 15] ^ stateLo[x + 20];
                cHi[x] = stateHi[x] ^ stateHi[x + 5] ^ stateHi[x + 10] ^ stateHi[x + 15] ^ stateHi[x + 20];
            }
            for (let x = 0; x < 5; x++) {
                const x1 = (x + 1) % 5;
                const x4 = (x + 4) % 5;
                const rLo = ((cLo[x1] << 1) | (cHi[x1] >>> 31)) >>> 0;
                const rHi = ((cHi[x1] << 1) | (cLo[x1] >>> 31)) >>> 0;
                dLo[x] = (cLo[x4] ^ rLo) >>> 0;
                dHi[x] = (cHi[x4] ^ rHi) >>> 0;
            }
            for (let i = 0; i < 25; i++) {
                const x = i % 5;
                stateLo[i] = (stateLo[i] ^ dLo[x]) >>> 0;
                stateHi[i] = (stateHi[i] ^ dHi[x]) >>> 0;
            }

            // Rho & Pi
            for (let i = 0; i < 25; i++) {
                const rot = RHO_OFFSETS[i];
                const lo = stateLo[i];
                const hi = stateHi[i];
                const dst = PI_INDEX[i];
                if (rot === 0) {
                    bLo[dst] = lo;
                    bHi[dst] = hi;
                } else if (rot < 32) {
                    bLo[dst] = ((lo << rot) | (hi >>> (32 - rot))) >>> 0;
                    bHi[dst] = ((hi << rot) | (lo >>> (32 - rot))) >>> 0;
                } else if (rot === 32) {
                    bLo[dst] = hi;
                    bHi[dst] = lo;
                } else {
                    const s = rot - 32;
                    bLo[dst] = ((hi << s) | (lo >>> (32 - s))) >>> 0;
                    bHi[dst] = ((lo << s) | (hi >>> (32 - s))) >>> 0;
                }
            }

            // Chi
            for (let y = 0; y < 25; y += 5) {
                for (let x = 0; x < 5; x++) {
                    const i0 = y + x;
                    const i1 = y + ((x + 1) % 5);
                    const i2 = y + ((x + 2) % 5);
                    stateLo[i0] = (bLo[i0] ^ ((~bLo[i1]) & bLo[i2])) >>> 0;
                    stateHi[i0] = (bHi[i0] ^ ((~bHi[i1]) & bHi[i2])) >>> 0;
                }
            }

            // Iota
            stateLo[0] = (stateLo[0] ^ RC_LO[r]) >>> 0;
            stateHi[0] = (stateHi[0] ^ RC_HI[r]) >>> 0;
        }
    }

    function KeccakSponge(rateBytes, domainSuffix) {
        this.rateBytes = rateBytes;
        this.domainSuffix = domainSuffix;
        this.stateLo = new Uint32Array(25);
        this.stateHi = new Uint32Array(25);
        this.block = new Uint8Array(rateBytes);
        this.blockPos = 0;
        this.squeezing = false;
    }

    KeccakSponge.prototype._xorBlock = function () {
        const lanes = this.rateBytes >>> 3;
        const b = this.block;
        for (let i = 0; i < lanes; i++) {
            const off = i << 3;
            const lo = (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
            const hi = (b[off + 4] | (b[off + 5] << 8) | (b[off + 6] << 16) | (b[off + 7] << 24)) >>> 0;
            this.stateLo[i] = (this.stateLo[i] ^ lo) >>> 0;
            this.stateHi[i] = (this.stateHi[i] ^ hi) >>> 0;
        }
        keccakF1600(this.stateLo, this.stateHi);
        this.block.fill(0);
    };

    KeccakSponge.prototype.absorb = function (data) {
        let offset = 0;
        const len = data.length;
        while (offset < len) {
            const take = Math.min(this.rateBytes - this.blockPos, len - offset);
            this.block.set(data.subarray(offset, offset + take), this.blockPos);
            this.blockPos += take;
            offset += take;
            if (this.blockPos === this.rateBytes) {
                this._xorBlock();
                this.blockPos = 0;
            }
        }
        return this;
    };

    KeccakSponge.prototype.finalize = function () {
        if (this.squeezing) return this;
        this.block[this.blockPos] ^= this.domainSuffix;
        this.block[this.rateBytes - 1] ^= 0x80;
        this._xorBlock();
        this.squeezing = true;
        this.blockPos = 0;
        return this;
    };

    KeccakSponge.prototype._dumpBlock = function () {
        const lanes = this.rateBytes >>> 3;
        const b = this.block;
        for (let i = 0; i < lanes; i++) {
            const off = i << 3;
            const lo = this.stateLo[i];
            const hi = this.stateHi[i];
            b[off]     = lo & 0xff;
            b[off + 1] = (lo >>> 8) & 0xff;
            b[off + 2] = (lo >>> 16) & 0xff;
            b[off + 3] = (lo >>> 24) & 0xff;
            b[off + 4] = hi & 0xff;
            b[off + 5] = (hi >>> 8) & 0xff;
            b[off + 6] = (hi >>> 16) & 0xff;
            b[off + 7] = (hi >>> 24) & 0xff;
        }
    };

    KeccakSponge.prototype.squeezeInto = function (out, outLen) {
        if (!this.squeezing) this.finalize();
        let written = 0;
        while (written < outLen) {
            if (this.blockPos === 0) {
                this._dumpBlock();
            }
            const avail = this.rateBytes - this.blockPos;
            const take = Math.min(avail, outLen - written);
            out.set(this.block.subarray(this.blockPos, this.blockPos + take), written);
            this.blockPos += take;
            written += take;
            if (this.blockPos === this.rateBytes) {
                keccakF1600(this.stateLo, this.stateHi);
                this.blockPos = 0;
            }
        }
        return out;
    };

    KeccakSponge.prototype.wipe = function () {
        this.stateLo.fill(0);
        this.stateHi.fill(0);
        this.block.fill(0);
        this.blockPos = 0;
    };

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

    function sha3_256(input) {
        const bytes = toUint8Array(input, 'input');
        const s = new KeccakSponge(136, 0x06);
        try {
            s.absorb(bytes);
            return s.squeezeInto(new Uint8Array(32), 32);
        } finally {
            s.wipe();
        }
    }

    function sha3_512(input) {
        const bytes = toUint8Array(input, 'input');
        const s = new KeccakSponge(72, 0x06);
        try {
            s.absorb(bytes);
            return s.squeezeInto(new Uint8Array(64), 64);
        } finally {
            s.wipe();
        }
    }

    function shake256(input, outLen) {
        const bytes = toUint8Array(input, 'input');
        const s = new KeccakSponge(136, 0x1f);
        try {
            s.absorb(bytes);
            return s.squeezeInto(new Uint8Array(outLen), outLen);
        } finally {
            s.wipe();
        }
    }

    // =========================================================================
    // FIPS 203 ML-KEM CONSTANTS & PRECOMPUTED NTT TABLES
    // =========================================================================

    const N = 256;
    const Q = 3329;
    const Q_INV_128 = 3303; // 128^(-1) mod 3329

    const PARAMS = Object.freeze({
        'ML-KEM-1024': Object.freeze({
            name: 'ML-KEM-1024',
            k: 4,
            eta1: 2,
            eta2: 2,
            du: 11,
            dv: 5,
            ekSize: 1568,
            dkSize: 3168,
            ctSize: 1568,
            ssSize: 32
        }),
        'ML-KEM-768': Object.freeze({
            name: 'ML-KEM-768',
            k: 3,
            eta1: 2,
            eta2: 2,
            du: 10,
            dv: 4,
            ekSize: 1184,
            dkSize: 2400,
            ctSize: 1088,
            ssSize: 32
        })
    });

    const DEFAULT_PARAM = PARAMS['ML-KEM-1024'];

    function modQ(x) {
        let r = x % Q;
        return r < 0 ? r + Q : r;
    }

    function powModQ(base, exp) {
        let result = 1;
        let b = modQ(base);
        let e = exp;
        while (e > 0) {
            if (e & 1) result = (result * b) % Q;
            b = (b * b) % Q;
            e >>>= 1;
        }
        return result;
    }

    function bitRev7(x) {
        let r = 0;
        for (let i = 0; i < 7; i++) {
            r = (r << 1) | ((x >>> i) & 1);
        }
        return r;
    }

    // ZETAS[i] = 17^BitRev7(i) mod 3329 (i = 0..127)
    const ZETAS = new Int32Array(128);
    // GAMMAS[i] = 17^(2*BitRev7(i) + 1) mod 3329 (i = 0..127)
    const GAMMAS = new Int32Array(128);
    for (let i = 0; i < 128; i++) {
        const br = bitRev7(i);
        ZETAS[i] = powModQ(17, br);
        GAMMAS[i] = powModQ(17, 2 * br + 1);
    }

    // Branchless conditional subtraction of Q: assumes 0 <= a < 2*Q
    function condSubQ(a) {
        const d = a - Q;
        return d + ((d >> 31) & Q);
    }

    // Branchless add mod Q: assumes 0 <= a, b < Q
    function addModQ(a, b) {
        return condSubQ(a + b);
    }

    // Branchless sub mod Q: assumes 0 <= a, b < Q
    function subModQ(a, b) {
        const d = a - b;
        return d + ((d >> 31) & Q);
    }

    function resolveParams(params) {
        if (!params) return DEFAULT_PARAM;
        if (typeof params === 'string') {
            const p = PARAMS[params];
            if (!p) throw new RangeError(`Unsupported ML-KEM parameter set: ${params}`);
            return p;
        }
        if (params.k === 4) return PARAMS['ML-KEM-1024'];
        if (params.k === 3) return PARAMS['ML-KEM-768'];
        throw new RangeError(`Unsupported ML-KEM parameter k: ${params.k}`);
    }

    function inferParamsFromPublicKey(ek) {
        if (!ek) throw new TypeError('publicKey is required');
        const len = ek.byteLength;
        if (len === 1568) return PARAMS['ML-KEM-1024'];
        if (len === 1184) return PARAMS['ML-KEM-768'];
        throw new RangeError(`Invalid ML-KEM public key length: ${len} (expected 1568 for ML-KEM-1024 or 1184 for ML-KEM-768)`);
    }

    function inferParamsFromSecretKey(dk) {
        if (!dk) throw new TypeError('secretKey is required');
        const len = dk.byteLength;
        if (len === 3168) return PARAMS['ML-KEM-1024'];
        if (len === 2400) return PARAMS['ML-KEM-768'];
        throw new RangeError(`Invalid ML-KEM secret key length: ${len} (expected 3168 for ML-KEM-1024 or 2400 for ML-KEM-768)`);
    }

    function getRandomBytes(len) {
        const out = new Uint8Array(len);
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
            crypto.getRandomValues(out);
            return out;
        }
        if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
            globalThis.crypto.getRandomValues(out);
            return out;
        }
        throw new Error('Web Crypto getRandomValues is not available in this environment');
    }

    function concat2(a, b) {
        const out = new Uint8Array(a.length + b.length);
        out.set(a, 0);
        out.set(b, a.length);
        return out;
    }

    function concatBytes(parts) {
        let total = 0;
        for (let i = 0; i < parts.length; i++) total += parts[i].length;
        const out = new Uint8Array(total);
        let pos = 0;
        for (let i = 0; i < parts.length; i++) {
            out.set(parts[i], pos);
            pos += parts[i].length;
        }
        return out;
    }

    // =========================================================================
    // FIPS 203 ALGORITHMS 4–12: ENCODING, COMPRESSION, SAMPLING, NTT
    // =========================================================================

    function compress(x, d) {
        // round(x * 2^d / q) mod 2^d; exact integer formula since q = 3329 is odd
        const mask = (1 << d) - 1;
        return Math.floor(((x << d) + 1664) / Q) & mask;
    }

    function decompress(y, d) {
        // round(y * q / 2^d)
        return (y * Q + (1 << (d - 1))) >>> d;
    }

    function byteEncode(f, d) {
        const out = new Uint8Array(32 * d);
        let bitPos = 0;
        const mask = (1 << d) - 1;
        for (let i = 0; i < N; i++) {
            let a = f[i] & mask;
            for (let j = 0; j < d; j++) {
                const byteIdx = bitPos >>> 3;
                const bitOff = bitPos & 7;
                out[byteIdx] |= ((a & 1) << bitOff);
                a >>>= 1;
                bitPos++;
            }
        }
        return out;
    }

    function byteDecode(bytes, d) {
        const f = new Int32Array(N);
        const mod = d === 12 ? Q : (1 << d);
        let bitPos = 0;
        for (let i = 0; i < N; i++) {
            let val = 0;
            for (let j = 0; j < d; j++) {
                const byteIdx = bitPos >>> 3;
                const bitOff = bitPos & 7;
                val |= (((bytes[byteIdx] >>> bitOff) & 1) << j);
                bitPos++;
            }
            f[i] = val % mod;
        }
        return f;
    }

    function byteDecodeStrict12(bytes) {
        // FIPS 203 §7.2 encapsulation key modulus check: every 12-bit coeff must be < Q
        const f = new Int32Array(N);
        for (let i = 0; i < N; i += 2) {
            const off = (i * 3) >>> 1;
            const b0 = bytes[off];
            const b1 = bytes[off + 1];
            const b2 = bytes[off + 2];
            const c0 = b0 | ((b1 & 0x0f) << 8);
            const c1 = (b1 >>> 4) | (b2 << 4);
            if (c0 >= Q || c1 >= Q) {
                return null;
            }
            f[i] = c0;
            f[i + 1] = c1;
        }
        return f;
    }

    // FIPS 203 Algorithm 7: SampleNTT (XOF SHAKE128 rejection sampling)
    function sampleNTT(rho, b0, b1) {
        const s = new KeccakSponge(168, 0x1f);
        const seed = new Uint8Array(34);
        seed.set(rho, 0);
        seed[32] = b0;
        seed[33] = b1;
        const a = new Int32Array(N);
        const buf = new Uint8Array(168);
        try {
            s.absorb(seed);
            s.finalize();
            let j = 0;
            while (j < N) {
                s.squeezeInto(buf, 168);
                for (let idx = 0; idx < 168 && j < N; idx += 3) {
                    const c0 = buf[idx];
                    const c1 = buf[idx + 1];
                    const c2 = buf[idx + 2];
                    const d1 = c0 | ((c1 & 0x0f) << 8);
                    const d2 = (c1 >>> 4) | (c2 << 4);
                    if (d1 < Q) a[j++] = d1;
                    if (d2 < Q && j < N) a[j++] = d2;
                }
            }
            return a;
        } finally {
            s.wipe();
            buf.fill(0);
            seed.fill(0);
        }
    }

    // FIPS 203 Algorithm 8: SamplePolyCBD_eta (eta = 2 or 3)
    function samplePolyCBD(bytes, eta) {
        const f = new Int32Array(N);
        let bitPos = 0;
        for (let i = 0; i < N; i++) {
            let x = 0;
            let y = 0;
            for (let j = 0; j < eta; j++) {
                x += (bytes[bitPos >>> 3] >>> (bitPos & 7)) & 1;
                bitPos++;
            }
            for (let j = 0; j < eta; j++) {
                y += (bytes[bitPos >>> 3] >>> (bitPos & 7)) & 1;
                bitPos++;
            }
            f[i] = subModQ(x, y);
        }
        return f;
    }

    function prfSampleCBD(sigma, nonce, eta) {
        const seed = new Uint8Array(33);
        seed.set(sigma, 0);
        seed[32] = nonce & 0xff;
        const b = shake256(seed, 64 * eta);
        try {
            return samplePolyCBD(b, eta);
        } finally {
            seed.fill(0);
            b.fill(0);
        }
    }

    // FIPS 203 Algorithm 9: NTT (in-place)
    function ntt(poly) {
        const f = new Int32Array(poly);
        let i = 1;
        for (let len = 128; len >= 2; len >>>= 1) {
            for (let start = 0; start < N; start += 2 * len) {
                const zeta = ZETAS[i++];
                for (let j = start; j < start + len; j++) {
                    const t = (zeta * f[j + len]) % Q;
                    f[j + len] = subModQ(f[j], t);
                    f[j] = addModQ(f[j], t);
                }
            }
        }
        return f;
    }

    // FIPS 203 Algorithm 10: Inverse NTT
    function nttInv(poly) {
        const f = new Int32Array(poly);
        let i = 127;
        for (let len = 2; len <= 128; len <<= 1) {
            for (let start = 0; start < N; start += 2 * len) {
                const zeta = ZETAS[i--];
                for (let j = start; j < start + len; j++) {
                    const t = f[j];
                    f[j] = addModQ(t, f[j + len]);
                    const diff = subModQ(f[j + len], t);
                    f[j + len] = (zeta * diff) % Q;
                }
            }
        }
        for (let j = 0; j < N; j++) {
            f[j] = (f[j] * Q_INV_128) % Q;
        }
        return f;
    }

    // FIPS 203 Algorithms 11 & 12: MultiplyNTTs + accumulate into acc
    function mulNTTAcc(acc, f, g) {
        for (let i = 0; i < 128; i++) {
            const idx = i << 1;
            const a0 = f[idx];
            const a1 = f[idx + 1];
            const b0 = g[idx];
            const b1 = g[idx + 1];
            const c0 = (a0 * b0 + ((a1 * b1) % Q) * GAMMAS[i]) % Q;
            const c1 = (a0 * b1 + a1 * b0) % Q;
            acc[idx] = addModQ(acc[idx], c0);
            acc[idx + 1] = addModQ(acc[idx + 1], c1);
        }
    }

    function addPoly(a, b) {
        const out = new Int32Array(N);
        for (let i = 0; i < N; i++) out[i] = addModQ(a[i], b[i]);
        return out;
    }

    function subPoly(a, b) {
        const out = new Int32Array(N);
        for (let i = 0; i < N; i++) out[i] = subModQ(a[i], b[i]);
        return out;
    }

    function wipePolys(arr) {
        if (!arr) return;
        for (let i = 0; i < arr.length; i++) {
            if (arr[i] && typeof arr[i].fill === 'function') arr[i].fill(0);
        }
    }

    // =========================================================================
    // FIPS 203 ALGORITHMS 13–15: K-PKE (KeyGen, Encrypt, Decrypt)
    // =========================================================================

    function kpkeKeyGen(d, p) {
        const k = p.k;
        const dkSeed = new Uint8Array(33);
        dkSeed.set(d, 0);
        dkSeed[32] = k;
        const gOut = sha3_512(dkSeed);
        const rho = gOut.slice(0, 32);
        const sigma = gOut.slice(32, 64);

        const sHat = new Array(k);
        const eHat = new Array(k);
        const tHat = new Array(k);
        const acc = new Int32Array(N);
        let nonce = 0;

        try {
            for (let i = 0; i < k; i++) {
                const s = prfSampleCBD(sigma, nonce++, p.eta1);
                sHat[i] = ntt(s);
                s.fill(0);
            }
            for (let i = 0; i < k; i++) {
                const e = prfSampleCBD(sigma, nonce++, p.eta1);
                eHat[i] = ntt(e);
                e.fill(0);
            }
            for (let i = 0; i < k; i++) {
                acc.fill(0);
                for (let j = 0; j < k; j++) {
                    const aij = sampleNTT(rho, j, i);
                    mulNTTAcc(acc, aij, sHat[j]);
                }
                tHat[i] = addPoly(acc, eHat[i]);
            }

            const ekParts = new Array(k + 1);
            const dkParts = new Array(k);
            for (let i = 0; i < k; i++) {
                ekParts[i] = byteEncode(tHat[i], 12);
                dkParts[i] = byteEncode(sHat[i], 12);
            }
            ekParts[k] = rho;

            return {
                ekPKE: concatBytes(ekParts),
                dkPKE: concatBytes(dkParts)
            };
        } finally {
            dkSeed.fill(0);
            gOut.fill(0);
            sigma.fill(0);
            acc.fill(0);
            wipePolys(sHat);
            wipePolys(eHat);
        }
    }

    function decodePublicKeyChecked(ekPKE, p) {
        const k = p.k;
        const tHat = new Array(k);
        for (let i = 0; i < k; i++) {
            const slice = ekPKE.subarray(i * 384, (i + 1) * 384);
            const poly = byteDecodeStrict12(slice);
            if (!poly) return null;
            tHat[i] = poly;
        }
        return tHat;
    }

    function kpkeEncrypt(ekPKE, m, r, p, preDecodedTHat) {
        const k = p.k;
        const tHat = preDecodedTHat || decodePublicKeyChecked(ekPKE, p);
        if (!tHat) {
            throw new RangeError('Invalid ML-KEM encapsulation key: coefficient out of range [0, 3328]');
        }
        const rho = ekPKE.subarray(384 * k, 384 * k + 32);

        const yHat = new Array(k);
        const e1 = new Array(k);
        const acc = new Int32Array(N);
        const vAcc = new Int32Array(N);
        let e2 = null;
        let nonce = 0;

        try {
            for (let i = 0; i < k; i++) {
                const y = prfSampleCBD(r, nonce++, p.eta1);
                yHat[i] = ntt(y);
                y.fill(0);
            }
            for (let i = 0; i < k; i++) {
                e1[i] = prfSampleCBD(r, nonce++, p.eta2);
            }
            e2 = prfSampleCBD(r, nonce++, p.eta2);

            const c1Parts = new Array(k);
            for (let i = 0; i < k; i++) {
                acc.fill(0);
                for (let j = 0; j < k; j++) {
                    // Transpose of A: sampleNTT(rho, i, j)
                    const atij = sampleNTT(rho, i, j);
                    mulNTTAcc(acc, atij, yHat[j]);
                }
                const u = addPoly(nttInv(acc), e1[i]);
                const compU = new Int32Array(N);
                for (let c = 0; c < N; c++) compU[c] = compress(u[c], p.du);
                c1Parts[i] = byteEncode(compU, p.du);
                u.fill(0);
            }

            for (let j = 0; j < k; j++) {
                mulNTTAcc(vAcc, tHat[j], yHat[j]);
            }
            const muBits = byteDecode(m, 1);
            const vBase = addPoly(nttInv(vAcc), e2);
            const compV = new Int32Array(N);
            for (let c = 0; c < N; c++) {
                const mu = decompress(muBits[c], 1);
                compV[c] = compress(addModQ(vBase[c], mu), p.dv);
            }
            const c2 = byteEncode(compV, p.dv);
            muBits.fill(0);
            vBase.fill(0);
            compV.fill(0);

            c1Parts.push(c2);
            return concatBytes(c1Parts);
        } finally {
            wipePolys(yHat);
            wipePolys(e1);
            if (e2) e2.fill(0);
            acc.fill(0);
            vAcc.fill(0);
        }
    }

    function kpkeDecrypt(dkPKE, c, p) {
        const k = p.k;
        const uBlockLen = 32 * p.du;
        const uHat = new Array(k);
        const sHat = new Array(k);
        const wAcc = new Int32Array(N);
        const vPoly = new Int32Array(N);
        let msgBits = null;

        try {
            for (let i = 0; i < k; i++) {
                const cSlice = c.subarray(i * uBlockLen, (i + 1) * uBlockLen);
                const compU = byteDecode(cSlice, p.du);
                const u = new Int32Array(N);
                for (let idx = 0; idx < N; idx++) u[idx] = decompress(compU[idx], p.du);
                uHat[i] = ntt(u);
                u.fill(0);
                compU.fill(0);

                const sSlice = dkPKE.subarray(i * 384, (i + 1) * 384);
                sHat[i] = byteDecode(sSlice, 12);
                mulNTTAcc(wAcc, sHat[i], uHat[i]);
            }

            const c2 = c.subarray(k * uBlockLen, k * uBlockLen + 32 * p.dv);
            const compV = byteDecode(c2, p.dv);
            for (let idx = 0; idx < N; idx++) vPoly[idx] = decompress(compV[idx], p.dv);
            compV.fill(0);

            const stU = nttInv(wAcc);
            const w = subPoly(vPoly, stU);
            stU.fill(0);

            msgBits = new Int32Array(N);
            for (let idx = 0; idx < N; idx++) msgBits[idx] = compress(w[idx], 1);
            w.fill(0);

            return byteEncode(msgBits, 1);
        } finally {
            wipePolys(uHat);
            wipePolys(sHat);
            wAcc.fill(0);
            vPoly.fill(0);
            if (msgBits) msgBits.fill(0);
        }
    }

    // =========================================================================
    // FIPS 203 ALGORITHMS 16–21: ML-KEM PUBLIC & INTERNAL APIs
    // =========================================================================

    function generateKeyPairInternal(d, z, params) {
        const p = resolveParams(params);
        const dBytes = toUint8Array(d, 'Seed d');
        const zBytes = toUint8Array(z, 'Seed z');
        if (dBytes.byteLength !== 32) throw new RangeError('Seed d must be 32 bytes');
        if (zBytes.byteLength !== 32) throw new RangeError('Seed z must be 32 bytes');

        const { ekPKE, dkPKE } = kpkeKeyGen(dBytes, p);
        const hEk = sha3_256(ekPKE);
        const dk = concatBytes([dkPKE, ekPKE, hEk, zBytes]);
        dkPKE.fill(0);

        return {
            publicKey: ekPKE,
            secretKey: dk,
            params: p.name
        };
    }

    function generateKeyPair(params) {
        const d = getRandomBytes(32);
        const z = getRandomBytes(32);
        try {
            return generateKeyPairInternal(d, z, params);
        } finally {
            d.fill(0);
            z.fill(0);
        }
    }

    function encapsulateInternal(publicKey, m, params) {
        const ek = toUint8Array(publicKey, 'publicKey');
        const mBytes = toUint8Array(m, 'Randomness m');
        const p = params ? resolveParams(params) : inferParamsFromPublicKey(ek);
        if (ek.byteLength !== p.ekSize) {
            throw new RangeError(`Invalid ${p.name} public key length: ${ek.byteLength} (expected ${p.ekSize})`);
        }
        if (mBytes.byteLength !== 32) throw new RangeError('Randomness m must be 32 bytes');

        // FIPS 203 §7.2 Encapsulation key modulus check
        const tHat = decodePublicKeyChecked(ek, p);
        if (!tHat) {
            throw new RangeError(`Invalid ${p.name} public key: modulus validation failed`);
        }

        const hEk = sha3_256(ek);
        const mh = concat2(mBytes, hEk);
        const kr = sha3_512(mh);
        const K = kr.slice(0, 32);
        const r = kr.slice(32, 64);

        try {
            const ciphertext = kpkeEncrypt(ek, mBytes, r, p, tHat);
            return { ciphertext, sharedSecret: K };
        } finally {
            mh.fill(0);
            kr.fill(0);
            r.fill(0);
        }
    }

    function encapsulate(publicKey, params) {
        const m = getRandomBytes(32);
        try {
            return encapsulateInternal(publicKey, m, params);
        } finally {
            m.fill(0);
        }
    }

    function decapsulate(secretKey, ciphertext, params) {
        const dk = toUint8Array(secretKey, 'secretKey');
        const c = toUint8Array(ciphertext, 'ciphertext');
        const p = params ? resolveParams(params) : inferParamsFromSecretKey(dk);

        if (dk.byteLength !== p.dkSize) {
            throw new RangeError(`Invalid ${p.name} secret key length: ${dk.byteLength} (expected ${p.dkSize})`);
        }
        if (c.byteLength !== p.ctSize) {
            throw new RangeError(`Invalid ${p.name} ciphertext length: ${c.byteLength} (expected ${p.ctSize})`);
        }

        const k = p.k;
        const dkPKE = dk.subarray(0, 384 * k);
        const ekPKE = dk.subarray(384 * k, 768 * k + 32);
        const h = dk.subarray(768 * k + 32, 768 * k + 64);
        const z = dk.subarray(768 * k + 64, 768 * k + 96);

        // FIPS 203 §7.3 hash check: verify SHA3-256(ekPKE) == h
        const hCheck = sha3_256(ekPKE);
        let hDiff = 0;
        for (let i = 0; i < 32; i++) hDiff |= hCheck[i] ^ h[i];
        if (hDiff !== 0) {
            throw new RangeError(`Invalid ${p.name} secret key: embedded public key hash check failed`);
        }

        const tHat = decodePublicKeyChecked(ekPKE, p);
        if (!tHat) {
            throw new RangeError(`Invalid ${p.name} secret key: embedded public key modulus check failed`);
        }

        const mPrime = kpkeDecrypt(dkPKE, c, p);
        const mh = concat2(mPrime, h);
        const krPrime = sha3_512(mh);
        const kPrime = krPrime.subarray(0, 32);
        const rPrime = krPrime.subarray(32, 64);

        const zc = concat2(z, c);
        const kBar = shake256(zc, 32);
        const cPrime = kpkeEncrypt(ekPKE, mPrime, rPrime, p, tHat);

        try {
            // Branchless constant-time implicit rejection selection
            let diff = 0;
            for (let i = 0; i < c.length; i++) {
                diff |= c[i] ^ cPrime[i];
            }
            // diff === 0 -> mask = 0xFF (return K'); diff !== 0 -> mask = 0x00 (return K_bar)
            const mask = (((diff | (-diff)) >>> 31) - 1) & 0xff;
            const invMask = (~mask) & 0xff;
            const out = new Uint8Array(32);
            for (let i = 0; i < 32; i++) {
                out[i] = (kPrime[i] & mask) | (kBar[i] & invMask);
            }
            return out;
        } finally {
            mPrime.fill(0);
            mh.fill(0);
            krPrime.fill(0);
            zc.fill(0);
            kBar.fill(0);
            cPrime.fill(0);
        }
    }

    /**
     * Computes an 8-byte recipient public key fingerprint (first 8 bytes of SHA3-256(pk))
     * and formatted uppercase hex string `XXXX-XXXX-XXXX-XXXX`.
     *
     * @param {Uint8Array} publicKey
     * @returns {{ bytes: Uint8Array, hex: string, formatted: string }}
     */
    function publicKeyFingerprint(publicKey) {
        const ek = toUint8Array(publicKey, 'publicKey');
        const digest = sha3_256(ek);
        const fp = digest.slice(0, 8);
        let hex = '';
        for (let i = 0; i < fp.length; i++) {
            hex += fp[i].toString(16).toUpperCase().padStart(2, '0');
        }
        const formatted = hex.match(/.{1,4}/g).join('-');
        return { bytes: fp, hex, formatted };
    }

    /**
     * Validates an ML-KEM public key length and coefficient modulus bounds.
     *
     * @param {Uint8Array} publicKey
     * @returns {boolean}
     */
    function validatePublicKey(publicKey) {
        try {
            const ek = toUint8Array(publicKey, 'publicKey');
            const p = inferParamsFromPublicKey(ek);
            return decodePublicKeyChecked(ek, p) !== null;
        } catch (_) {
            return false;
        }
    }

    return {
        PARAMS,
        DEFAULT_PARAM,

        // FIPS 202 helpers (exported for verification & reuse)
        sha3_256,
        sha3_512,
        shake256,

        // FIPS 203 ML-KEM Public API
        generateKeyPair,
        encapsulate,
        decapsulate,

        // Deterministic Internal APIs (for FIPS 203 KAT verification)
        generateKeyPairInternal,
        encapsulateInternal,

        // Utilities
        publicKeyFingerprint,
        validatePublicKey
    };
}));
