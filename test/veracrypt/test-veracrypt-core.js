/**
 * ZevSafe — VeraCrypt Keyfiles, PBKDF2 & Header Core Test Suite
 * test/veracrypt/test-veracrypt-core.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const path = require('path');

const Keyfiles = require(path.join(__dirname, '../../js/veracrypt/keyfiles.js'));
const PBKDF2 = require(path.join(__dirname, '../../js/veracrypt/pbkdf2.js'));
const Header = require(path.join(__dirname, '../../js/veracrypt/header.js'));

const encoder = new TextEncoder();
let passed = 0;
let total = 0;

function bytesToHex(bytes) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

function ieeeCrc32(bytes) {
    return (Keyfiles.crc32Running(0xFFFFFFFF, bytes) ^ 0xFFFFFFFF) >>> 0;
}

function writeU32BE(buf, off, val) {
    buf[off] = (val >>> 24) & 0xFF;
    buf[off + 1] = (val >>> 16) & 0xFF;
    buf[off + 2] = (val >>> 8) & 0xFF;
    buf[off + 3] = val & 0xFF;
}

function writeU16BE(buf, off, val) {
    buf[off] = (val >>> 8) & 0xFF;
    buf[off + 1] = val & 0xFF;
}

function writeU64BE(buf, off, val) {
    const big = BigInt(val);
    writeU32BE(buf, off, Number((big >> 32n) & 0xFFFFFFFFn));
    writeU32BE(buf, off + 4, Number(big & 0xFFFFFFFFn));
}

function resignHeaderCrc(plain512) {
    const keyCrc = ieeeCrc32(plain512.subarray(256, 512));
    writeU32BE(plain512, 72, keyCrc);
    const hdrCrc = ieeeCrc32(plain512.subarray(64, 252));
    writeU32BE(plain512, 252, hdrCrc);
}

async function test(name, fn) {
    total++;
    try {
        await fn();
        console.log('  PASS: ' + name);
        passed++;
    } catch (err) {
        console.error('  FAIL: ' + name);
        console.error('    ' + (err && err.stack ? err.stack : err));
        process.exitCode = 1;
    }
}

async function main() {
    console.log('===============================================================');
    console.log('  ZevSafe VeraCrypt Keyfiles, PBKDF2 & Header Test Suite       ');
    console.log('===============================================================\n');

    // ── 1. Keyfile Pool Mixer ───────────────────────────────────────────────
    console.log('--- 1. VeraCrypt Keyfile Pool Mixer ---');

    await test('1.1: crc32Running matches IEEE 802.3 CRC-32 ("123456789" -> 0xCBF43926 after final XOR)', () => {
        const msg = encoder.encode('123456789');
        const running = Keyfiles.crc32Running(0xFFFFFFFF, msg);
        assert.strictEqual(running, (~0xCBF43926) >>> 0);
        assert.strictEqual(((running ^ 0xFFFFFFFF) >>> 0), 0xCBF43926);

        // Split streaming update must match single-shot update
        const part1 = Keyfiles.crc32Running(0xFFFFFFFF, msg.subarray(0, 4));
        const part2 = Keyfiles.crc32Running(part1, msg.subarray(4));
        assert.strictEqual(part2, running);
    });

    await test('1.2: Empty keyfile list does NOT pad password', () => {
        const emptyPw = new Uint8Array(0);
        assert.strictEqual(Keyfiles.applyKeyfiles(emptyPw, []).byteLength, 0);

        const shortPw = encoder.encode('secret');
        const res = Keyfiles.applyKeyfiles(shortPw, []);
        assert.strictEqual(res.byteLength, 6);
        assert.strictEqual(bytesToHex(res), bytesToHex(shortPw));
        assert.notStrictEqual(res.buffer, shortPw.buffer);
    });

    await test('1.3: Single keyfile pads password < 64B to 64B and XORs pool', () => {
        const pw = encoder.encode('abc');
        const kf = new Uint8Array([0x41]); // 'A'

        // Independently verify single-byte keyfile pool mixing
        const crc = Keyfiles.crc32Running(0xFFFFFFFF, kf);
        const expectedPool = new Uint8Array(64);
        expectedPool[0] = (crc >>> 24) & 0xFF;
        expectedPool[1] = (crc >>> 16) & 0xFF;
        expectedPool[2] = (crc >>> 8) & 0xFF;
        expectedPool[3] = crc & 0xFF;

        const out = Keyfiles.applyKeyfiles(pw, [kf]);
        assert.strictEqual(out.byteLength, 64);
        for (let i = 0; i < 64; i++) {
            const pByte = i < pw.byteLength ? pw[i] : 0;
            assert.strictEqual(out[i], pByte ^ expectedPool[i], 'Mismatch at byte ' + i);
        }
    });

    await test('1.4: Password 65..128 bytes preserves length; bytes 64+ untouched', () => {
        const pw = new Uint8Array(90);
        for (let i = 0; i < 90; i++) pw[i] = i + 1;
        const kf = encoder.encode('veracrypt-keyfile-test');

        const out = Keyfiles.applyKeyfiles(pw, [kf]);
        assert.strictEqual(out.byteLength, 90);
        assert.notStrictEqual(bytesToHex(out.subarray(0, 64)), bytesToHex(pw.subarray(0, 64)));
        assert.strictEqual(bytesToHex(out.subarray(64)), bytesToHex(pw.subarray(64)));
    });

    await test('1.5: Multi-keyfile mixing is commutative (matches VeraCrypt Keyfile.cpp)', () => {
        const pw = encoder.encode('multi-kf-pass');
        const kf1 = encoder.encode('first-keyfile-bytes-alpha');
        const kf2 = encoder.encode('second-keyfile-bytes-omega-999');

        const out12 = Keyfiles.applyKeyfiles(pw, [kf1, kf2]);
        const out21 = Keyfiles.applyKeyfiles(pw, [kf2, kf1]);
        const out1 = Keyfiles.applyKeyfiles(pw, [kf1]);
        const out2 = Keyfiles.applyKeyfiles(pw, [kf2]);

        assert.strictEqual(bytesToHex(out12), bytesToHex(out21));
        assert.notStrictEqual(bytesToHex(out12), bytesToHex(out1));
        assert.notStrictEqual(bytesToHex(out12), bytesToHex(out2));
    });

    await test('1.6: Keyfile truncation at 1 MiB (1,048,576 bytes)', () => {
        const base = new Uint8Array(Keyfiles.KEYFILE_MAX_READ);
        base.fill(0x5A);
        base[0] = 0x11;
        base[Keyfiles.KEYFILE_MAX_READ - 1] = 0x22;

        const extended = new Uint8Array(Keyfiles.KEYFILE_MAX_READ + 512);
        extended.set(base, 0);
        extended.fill(0xEE, Keyfiles.KEYFILE_MAX_READ);

        const pw = encoder.encode('truncate-check');
        const outBase = Keyfiles.applyKeyfiles(pw, [base]);
        const outExt = Keyfiles.applyKeyfiles(pw, [extended]);
        assert.strictEqual(bytesToHex(outBase), bytesToHex(outExt));

        // Changing byte at index 1,048,575 MUST change output
        const lastDiff = new Uint8Array(base);
        lastDiff[Keyfiles.KEYFILE_MAX_READ - 1] ^= 0x01;
        const outLastDiff = Keyfiles.applyKeyfiles(pw, [lastDiff]);
        assert.notStrictEqual(bytesToHex(outBase), bytesToHex(outLastDiff));
    });

    await test('1.7: Password > 128 UTF-8 bytes rejected; Uint8Array view supported', () => {
        assert.throws(() => Keyfiles.applyKeyfiles(new Uint8Array(129), []), RangeError);
        const multibyte = encoder.encode('🔐'.repeat(33)); // 33 * 4 = 132 bytes
        assert.throws(() => Keyfiles.applyKeyfiles(multibyte, []), RangeError);

        const backing = new Uint8Array(crypto.randomBytes(40));
        const kfView = backing.subarray(10, 30);
        const outA = Keyfiles.applyKeyfiles(encoder.encode('pw'), [kfView]);
        const outB = Keyfiles.applyKeyfiles(encoder.encode('pw'), [kfView.slice().buffer]);
        assert.strictEqual(bytesToHex(outA), bytesToHex(outB));
    });

    // ── 2. PBKDF2-HMAC-SHA-512 & PIM ────────────────────────────────────────
    console.log('\n--- 2. VeraCrypt PBKDF2-HMAC-SHA-512 & PIM ---');

    await test('2.1: getIterations formula & validation', () => {
        assert.strictEqual(PBKDF2.DEFAULT_ITERATIONS, 500000);
        assert.strictEqual(PBKDF2.getIterations(undefined), 500000);
        assert.strictEqual(PBKDF2.getIterations(null), 500000);
        assert.strictEqual(PBKDF2.getIterations(''), 500000);
        assert.strictEqual(PBKDF2.getIterations('   '), 500000);
        assert.strictEqual(PBKDF2.getIterations(0), 500000);
        assert.strictEqual(PBKDF2.getIterations('0'), 500000);

        assert.strictEqual(PBKDF2.getIterations(1), 16000);
        assert.strictEqual(PBKDF2.getIterations(10), 25000);
        assert.strictEqual(PBKDF2.getIterations('485'), 500000);
        assert.strictEqual(PBKDF2.getIterations(1000), 1015000);
        assert.strictEqual(PBKDF2.MAX_PIM, 100000);
        assert.strictEqual(PBKDF2.getIterations(100000), 100015000);
        assert.ok(PBKDF2.getIterations(100000) <= 0xFFFFFFFF);

        for (const bad of [-1, '-5', 1.5, '1.5', NaN, Infinity, 'abc', {}]) {
            assert.throws(() => PBKDF2.getIterations(bad), RangeError, 'Should reject PIM=' + String(bad));
        }
        assert.throws(() => PBKDF2.getIterations(100001), /maximum supported value/i);
        assert.throws(() => PBKDF2.getIterations(9999999), /maximum supported value/i);
    });

    await test('2.2: deriveHeaderKeys matches OpenSSL pbkdf2Sync (PIM=1 -> 16,000 rounds)', async () => {
        const pw = encoder.encode('zevsafe-veracrypt-test');
        const salt = new Uint8Array(crypto.randomBytes(64));
        const events = [];

        const dk = await PBKDF2.deriveHeaderKeys(pw, salt, 1, (e) => events.push(e));
        const expected = crypto.pbkdf2Sync(pw, salt, 16000, 64, 'sha512');

        assert.strictEqual(dk.byteLength, 64);
        assert.strictEqual(bytesToHex(dk), expected.toString('hex'));
        assert.strictEqual(events.length, 2);
        assert.strictEqual(events[0].iterations, 16000);
        assert.strictEqual(events[1].progress, 1);
    });

    await test('2.3: Real 500,000-iteration PBKDF2-HMAC-SHA-512 derivation matches OpenSSL', async () => {
        const pw = encoder.encode('full-default-rounds-check');
        const salt = new Uint8Array(crypto.randomBytes(64));

        const t0 = Date.now();
        const dk = await PBKDF2.deriveHeaderKeys(pw, salt, null);
        const dt = Date.now() - t0;

        const expected = crypto.pbkdf2Sync(pw, salt, 500000, 64, 'sha512');
        assert.strictEqual(dk.byteLength, 64);
        assert.strictEqual(bytesToHex(dk), expected.toString('hex'));
        console.log('    (500,000 rounds completed in ' + dt + ' ms)');
    });

    await test('2.4: PBKDF2 validates password length (<=128) and salt length (===64)', async () => {
        await assert.rejects(
            () => PBKDF2.deriveHeaderKeys(new Uint8Array(129), new Uint8Array(64), 1),
            RangeError
        );
        await assert.rejects(
            () => PBKDF2.deriveHeaderKeys(new Uint8Array(10), new Uint8Array(32), 1),
            RangeError
        );
    });

    // ── 3. VeraCrypt Volume Header (v5, 512 Bytes) ──────────────────────────
    console.log('\n--- 3. VeraCrypt Volume Header (v5) ---');

    await test('3.1: buildHeader field offsets, CRCs & parseHeader round-trip (masterKey64)', () => {
        const salt = new Uint8Array(crypto.randomBytes(64));
        const masterKey64 = new Uint8Array(crypto.randomBytes(64));
        const headerKeys64 = new Uint8Array(crypto.randomBytes(64));
        const dataOffset = 131072;
        const dataLength = 4 * 1024 * 1024 - 262144;

        const built = Header.buildHeader({
            salt64: salt,
            masterKey64: masterKey64,
            volumeSize: dataLength,
            dataOffset: dataOffset,
            dataLength: dataLength,
            headerKeys64: headerKeys64
        });

        assert.strictEqual(built.plaintext.byteLength, 512);
        assert.strictEqual(built.encrypted.byteLength, 512);
        assert.strictEqual(built.salt.byteLength, 64);

        // Verify raw layout offsets
        assert.strictEqual(Buffer.from(built.plaintext.subarray(64, 68)).toString('ascii'), 'VERA');
        assert.strictEqual((built.plaintext[68] << 8) | built.plaintext[69], 5);
        assert.strictEqual((built.plaintext[70] << 8) | built.plaintext[71], 0x010b);
        assert.strictEqual(bytesToHex(built.encrypted.subarray(0, 64)), bytesToHex(salt));
        assert.notStrictEqual(
            bytesToHex(built.encrypted.subarray(64, 512)),
            bytesToHex(built.plaintext.subarray(64, 512))
        );

        const parsed = Header.parseHeader(built.encrypted, headerKeys64);
        assert.strictEqual(parsed.magic, 'VERA');
        assert.strictEqual(parsed.version, 5);
        assert.strictEqual(parsed.minProgramVersion, 0x010b);
        assert.strictEqual(parsed.hiddenVolumeSize, 0);
        assert.strictEqual(parsed.volumeSize, dataLength);
        assert.strictEqual(parsed.dataOffset, dataOffset);
        assert.strictEqual(parsed.dataLength, dataLength);
        assert.strictEqual(parsed.flags, 0);
        assert.strictEqual(parsed.sectorSize, 512);
        assert.strictEqual(bytesToHex(parsed.salt), bytesToHex(salt));
        assert.strictEqual(bytesToHex(parsed.masterKey), bytesToHex(masterKey64));
        assert.strictEqual(parsed.masterKeyArea.byteLength, 256);
        assert.strictEqual(bytesToHex(parsed.masterKeyArea.subarray(0, 64)), bytesToHex(masterKey64));
    });

    await test('3.2: verifyAndDecryptHeader round-trip with default PIM (500,000), custom PIM, and keyfiles', async () => {
        const salt = new Uint8Array(crypto.randomBytes(64));
        const masterKeyArea256 = new Uint8Array(crypto.randomBytes(256));
        const pw = encoder.encode('correct-horse-battery-staple');
        const kf1 = encoder.encode('keyfile-alpha-entropy');
        const kf2 = encoder.encode('keyfile-beta-entropy');
        const mixedPw = Keyfiles.applyKeyfiles(pw, [kf1, kf2]);

        // Default PIM (500,000 rounds)
        const defKeys = await PBKDF2.deriveHeaderKeys(pw, salt, null);
        const builtDef = Header.buildHeader({
            salt64: salt,
            masterKeyArea256: masterKeyArea256,
            volumeSize: 1048576,
            dataOffset: Header.DATA_OFFSET_DEFAULT,
            dataLength: 1048576
        });
        const encDef = Header.encryptHeader(builtDef.plaintext, salt, defKeys);
        const parsedDef = await Header.verifyAndDecryptHeader(encDef, pw, null);
        assert.strictEqual(bytesToHex(parsedDef.masterKeyArea), bytesToHex(masterKeyArea256));

        // Wrong password rejected
        await assert.rejects(
            () => Header.verifyAndDecryptHeader(encDef, encoder.encode('wrong-password'), 1),
            /signature|CRC/i
        );

        // PIM + keyfiles round-trip
        const pimKeys = await PBKDF2.deriveHeaderKeys(mixedPw, salt, 2);
        const encPim = Header.encryptHeader(builtDef.plaintext, salt, pimKeys);
        const parsedPim = await Header.verifyAndDecryptHeader(encPim, mixedPw, 2);
        assert.strictEqual(bytesToHex(parsedPim.masterKeyArea), bytesToHex(masterKeyArea256));

        // Without keyfile or wrong PIM rejected
        await assert.rejects(
            () => Header.verifyAndDecryptHeader(encPim, pw, 2),
            /signature|CRC/i
        );
        await assert.rejects(
            () => Header.verifyAndDecryptHeader(encPim, mixedPw, 3),
            /signature|CRC/i
        );
    });

    await test('3.3: Header rejects tampered bytes, bad header CRC, and bad key-area CRC', () => {
        const salt = new Uint8Array(crypto.randomBytes(64));
        const masterKeyArea256 = new Uint8Array(crypto.randomBytes(256));
        const headerKeys64 = new Uint8Array(crypto.randomBytes(64));

        const built = Header.buildHeader({
            salt64: salt,
            masterKeyArea256: masterKeyArea256,
            volumeSize: 524288,
            dataOffset: 131072,
            dataLength: 524288,
            headerKeys64: headerKeys64
        });

        // Flip a byte in encrypted area
        const tamperedEnc = new Uint8Array(built.encrypted);
        tamperedEnc[150] ^= 0x01;
        assert.throws(() => Header.parseHeader(tamperedEnc, headerKeys64), /CRC|signature/i);

        // Tamper header CRC directly
        const badHdrCrc = new Uint8Array(built.plaintext);
        badHdrCrc[252] ^= 0xFF;
        assert.throws(
            () => Header.parseHeader(Header.encryptHeader(badHdrCrc, salt, headerKeys64), headerKeys64),
            /Header CRC-32 mismatch/
        );

        // Tamper key area with recomputed header CRC (leaves key-area CRC invalid)
        const badKeyCrc = new Uint8Array(built.plaintext);
        badKeyCrc[300] ^= 0x01;
        writeU32BE(badKeyCrc, 252, ieeeCrc32(badKeyCrc.subarray(64, 252)));
        assert.throws(
            () => Header.parseHeader(Header.encryptHeader(badKeyCrc, salt, headerKeys64), headerKeys64),
            /key area CRC-32 mismatch/i
        );
    });

    await test('3.4: Header rejects hidden volumes, flags !== 0, sectorSize !== 512, and bad version', () => {
        const salt = new Uint8Array(crypto.randomBytes(64));
        const masterKey64 = new Uint8Array(crypto.randomBytes(64));
        const headerKeys64 = new Uint8Array(crypto.randomBytes(64));

        const base = Header.buildHeader({
            salt64: salt,
            masterKey64: masterKey64,
            volumeSize: 524288,
            dataOffset: 131072,
            dataLength: 524288
        }).plaintext;

        // Hidden volume (hiddenVolumeSize = 65536)
        const hidden = new Uint8Array(base);
        writeU64BE(hidden, 92, 65536);
        resignHeaderCrc(hidden);
        assert.throws(
            () => Header.parseHeader(Header.encryptHeader(hidden, salt, headerKeys64), headerKeys64),
            /Hidden VeraCrypt volumes are not supported/
        );

        // Non-zero flags (flags = 0x00000001)
        const flagged = new Uint8Array(base);
        writeU32BE(flagged, 124, 1);
        resignHeaderCrc(flagged);
        assert.throws(
            () => Header.parseHeader(Header.encryptHeader(flagged, salt, headerKeys64), headerKeys64),
            /Unsupported VeraCrypt volume flags/
        );

        // Non-512 sector size (4096)
        const badSector = new Uint8Array(base);
        writeU32BE(badSector, 128, 4096);
        resignHeaderCrc(badSector);
        assert.throws(
            () => Header.parseHeader(Header.encryptHeader(badSector, salt, headerKeys64), headerKeys64),
            /Unsupported VeraCrypt sector size/
        );

        // Unsupported version (4)
        const badVersion = new Uint8Array(base);
        writeU16BE(badVersion, 68, 4);
        resignHeaderCrc(badVersion);
        assert.throws(
            () => Header.parseHeader(Header.encryptHeader(badVersion, salt, headerKeys64), headerKeys64),
            /Unsupported VeraCrypt header version/
        );
    });

    console.log('\n---------------------------------------------------------------');
    console.log('Core Test Summary: ' + passed + '/' + total + ' passed');
    if (passed !== total) {
        process.exit(1);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
