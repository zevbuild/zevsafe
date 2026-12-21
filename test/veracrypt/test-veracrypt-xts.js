/**
 * ZevSafe — VeraCrypt AES-256 & IEEE 1619 AES-256-XTS Test Suite
 * test/veracrypt/test-veracrypt-xts.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const path = require('path');

const AES256 = require(path.join(__dirname, '../../js/veracrypt/aes256.js'));
const XTS = require(path.join(__dirname, '../../js/veracrypt/xts.js'));

let passed = 0;
let total = 0;

function hexToBytes(hex) {
    const clean = hex.replace(/\s+/g, '');
    assert.strictEqual(clean.length % 2, 0, 'Hex length must be even');
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

function bytesToHex(bytes) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

function makeUnitIndexBuffer(idx) {
    const buf = Buffer.alloc(16, 0);
    buf.writeBigUInt64LE(BigInt(idx), 0);
    return buf;
}

function test(name, fn) {
    total++;
    try {
        fn();
        console.log('  PASS: ' + name);
        passed++;
    } catch (err) {
        console.error('  FAIL: ' + name);
        console.error('    ' + (err && err.stack ? err.stack : err));
        process.exitCode = 1;
    }
}

console.log('===============================================================');
console.log('  ZevSafe VeraCrypt AES-256 & IEEE 1619 XTS Test Suite         ');
console.log('===============================================================\n');

// ── 1. NIST FIPS-197 AES-256 Vector ─────────────────────────────────────────
console.log('--- 1. FIPS-197 AES-256 Block Cipher ---');

test('1.1: NIST FIPS-197 Appendix C.3 AES-256 encrypt & decrypt', () => {
    const key = hexToBytes('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    const pt = hexToBytes('00112233445566778899aabbccddeeff');
    const expectedCt = '8ea2b7ca516745bfeafc49904b496089';

    const cipher = AES256.createCipher(key);
    try {
        const ct = new Uint8Array(16);
        cipher.encryptBlock(pt, ct);
        assert.strictEqual(bytesToHex(ct), expectedCt);

        const dec = new Uint8Array(16);
        cipher.decryptBlock(ct, dec);
        assert.strictEqual(bytesToHex(dec), bytesToHex(pt));

        // In-place encrypt & decrypt
        const inplace = new Uint8Array(pt);
        cipher.encryptBlock(inplace, inplace);
        assert.strictEqual(bytesToHex(inplace), expectedCt);
        cipher.decryptBlock(inplace, inplace);
        assert.strictEqual(bytesToHex(inplace), bytesToHex(pt));
    } finally {
        cipher.wipe();
    }

    assert.throws(() => cipher.encryptBlock(pt, new Uint8Array(16)), /wiped/i);
    assert.throws(() => cipher.decryptBlock(pt, new Uint8Array(16)), /wiped/i);
});

test('1.2: AES-256 cross-check vs OpenSSL aes-256-ecb across 50 random vectors', () => {
    for (let i = 0; i < 50; i++) {
        const key = new Uint8Array(crypto.randomBytes(32));
        const pt = new Uint8Array(crypto.randomBytes(16));

        const nodeEnc = crypto.createCipheriv('aes-256-ecb', key, null);
        nodeEnc.setAutoPadding(false);
        const expected = Buffer.concat([nodeEnc.update(pt), nodeEnc.final()]);

        const cipher = AES256.createCipher(key);
        try {
            const ct = new Uint8Array(16);
            cipher.encryptBlock(pt, ct);
            assert.strictEqual(bytesToHex(ct), expected.toString('hex'));

            const rt = new Uint8Array(16);
            cipher.decryptBlock(ct, rt);
            assert.strictEqual(bytesToHex(rt), bytesToHex(pt));
        } finally {
            cipher.wipe();
        }
    }
});

test('1.3: AES-256 handles Uint8Array views with non-zero byteOffset', () => {
    const rawKey = new Uint8Array(crypto.randomBytes(64));
    const keyView = rawKey.subarray(13, 45);
    const rawPt = new Uint8Array(crypto.randomBytes(40));
    const ptView = rawPt.subarray(7, 23);
    const rawOut = new Uint8Array(40);
    const outView = rawOut.subarray(11, 27);

    const nodeEnc = crypto.createCipheriv('aes-256-ecb', keyView, null);
    nodeEnc.setAutoPadding(false);
    const expected = Buffer.concat([nodeEnc.update(ptView), nodeEnc.final()]);

    const cipher = AES256.createCipher(keyView);
    try {
        cipher.encryptBlock(ptView, outView);
        assert.strictEqual(bytesToHex(outView), expected.toString('hex'));
    } finally {
        cipher.wipe();
    }
});

// ── 2. Official IEEE 1619 / NIST XTS-AES-256 Vectors ────────────────────────
console.log('\n--- 2. IEEE 1619 / NIST XTS-AES-256 Vectors ---');

test('2.1: IEEE P1619/D16 Vector 10 (512B sequential 00..ff x2, i=0xff) vs IEEE 1619 expected & OpenSSL', () => {
    const key = hexToBytes(
        '2718281828459045235360287471352662497757247093699959574966967627' +
        '3141592653589793238462643383279502884197169399375105820974944592'
    );
    const keySnapshot = new Uint8Array(key);
    const pt = new Uint8Array(512);
    for (let j = 0; j < 512; j++) pt[j] = j & 0xFF;
    const ptSnapshot = new Uint8Array(pt);
    const unitIndex = 0xff;

    // Official first 32 bytes & last 32 bytes from IEEE P1619/D16 Vector 10
    const expectedHead = '1c3b3a102f770386e4836c99e370cf9bea00803f5e482357a4ae12d414a3e63b';
    const expectedTail = '773dad38014bd2092fa755c824bb5e54c4f36ffda9fcea70b9c6e693e148c151';

    // Cross-check full 512B against OpenSSL aes-256-xts
    const nodeEnc = crypto.createCipheriv('aes-256-xts', key, makeUnitIndexBuffer(unitIndex));
    const expectedFull = Buffer.concat([nodeEnc.update(pt), nodeEnc.final()]);

    const ct = XTS.encryptSector(key, pt, unitIndex);
    assert.strictEqual(bytesToHex(ct), expectedFull.toString('hex'));
    assert.strictEqual(bytesToHex(ct.subarray(0, 32)), expectedHead);
    assert.strictEqual(bytesToHex(ct.subarray(480, 512)), expectedTail);

    const dec = XTS.decryptSector(key, ct, unitIndex);
    assert.strictEqual(bytesToHex(dec), bytesToHex(pt));

    // Caller key & plaintext must never be mutated
    assert.strictEqual(bytesToHex(key), bytesToHex(keySnapshot));
    assert.strictEqual(bytesToHex(pt), bytesToHex(ptSnapshot));
});

test('2.2: NIST XTS-AES-256 32-byte block vectors cross-checked against OpenSSL', () => {
    const key = hexToBytes(
        'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00' +
        '00112233445566778899aabbccddeefffe0f1e2d3c4b5a69788796a5b4c3d2e1'
    );
    const pt = hexToBytes('0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20');

    for (const unit of [0, 1, 255, 256, 0x12345678, 0x100000001]) {
        const nodeEnc = crypto.createCipheriv('aes-256-xts', key, makeUnitIndexBuffer(unit));
        const expected = Buffer.concat([nodeEnc.update(pt), nodeEnc.final()]);

        const ct = XTS.encryptSectors(key, pt, unit);
        assert.strictEqual(bytesToHex(ct), expected.toString('hex'), 'Mismatch at unit ' + unit);

        const rt = XTS.decryptSectors(key, ct, unit);
        assert.strictEqual(bytesToHex(rt), bytesToHex(pt), 'Round-trip mismatch at unit ' + unit);
    }
});

test('2.3: IEEE 1619 GF(2^128) 0x87 reduction & 448-byte VeraCrypt header payload', () => {
    // 448 bytes = 28 blocks (triggers repeated GF(2^128) carry reductions)
    const key = new Uint8Array(crypto.randomBytes(64));
    const pt448 = new Uint8Array(crypto.randomBytes(448));

    const nodeEnc = crypto.createCipheriv('aes-256-xts', key, makeUnitIndexBuffer(0));
    const expected = Buffer.concat([nodeEnc.update(pt448), nodeEnc.final()]);

    const ct = XTS.encryptSectors(key, pt448, 0);
    assert.strictEqual(ct.byteLength, 448);
    assert.strictEqual(bytesToHex(ct), expected.toString('hex'));

    const rt = XTS.decryptSectors(key, ct, 0);
    assert.strictEqual(bytesToHex(rt), bytesToHex(pt448));
});

test('2.4: Multi-sector encryption starting at VeraCrypt data unit 256 (128 KiB / 512)', () => {
    const key = new Uint8Array(crypto.randomBytes(64));
    const sectorCount = 8;
    const data = new Uint8Array(crypto.randomBytes(sectorCount * 512));
    const startUnit = 256;

    const ct = XTS.encryptSectors(key, data, startUnit);
    assert.strictEqual(ct.byteLength, data.byteLength);

    // Compare each individual 512B sector against OpenSSL
    for (let s = 0; s < sectorCount; s++) {
        const unit = startUnit + s;
        const slice = data.subarray(s * 512, (s + 1) * 512);
        const nodeEnc = crypto.createCipheriv('aes-256-xts', key, makeUnitIndexBuffer(unit));
        const expected = Buffer.concat([nodeEnc.update(slice), nodeEnc.final()]);
        assert.strictEqual(
            bytesToHex(ct.subarray(s * 512, (s + 1) * 512)),
            expected.toString('hex'),
            'Sector ' + s + ' (unit ' + unit + ') mismatch'
        );
    }

    const rt = XTS.decryptSectors(key, ct, startUnit);
    assert.strictEqual(bytesToHex(rt), bytesToHex(data));

    // Decrypting with wrong start unit must fail to recover plaintext
    const wrongUnit = XTS.decryptSectors(key, ct, startUnit + 1);
    assert.notStrictEqual(bytesToHex(wrongUnit), bytesToHex(data));
});

test('2.5: Ciphertext stealing (CTS) for non-multiple-of-16 lengths vs OpenSSL', () => {
    const key = new Uint8Array(crypto.randomBytes(64));
    for (const len of [17, 23, 31, 33, 47, 500]) {
        const pt = new Uint8Array(crypto.randomBytes(len));
        const unit = 7;

        const nodeEnc = crypto.createCipheriv('aes-256-xts', key, makeUnitIndexBuffer(unit));
        const expected = Buffer.concat([nodeEnc.update(pt), nodeEnc.final()]);

        const ct = XTS.encryptSectors(key, pt, unit);
        assert.strictEqual(bytesToHex(ct), expected.toString('hex'), 'CTS encrypt mismatch at len=' + len);

        const rt = XTS.decryptSectors(key, ct, unit);
        assert.strictEqual(bytesToHex(rt), bytesToHex(pt), 'CTS decrypt mismatch at len=' + len);
    }
});

test('2.6: XTS handles Uint8Array views with non-zero byteOffset and BigInt unit index', () => {
    const keyBacking = new Uint8Array(crypto.randomBytes(96));
    const keyView = keyBacking.subarray(17, 81);
    const dataBacking = new Uint8Array(crypto.randomBytes(1050));
    const dataView = dataBacking.subarray(19, 19 + 1024);
    const unitBig = 0x0000000200000100n;

    const ct = XTS.encryptSectors(keyView, dataView, unitBig);
    const nodeEnc0 = crypto.createCipheriv('aes-256-xts', keyView, makeUnitIndexBuffer(unitBig));
    const expected0 = Buffer.concat([nodeEnc0.update(dataView.subarray(0, 512)), nodeEnc0.final()]);
    const nodeEnc1 = crypto.createCipheriv('aes-256-xts', keyView, makeUnitIndexBuffer(unitBig + 1n));
    const expected1 = Buffer.concat([nodeEnc1.update(dataView.subarray(512, 1024)), nodeEnc1.final()]);

    assert.strictEqual(bytesToHex(ct.subarray(0, 512)), expected0.toString('hex'));
    assert.strictEqual(bytesToHex(ct.subarray(512, 1024)), expected1.toString('hex'));

    const rt = XTS.decryptSectors(keyView, ct, unitBig);
    assert.strictEqual(bytesToHex(rt), bytesToHex(dataView));
});

test('2.7: XTS input validation', () => {
    assert.strictEqual(XTS.SECTOR_SIZE, 512);
    assert.throws(() => XTS.encryptSectors(new Uint8Array(32), new Uint8Array(512), 0), RangeError);
    assert.throws(() => XTS.encryptSector(new Uint8Array(64), new Uint8Array(448), 0), RangeError);
    assert.throws(() => XTS.encryptSectors(new Uint8Array(64), new Uint8Array(15), 0), RangeError);
    assert.strictEqual(XTS.encryptSectors(new Uint8Array(64), new Uint8Array(0), 0).byteLength, 0);
});

console.log('\n---------------------------------------------------------------');
console.log('XTS Test Summary: ' + passed + '/' + total + ' passed');
if (passed !== total) {
    process.exit(1);
}
