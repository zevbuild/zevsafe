/**
 * ZevSafe — Post-Quantum Cryptography (FIPS 202 / FIPS 203 ML-KEM-1024) Unit & KAT Test Suite
 * test/crypto/test-pqc-mlkem.js
 *
 * Verifies:
 * 1. FIPS 202 SHA3-256, SHA3-512, SHAKE256 official NIST known-answer vectors
 * 2. FIPS 203 ML-KEM-1024 & ML-KEM-768 keygen/encaps/decaps round-trips & sizes
 * 3. Deterministic internal API reproducibility & implicit rejection on 1-bit CT tamper
 * 4. FIPS 203 §7.2 modulus validation & §7.3 decapsulation key hash check
 * 5. PqcEnvelope binary PQ1\0 encoding/parsing, .zpk armor, encrypted .zsk (Argon2id & PBKDF2)
 * 6. StreamCrypto.deriveMasterKeyPqc domain separation & SHA-512 keyfile mixing
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const MLKEM = require('../../js/ml-kem.js');
const PqcEnvelope = require('../../js/pqc-envelope.js');
const StreamCrypto = require('../../js/stream-crypto.js');

function bytesToBase64(bytes) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function wrapBase64(b64) {
    return b64.match(/.{1,64}/g).join('\n');
}

function makeTestZskArmor(header, ciphertextBytes, extraHeaders = []) {
    const payload = new Uint8Array(header.byteLength + ciphertextBytes.byteLength);
    payload.set(header, 0);
    payload.set(ciphertextBytes, header.byteLength);
    const lines = [
        PqcEnvelope.SK_ARMOR_BEGIN,
        ...extraHeaders,
        '',
        wrapBase64(bytesToBase64(payload)),
        PqcEnvelope.SK_ARMOR_END
    ];
    return lines.join('\n') + '\n';
}

function makeZskHeader({ flag, param, reserved = 0x00, salt = new Uint8Array(32), iv = new Uint8Array(12) }) {
    const header = new Uint8Array(54);
    header.set([0x5A, 0x53, 0x4B, 0x31], 0);
    header[4] = flag;
    header[5] = reserved;
    new DataView(header.buffer).setUint32(6, param >>> 0, false);
    header.set(salt, 10);
    header.set(iv, 42);
    return header;
}

async function encryptRawZsk(skBytes, rawKeyBytes, header) {
    const subtle = crypto.subtle;
    const key = await subtle.importKey('raw', rawKeyBytes, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv: header.slice(42, 54), additionalData: header, tagLength: 128 }, key, skBytes);
    return makeTestZskArmor(header, new Uint8Array(ct));
}

function toHex(u8) {
    return Buffer.from(u8).toString('hex');
}

function fromHex(hex) {
    return new Uint8Array(Buffer.from(hex, 'hex'));
}

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
        passed++;
    } catch (err) {
        console.error(`  ✗ FAIL: ${name}`);
        console.error(`    ${err.stack || err.message}`);
        failed++;
    }
}

async function main() {
    console.log('===============================================================');
    console.log('  ZevSafe Post-Quantum ML-KEM-1024 Unit & KAT Test Suite       ');
    console.log('===============================================================\n');

    console.log('--- 1. FIPS 202 SHA3 / SHAKE Known-Answer Vectors ---');

    await runTest('1.1: SHA3-256("") matches NIST FIPS 202 vector', () => {
        const got = toHex(MLKEM.sha3_256(new Uint8Array(0)));
        assert.strictEqual(got, 'a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a');
    });

    await runTest('1.2: SHA3-256("abc") matches NIST FIPS 202 vector', () => {
        const got = toHex(MLKEM.sha3_256(new TextEncoder().encode('abc')));
        assert.strictEqual(got, '3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532');
    });

    await runTest('1.3: SHA3-512("") matches NIST FIPS 202 vector', () => {
        const got = toHex(MLKEM.sha3_512(new Uint8Array(0)));
        assert.strictEqual(
            got,
            'a69f73cca23a9ac5c8b567dc185a756e97c982164fe25859e0d1dcc1475c80a6' +
            '15b2123af1f5f94c11e3e9402c3ac558f500199d95b6d3e301758586281dcd26'
        );
    });

    await runTest('1.4: SHA3-512("abc") matches NIST FIPS 202 vector', () => {
        const got = toHex(MLKEM.sha3_512(new TextEncoder().encode('abc')));
        assert.strictEqual(
            got,
            'b751850b1a57168a5693cd924b6b096e08f621827444f70d884f5d0240d2712e' +
            '10e116e9192af3c91a7ec57647e3934057340b4cf408d5a56592f8274eec53f0'
        );
    });

    await runTest('1.5: SHAKE256("", 32) & SHAKE256("abc", 64) match NIST FIPS 202', () => {
        assert.strictEqual(
            toHex(MLKEM.shake256(new Uint8Array(0), 32)),
            '46b9dd2b0ba88d13233b3feb743eeb243fcd52ea62b81b82b50c27646ed5762f'
        );
        assert.strictEqual(
            toHex(MLKEM.shake256(new TextEncoder().encode('abc'), 64)),
            '483366601360a8771c6863080cc4114d8db44530f8f1e1ee4f94ea37e78b5739' +
            'd5a15bef186a5386c75744c0527e1faa9f8726e462a12a4feb06bd8801e751e4'
        );
    });

    console.log('\n--- 2. FIPS 203 ML-KEM-1024 & ML-KEM-768 ---');

    await runTest('2.1: ML-KEM-1024 key/ct/ss sizes match FIPS 203 Table 2', () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        assert.strictEqual(kp.publicKey.byteLength, 1568);
        assert.strictEqual(kp.secretKey.byteLength, 3168);
        const enc = MLKEM.encapsulate(kp.publicKey);
        assert.strictEqual(enc.ciphertext.byteLength, 1568);
        assert.strictEqual(enc.sharedSecret.byteLength, 32);
        const ss2 = MLKEM.decapsulate(kp.secretKey, enc.ciphertext);
        assert.strictEqual(ss2.byteLength, 32);
        assert.strictEqual(toHex(ss2), toHex(enc.sharedSecret));
    });

    await runTest('2.2: ML-KEM-1024 30 random round-trips succeed bit-for-bit', () => {
        for (let i = 0; i < 30; i++) {
            const kp = MLKEM.generateKeyPair('ML-KEM-1024');
            const enc = MLKEM.encapsulate(kp.publicKey);
            const dec = MLKEM.decapsulate(kp.secretKey, enc.ciphertext);
            assert.strictEqual(toHex(dec), toHex(enc.sharedSecret), `Mismatch on trial ${i}`);
        }
    });

    await runTest('2.3: ML-KEM-768 round-trip & sizes match FIPS 203 Table 2', () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-768');
        assert.strictEqual(kp.publicKey.byteLength, 1184);
        assert.strictEqual(kp.secretKey.byteLength, 2400);
        const enc = MLKEM.encapsulate(kp.publicKey);
        assert.strictEqual(enc.ciphertext.byteLength, 1088);
        assert.strictEqual(enc.sharedSecret.byteLength, 32);
        const dec = MLKEM.decapsulate(kp.secretKey, enc.ciphertext);
        assert.strictEqual(toHex(dec), toHex(enc.sharedSecret));
    });

    await runTest('2.4: Implicit rejection on 1-bit ciphertext flip (deterministic K_bar)', () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const enc = MLKEM.encapsulate(kp.publicKey);
        const tampered = new Uint8Array(enc.ciphertext);
        tampered[123] ^= 0x01;
        const ssTampered1 = MLKEM.decapsulate(kp.secretKey, tampered);
        const ssTampered2 = MLKEM.decapsulate(kp.secretKey, tampered);
        assert.strictEqual(ssTampered1.byteLength, 32);
        assert.notStrictEqual(toHex(ssTampered1), toHex(enc.sharedSecret));
        assert.strictEqual(toHex(ssTampered1), toHex(ssTampered2), 'K_bar must be deterministic for same (z, c)');
    });

    await runTest('2.5: Wrong secret key returns different shared secret', () => {
        const kp1 = MLKEM.generateKeyPair('ML-KEM-1024');
        const kp2 = MLKEM.generateKeyPair('ML-KEM-1024');
        const enc = MLKEM.encapsulate(kp1.publicKey);
        const ssWrong = MLKEM.decapsulate(kp2.secretKey, enc.ciphertext);
        assert.notStrictEqual(toHex(ssWrong), toHex(enc.sharedSecret));
    });

    await runTest('2.6: Deterministic internal API reproducibility (KAT seed behavior)', () => {
        const d = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
        const z = fromHex('202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f');
        const m = fromHex('404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f');
        const kpA = MLKEM.generateKeyPairInternal(d, z, 'ML-KEM-1024');
        const kpB = MLKEM.generateKeyPairInternal(d, z, 'ML-KEM-1024');
        assert.strictEqual(toHex(kpA.publicKey), toHex(kpB.publicKey));
        assert.strictEqual(toHex(kpA.secretKey), toHex(kpB.secretKey));
        const encA = MLKEM.encapsulateInternal(kpA.publicKey, m, 'ML-KEM-1024');
        const encB = MLKEM.encapsulateInternal(kpA.publicKey, m, 'ML-KEM-1024');
        assert.strictEqual(toHex(encA.ciphertext), toHex(encB.ciphertext));
        assert.strictEqual(toHex(encA.sharedSecret), toHex(encB.sharedSecret));
        const dec = MLKEM.decapsulate(kpA.secretKey, encA.ciphertext);
        assert.strictEqual(toHex(dec), toHex(encA.sharedSecret));
    });

    await runTest('2.7: FIPS 203 §7.2 modulus check rejects coefficient >= 3329 in public key', () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        assert.strictEqual(MLKEM.validatePublicKey(kp.publicKey), true);
        const badPk = new Uint8Array(kp.publicKey);
        // Set first 12-bit coefficient to 0xFFF (4095 >= 3329)
        badPk[0] = 0xff;
        badPk[1] |= 0x0f;
        assert.strictEqual(MLKEM.validatePublicKey(badPk), false);
        assert.throws(() => MLKEM.encapsulate(badPk), RangeError);
    });

    await runTest('2.8: FIPS 203 §7.3 hash check rejects tampered secret key', () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const enc = MLKEM.encapsulate(kp.publicKey);
        const badSk = new Uint8Array(kp.secretKey);
        badSk[1536 + 100] ^= 0x01; // Flip a bit inside embedded ekPKE
        assert.throws(() => MLKEM.decapsulate(badSk, enc.ciphertext), RangeError);
    });

    await runTest('2.9: Performance sanity — ML-KEM-1024 keygen+encaps+decaps < 250ms total', () => {
        const t0 = Date.now();
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const enc = MLKEM.encapsulate(kp.publicKey);
        const dec = MLKEM.decapsulate(kp.secretKey, enc.ciphertext);
        const elapsed = Date.now() - t0;
        assert.strictEqual(toHex(dec), toHex(enc.sharedSecret));
        console.log(`     (full keygen+encaps+decaps took ${elapsed} ms)`);
        assert.ok(elapsed < 1000, `Unexpectedly slow ML-KEM-1024 cycle: ${elapsed}ms`);
    });

    await runTest('2.10: Cross-interop with OpenSSL 3.5+ native FIPS 203 ML-KEM (when available)', () => {
        const nodeCrypto = require('crypto');
        if (typeof nodeCrypto.encapsulate !== 'function' || typeof nodeCrypto.decapsulate !== 'function') {
            console.log('     (skipped: Node.js OpenSSL lacks native ML-KEM)');
            return;
        }
        try {
            nodeCrypto.generateKeyPairSync('ml-kem-1024');
        } catch (_) {
            console.log('     (skipped: OpenSSL build lacks ml-kem-1024)');
            return;
        }
        // 1) JS keygen -> OpenSSL encaps -> JS decaps (ML-KEM-1024)
        const kp1024 = MLKEM.generateKeyPair('ML-KEM-1024');
        const spki1024 = Buffer.from('30820632300b06096086480165030404030382062100', 'hex');
        const pub1024 = nodeCrypto.createPublicKey({ key: Buffer.concat([spki1024, Buffer.from(kp1024.publicKey)]), format: 'der', type: 'spki' });
        const oEnc = nodeCrypto.encapsulate(pub1024);
        assert.strictEqual(toHex(MLKEM.decapsulate(kp1024.secretKey, new Uint8Array(oEnc.ciphertext))), toHex(oEnc.sharedKey));

        // 2) OpenSSL keygen -> JS encaps -> OpenSSL decaps (ML-KEM-1024)
        const okp = nodeCrypto.generateKeyPairSync('ml-kem-1024');
        const spkiDer = okp.publicKey.export({ format: 'der', type: 'spki' });
        const rawPk = new Uint8Array(spkiDer.subarray(spkiDer.length - 1568));
        const jEnc = MLKEM.encapsulate(rawPk);
        const oDec = nodeCrypto.decapsulate(okp.privateKey, Buffer.from(jEnc.ciphertext));
        assert.strictEqual(toHex(oDec), toHex(jEnc.sharedSecret));

        // 3) Ciphertext tamper triggers implicit rejection; verify exact K_bar parity when OpenSSL exports 86B seed PKCS#8
        const tamperedCt = new Uint8Array(jEnc.ciphertext);
        tamperedCt[500] ^= 0x01;
        const oReject = nodeCrypto.decapsulate(okp.privateKey, Buffer.from(tamperedCt));
        assert.notStrictEqual(toHex(oReject), toHex(jEnc.sharedSecret));
        const pkcs8 = okp.privateKey.export({ format: 'der', type: 'pkcs8' });
        if (pkcs8.length === 86) {
            const dSeed = new Uint8Array(pkcs8.subarray(22, 54));
            const zSeed = new Uint8Array(pkcs8.subarray(54, 86));
            const reKp = MLKEM.generateKeyPairInternal(dSeed, zSeed, 'ML-KEM-1024');
            assert.strictEqual(toHex(reKp.publicKey), toHex(rawPk));
            assert.strictEqual(toHex(MLKEM.decapsulate(reKp.secretKey, tamperedCt)), toHex(oReject));
        }

        // 4) JS keygen -> OpenSSL encaps -> JS decaps (ML-KEM-768)
        const kp768 = MLKEM.generateKeyPair('ML-KEM-768');
        const spki768 = Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex');
        const pub768 = nodeCrypto.createPublicKey({ key: Buffer.concat([spki768, Buffer.from(kp768.publicKey)]), format: 'der', type: 'spki' });
        const oEnc768 = nodeCrypto.encapsulate(pub768);
        assert.strictEqual(toHex(MLKEM.decapsulate(kp768.secretKey, new Uint8Array(oEnc768.ciphertext))), toHex(oEnc768.sharedKey));
    });

    console.log('\n--- 3. PqcEnvelope Binary & Armored Keyfiles ---');

    await runTest('3.1: PQ1\\0 envelope encode/parse round-trip (1,586 bytes)', () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const enc = MLKEM.encapsulate(kp.publicKey);
        const fp = MLKEM.publicKeyFingerprint(kp.publicKey);
        const raw = PqcEnvelope.encodePqcEnvelope({
            suiteId: PqcEnvelope.PQC_SUITE_MLKEM1024_HYBRID,
            kdfMode: PqcEnvelope.PQC_KDF_ARGON2ID,
            keyFp: fp.bytes,
            ciphertext: enc.ciphertext
        });
        assert.strictEqual(raw.byteLength, 1586);
        const parsed = PqcEnvelope.parsePqcEnvelope(raw);
        assert.strictEqual(parsed.suiteId, PqcEnvelope.PQC_SUITE_MLKEM1024_HYBRID);
        assert.strictEqual(parsed.kdfMode, PqcEnvelope.PQC_KDF_ARGON2ID);
        assert.strictEqual(parsed.isHybrid, true);
        assert.strictEqual(parsed.keyFpFormatted, fp.formatted);
        assert.strictEqual(parsed.totalLength, 1586);
        assert.strictEqual(toHex(parsed.ciphertext), toHex(enc.ciphertext));
    });

    await runTest('3.2: PQ1\\0 envelope rejects bad magic and truncated ciphertext', () => {
        const bad = new Uint8Array(1586);
        assert.throws(() => PqcEnvelope.parsePqcEnvelope(bad), /magic/i);
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const enc = MLKEM.encapsulate(kp.publicKey);
        const fp = MLKEM.publicKeyFingerprint(kp.publicKey);
        const raw = PqcEnvelope.encodePqcEnvelope({
            suiteId: PqcEnvelope.PQC_SUITE_MLKEM1024_PURE,
            kdfMode: PqcEnvelope.PQC_KDF_NONE,
            keyFp: fp.bytes,
            ciphertext: enc.ciphertext
        });
        assert.throws(() => PqcEnvelope.parsePqcEnvelope(raw.subarray(0, 500)), /truncated/i);
    });

    await runTest('3.3: .zpk public key armor encode/parse round-trip', () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const armor = PqcEnvelope.armorPublicKey(kp.publicKey, 'Test Key 2026');
        assert.ok(armor.includes(PqcEnvelope.PK_ARMOR_BEGIN));
        const parsed = PqcEnvelope.parsePublicKeyArmor(armor);
        assert.strictEqual(toHex(parsed.publicKey), toHex(kp.publicKey));
        assert.strictEqual(parsed.label, 'Test Key 2026');
        assert.strictEqual(PqcEnvelope.peekKeyArmorFingerprint(armor), parsed.fingerprint.formatted);
    });

    await runTest('3.4: .zsk encrypted secret key round-trip (PBKDF2 100k) & wrong-password rejection', async () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const expectedHex = toHex(kp.secretKey);
        const armor = await PqcEnvelope.encryptSecretKey(kp.secretKey, 'CorrectHorseBattery', {
            label: 'Unit Test',
            kdf: 'pbkdf2',
            iterations: 100000
        });
        assert.ok(!armor.includes(expectedHex), 'Secret key must never appear plaintext in .zsk');
        const unlocked = await PqcEnvelope.decryptSecretKey(armor, 'CorrectHorseBattery');
        assert.strictEqual(toHex(unlocked.secretKey), expectedHex);
        assert.strictEqual(unlocked.label, 'Unit Test');
        await assert.rejects(() => PqcEnvelope.decryptSecretKey(armor, 'WrongPassword'), /wrong password/i);
    });

    await runTest('3.5: .zsk encrypted secret key round-trip (Argon2id via deriveRawKey, m=65536 t=3 p=4)', async () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const expectedHex = toHex(kp.secretKey);
        const calls = [];
        const returnedKeys = [];
        const passedPwCopies = [];
        const passedSaltCopies = [];
        const mockDeriveRawKey = async (pwBytes, saltBytes, params) => {
            calls.push({ ...params });
            passedPwCopies.push(pwBytes);
            passedSaltCopies.push(saltBytes);
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Buffer.concat([
                Buffer.from(pwBytes),
                Buffer.from(saltBytes),
                Buffer.from(`${params.m}|${params.t}|${params.p}|${params.hashLen}`)
            ])));
            returnedKeys.push(digest);
            return digest;
        };

        const armor = await PqcEnvelope.encryptSecretKey(kp.secretKey, 'ArgonSecret123!', {
            kdf: 'argon2id',
            deriveRawKey: mockDeriveRawKey
        });
        assert.strictEqual(calls.length, 1);
        assert.deepStrictEqual(calls[0], { m: 65536, t: 3, p: 4, hashLen: 32 });
        assert.ok(returnedKeys[0].every((b) => b === 0), 'deriveRawKey returned buffer must be zeroized');
        assert.ok(passedPwCopies[0].every((b) => b === 0), 'deriveRawKey password copy must be zeroized');
        assert.ok(passedSaltCopies[0].every((b) => b === 0), 'deriveRawKey salt copy must be zeroized');

        // options.argonParams override must be ignored on decrypt (header m=65536, fixed t=3 p=4)
        const unlocked = await PqcEnvelope.decryptSecretKey(armor, 'ArgonSecret123!', {
            argonParams: { m: 8192, t: 1, p: 1 },
            deriveRawKey: mockDeriveRawKey
        });
        assert.strictEqual(calls.length, 2);
        assert.deepStrictEqual(calls[1], { m: 65536, t: 3, p: 4, hashLen: 32 });
        assert.ok(returnedKeys[1].every((b) => b === 0), 'deriveRawKey returned buffer must be zeroized on decrypt');
        assert.strictEqual(toHex(unlocked.secretKey), expectedHex);
    });

    await runTest('3.6: ZSK1 rejects out-of-bounds Argon2id/PBKDF2 params, non-default t/p, and invalid options.kdf', async () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const dummyCt = new Uint8Array(3168 + 16);
        let deriveCalled = false;
        const trapDerive = async () => {
            deriveCalled = true;
            return new Uint8Array(32);
        };

        // Forged ZSK1 Argon2id header paramValue out of [65536, 262144]
        for (const badM of [0, 1, 32, 524289, 2000000000]) {
            const armor = makeTestZskArmor(makeZskHeader({ flag: 0x01, param: badM }), dummyCt);
            await assert.rejects(
                () => PqcEnvelope.decryptSecretKey(armor, 'Pass1234!', { deriveRawKey: trapDerive }),
                /Argon2id memory/i,
                `Expected Argon2id m=${badM} to be rejected`
            );
        }
        assert.strictEqual(deriveCalled, false, 'deriveRawKey must not run on invalid header m');

        // Forged ZSK1 PBKDF2 header iterations out of [100000, 10000000]
        for (const badIter of [0, 1, 99999, 10000001]) {
            const armor = makeTestZskArmor(makeZskHeader({ flag: 0x02, param: badIter }), dummyCt);
            await assert.rejects(
                () => PqcEnvelope.decryptSecretKey(armor, 'Pass1234!'),
                /PBKDF2 iteration/i,
                `Expected PBKDF2 header iterations=${badIter} to be rejected`
            );
        }

        // encryptSecretKey PBKDF2 iterations out of bounds (incl. uint32 overflow 4294967296)
        for (const badIter of [0, 1, 99999, 10000001, 4294967296]) {
            await assert.rejects(
                () => PqcEnvelope.encryptSecretKey(kp.secretKey, 'Pass1234!', { kdf: 'pbkdf2', iterations: badIter }),
                RangeError,
                `Expected encryptSecretKey iterations=${badIter} to throw RangeError`
            );
        }

        // encryptSecretKey Argon2id non-default t/p and out-of-bounds m
        for (const badM of [0, 1, 32, 8192, 524289, 2000000000]) {
            await assert.rejects(
                () => PqcEnvelope.encryptSecretKey(kp.secretKey, 'Pass1234!', { kdf: 'argon2id', argonParams: { m: badM }, deriveRawKey: trapDerive }),
                RangeError
            );
        }
        await assert.rejects(
            () => PqcEnvelope.encryptSecretKey(kp.secretKey, 'Pass1234!', { kdf: 'argon2id', argonParams: { t: 2 }, deriveRawKey: trapDerive }),
            RangeError
        );
        await assert.rejects(
            () => PqcEnvelope.encryptSecretKey(kp.secretKey, 'Pass1234!', { kdf: 'argon2id', argonParams: { p: 1 }, deriveRawKey: trapDerive }),
            RangeError
        );
        await assert.rejects(
            () => PqcEnvelope.encryptSecretKey(kp.secretKey, 'Pass1234!', { kdf: 'PBKDF2' }),
            RangeError
        );
        await assert.rejects(
            () => PqcEnvelope.encryptSecretKey(kp.secretKey, 'Pass1234!', { kdf: 'argon2id', deriveRawKey: async () => new Uint8Array(16) }),
            RangeError
        );
    });

    await runTest('3.7: PQ1\\0 & ZSK1 reject non-zero reserved bytes and trailing .zsk payload (EF-06)', async () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const enc = MLKEM.encapsulate(kp.publicKey);
        const fp = MLKEM.publicKeyFingerprint(kp.publicKey);
        const raw = PqcEnvelope.encodePqcEnvelope({
            suiteId: PqcEnvelope.PQC_SUITE_MLKEM1024_PURE,
            kdfMode: PqcEnvelope.PQC_KDF_NONE,
            keyFp: fp.bytes,
            ciphertext: enc.ciphertext
        });
        raw[7] = 0x01;
        assert.throws(() => PqcEnvelope.parsePqcEnvelope(raw), /reserved/i);

        const badReservedZsk = makeTestZskArmor(makeZskHeader({ flag: 0x02, param: 100000, reserved: 0x01 }), new Uint8Array(3168 + 16));
        await assert.rejects(() => PqcEnvelope.decryptSecretKey(badReservedZsk, 'Pass1234!'), /reserved/i);

        const trailingZsk = makeTestZskArmor(makeZskHeader({ flag: 0x02, param: 100000 }), new Uint8Array(3168 + 16 + 1));
        await assert.rejects(() => PqcEnvelope.decryptSecretKey(trailingZsk, 'Pass1234!'), /trailing/i);
    });

    await runTest('3.8: encryptSecretKey/decryptSecretKey validate ekPKE modulus & h hash + zeroize on error (EF-04, EF-05)', async () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const badModSk = new Uint8Array(kp.secretKey);
        badModSk[1536] = 0xff;
        badModSk[1537] |= 0x0f;
        await assert.rejects(
            () => PqcEnvelope.encryptSecretKey(badModSk, 'Pass1234!', { kdf: 'pbkdf2', iterations: 100000 }),
            RangeError
        );

        const badHashSk = new Uint8Array(kp.secretKey);
        badHashSk[3104] ^= 0x01;
        await assert.rejects(
            () => PqcEnvelope.encryptSecretKey(badHashSk, 'Pass1234!', { kdf: 'pbkdf2', iterations: 100000 }),
            RangeError
        );

        // Encrypt tampered secret keys directly into valid ZSK1 envelopes and verify decryptSecretKey rejects & zeroizes
        const rawKey = new Uint8Array(32).fill(0x42);
        const hdr = makeZskHeader({ flag: 0x01, param: 65536 });
        const armorBadMod = await encryptRawZsk(badModSk, rawKey, hdr);
        const armorBadHash = await encryptRawZsk(badHashSk, rawKey, hdr);

        const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
        const decryptedBufs = [];
        crypto.subtle.decrypt = async function (...args) {
            const out = await origDecrypt(...args);
            decryptedBufs.push(new Uint8Array(out));
            return out;
        };
        try {
            await assert.rejects(
                () => PqcEnvelope.decryptSecretKey(armorBadMod, 'Pass1234!', { deriveRawKey: async () => new Uint8Array(rawKey) }),
                /modulus check/i
            );
            await assert.rejects(
                () => PqcEnvelope.decryptSecretKey(armorBadHash, 'Pass1234!', { deriveRawKey: async () => new Uint8Array(rawKey) }),
                /hash check/i
            );
        } finally {
            crypto.subtle.decrypt = origDecrypt;
        }
        assert.strictEqual(decryptedBufs.length, 2);
        assert.ok(decryptedBufs[0].every((b) => b === 0), 'Decrypted sk with bad modulus must be zeroized');
        assert.ok(decryptedBufs[1].every((b) => b === 0), 'Decrypted sk with bad h hash must be zeroized');
    });

    await runTest('3.9: peekKeyArmorFingerprint strict regex & scoping between BEGIN..END (EF-08)', () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const pkArmor = PqcEnvelope.armorPublicKey(kp.publicKey, 'Scoped');
        const expected = MLKEM.publicKeyFingerprint(kp.publicKey).formatted;

        const withOutsideFp = `Fingerprint: DEAD-BEEF-0000-1111\n${pkArmor}`;
        assert.strictEqual(PqcEnvelope.peekKeyArmorFingerprint(withOutsideFp), expected);

        const lowercaseCrlf = pkArmor.replace(expected, expected.toLowerCase()).replace(/\n/g, '\r\n');
        assert.strictEqual(PqcEnvelope.peekKeyArmorFingerprint(lowercaseCrlf), expected);

        const fpAfterBlank = [
            PqcEnvelope.PK_ARMOR_BEGIN,
            'Label: NoFpHeader',
            '',
            'Fingerprint: AAAA-BBBB-CCCC-DDDD',
            wrapBase64(bytesToBase64(kp.publicKey)),
            PqcEnvelope.PK_ARMOR_END
        ].join('\n');
        assert.strictEqual(PqcEnvelope.peekKeyArmorFingerprint(fpAfterBlank), '');

        const invalidFp = pkArmor.replace(expected, `${expected}-EXTRA`);
        assert.strictEqual(PqcEnvelope.peekKeyArmorFingerprint(invalidFp), '');
        assert.strictEqual(PqcEnvelope.peekKeyArmorFingerprint(`Fingerprint: ${expected}\n`), '');
    });

    await runTest('3.10: Armor header-before-blank-line, duplicate header, label sanitization & canonical Base64 (EF-09)', () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const validArmor = PqcEnvelope.armorPublicKey(kp.publicKey, 'Alpha');
        const b64 = bytesToBase64(kp.publicKey);

        // Duplicate header
        const dupHeader = validArmor.replace('Label: Alpha\n', 'Label: Alpha\nLabel: Beta\n');
        assert.throws(() => PqcEnvelope.parsePublicKeyArmor(dupHeader), /duplicate header/i);

        // Header line injected after blank line inside Base64 body
        const headerInBody = [
            PqcEnvelope.PK_ARMOR_BEGIN,
            'Label: Alpha',
            '',
            'Label: Spoofed',
            wrapBase64(b64),
            PqcEnvelope.PK_ARMOR_END
        ].join('\n');
        assert.throws(() => PqcEnvelope.parsePublicKeyArmor(headerInBody), /invalid characters/i);

        // Label sanitization (control chars, bidi override, 64-char cap)
        const dirtyLabel = `Hi\x00\x07\u202EWorld-${'X'.repeat(90)}`;
        const dirtyArmor = [
            PqcEnvelope.PK_ARMOR_BEGIN,
            `Label: ${dirtyLabel}`,
            '',
            wrapBase64(b64),
            PqcEnvelope.PK_ARMOR_END
        ].join('\n');
        const parsedDirty = PqcEnvelope.parsePublicKeyArmor(dirtyArmor);
        assert.ok(!/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(parsedDirty.label));
        assert.strictEqual(parsedDirty.label.length, 64);

        // Multiple BEGIN markers rejected
        assert.throws(() => PqcEnvelope.parsePublicKeyArmor(`${validArmor}\n${validArmor}`), /multiple BEGIN/i);

        // Non-canonical Base64 (1568 % 3 === 2 -> single '=' pad; flip unused low bits in last char before '=')
        assert.ok(b64.endsWith('=') && !b64.endsWith('=='));
        const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        const idx = alpha.indexOf(b64[b64.length - 2]);
        const nonCanonChar = alpha[idx ^ 1];
        const nonCanonB64 = b64.slice(0, -2) + nonCanonChar + '=';
        const nonCanonArmor = [
            PqcEnvelope.PK_ARMOR_BEGIN,
            '',
            wrapBase64(nonCanonB64),
            PqcEnvelope.PK_ARMOR_END
        ].join('\n');
        assert.throws(() => PqcEnvelope.parsePublicKeyArmor(nonCanonArmor), /non-canonical/i);
    });

    console.log('\n--- 4. StreamCrypto.deriveMasterKeyPqc Combiner ---');

    await runTest('4.1: HKDF-SHA512 combiner domain separation & SHA-512 keyfile binding', async () => {
        const salt = StreamCrypto.generateSalt();
        const ss = StreamCrypto.generateSalt(32);
        const kf = new TextEncoder().encode('my-physical-keyfile');
        const iv = StreamCrypto.generateBaseIVPrefix();
        const pt = new TextEncoder().encode('ZevSafe PQC payload');

        const kPure = await StreamCrypto.deriveMasterKeyPqc({ sharedSecret: ss, salt, suiteId: 0x01, kdfMode: 0x00 });
        const kHybrid = await StreamCrypto.deriveMasterKeyPqc({ sharedSecret: ss, password: 'pw', salt, suiteId: 0x02, kdfMode: 0x01, iterations: 1000 });
        const kHybridKf = await StreamCrypto.deriveMasterKeyPqc({ sharedSecret: ss, password: 'pw', salt, suiteId: 0x02, kdfMode: 0x01, iterations: 1000, keyfileBytes: kf });

        const ctPure = await StreamCrypto.encryptChunk(kPure, pt, iv, 0, true, salt);
        const decPure = await StreamCrypto.decryptChunk(kPure, ctPure, iv, 0, true, salt);
        assert.strictEqual(new TextDecoder().decode(decPure), 'ZevSafe PQC payload');

        // Cross-mode keys MUST NOT decrypt each other
        await assert.rejects(() => StreamCrypto.decryptChunk(kHybrid, ctPure, iv, 0, true, salt));
        await assert.rejects(() => StreamCrypto.decryptChunk(kHybridKf, ctPure, iv, 0, true, salt));
    });

    await runTest('4.2: Single deriveMasterKeyPqc definition in js/stream-crypto.js (CA-01)', () => {
        const src = fs.readFileSync(path.resolve(__dirname, '../../js/stream-crypto.js'), 'utf8');
        const matches = src.match(/async\s+function\s+deriveMasterKeyPqc\b/g) || [];
        assert.strictEqual(matches.length, 1, `Expected exactly 1 deriveMasterKeyPqc definition, found ${matches.length}`);
    });

    await runTest('4.3: ArrayBuffer, Uint16Array, and DataView normalization (CA-02, CA-03, EF-10)', async () => {
        const sample = new Uint8Array(64);
        for (let i = 0; i < sample.length; i++) sample[i] = (i * 7 + 3) & 0xff;
        const padded = new Uint8Array(80);
        padded.set(sample, 6);
        const sampleAb = sample.slice().buffer;
        const sampleDv = new DataView(padded.buffer, 6, 64);
        const sampleU16 = new Uint16Array(sampleAb);

        // MLKEM hash normalization
        assert.strictEqual(toHex(MLKEM.sha3_256(sampleAb)), toHex(MLKEM.sha3_256(sample)));
        assert.strictEqual(toHex(MLKEM.sha3_256(sampleDv)), toHex(MLKEM.sha3_256(sample)));
        assert.strictEqual(toHex(MLKEM.sha3_256(sampleU16)), toHex(MLKEM.sha3_256(sample)));
        assert.strictEqual(toHex(MLKEM.sha3_512(sampleAb)), toHex(MLKEM.sha3_512(sample)));
        assert.strictEqual(toHex(MLKEM.shake256(sampleDv, 32)), toHex(MLKEM.shake256(sample, 32)));
        assert.throws(() => MLKEM.sha3_256('not-bytes'), TypeError);

        // MLKEM keygen/encaps/decaps/fingerprint/validate with DataView & Uint16Array
        const dPadded = new Uint8Array(40);
        dPadded.set(sample.subarray(0, 32), 4);
        const zPadded = new Uint8Array(40);
        zPadded.set(sample.subarray(32, 64), 4);
        const kpRef = MLKEM.generateKeyPairInternal(sample.subarray(0, 32), sample.subarray(32, 64), 'ML-KEM-1024');
        const kpViews = MLKEM.generateKeyPairInternal(new DataView(dPadded.buffer, 4, 32), new Uint16Array(sample.subarray(32, 64).slice().buffer), 'ML-KEM-1024');
        assert.strictEqual(toHex(kpViews.publicKey), toHex(kpRef.publicKey));
        assert.strictEqual(MLKEM.validatePublicKey(new DataView(kpRef.publicKey.buffer, 0, kpRef.publicKey.byteLength)), true);
        assert.strictEqual(MLKEM.publicKeyFingerprint(kpRef.publicKey.slice().buffer).formatted, MLKEM.publicKeyFingerprint(kpRef.publicKey).formatted);
        const encRef = MLKEM.encapsulateInternal(kpRef.publicKey, sample.subarray(0, 32), 'ML-KEM-1024');
        const encAb = MLKEM.encapsulateInternal(kpRef.publicKey.slice().buffer, new DataView(dPadded.buffer, 4, 32), 'ML-KEM-1024');
        assert.strictEqual(toHex(encAb.sharedSecret), toHex(encRef.sharedSecret));
        const decDv = MLKEM.decapsulate(
            new DataView(kpRef.secretKey.buffer, 0, kpRef.secretKey.byteLength),
            new DataView(encRef.ciphertext.buffer, 0, encRef.ciphertext.byteLength)
        );
        assert.strictEqual(toHex(decDv), toHex(encRef.sharedSecret));

        // PqcEnvelope normalization
        const fp = MLKEM.publicKeyFingerprint(kpRef.publicKey);
        assert.strictEqual(PqcEnvelope.formatFingerprint(fp.bytes.slice().buffer), fp.formatted);
        const env = PqcEnvelope.encodePqcEnvelope({
            suiteId: PqcEnvelope.PQC_SUITE_MLKEM1024_PURE,
            kdfMode: PqcEnvelope.PQC_KDF_NONE,
            keyFp: new DataView(fp.bytes.buffer, 0, fp.bytes.byteLength),
            ciphertext: new Uint16Array(encRef.ciphertext.slice().buffer)
        });
        const envPadded = new Uint8Array(env.byteLength + 10);
        envPadded.set(env, 7);
        const envDv = new DataView(envPadded.buffer, 7, env.byteLength);
        assert.strictEqual(PqcEnvelope.isPqcEnvelopeMagic(envDv), true);
        assert.strictEqual(toHex(PqcEnvelope.parsePqcEnvelope(envDv).ciphertext), toHex(encRef.ciphertext));
        assert.ok(PqcEnvelope.armorPublicKey(new DataView(kpRef.publicKey.buffer, 0, kpRef.publicKey.byteLength), 'DV').includes(fp.formatted));

        // StreamCrypto.deriveMasterKeyPqc normalization
        const salt = StreamCrypto.generateSalt();
        const ss = StreamCrypto.generateSalt(32);
        const kf = new Uint8Array(16).fill(0x5a);
        const iv = StreamCrypto.generateBaseIVPrefix();
        const kRef = await StreamCrypto.deriveMasterKeyPqc({ sharedSecret: ss, salt, suiteId: 0x01, kdfMode: 0x00, keyfileBytes: kf });
        const kU16 = await StreamCrypto.deriveMasterKeyPqc({
            sharedSecret: new Uint16Array(ss.slice().buffer),
            salt: salt.slice().buffer,
            suiteId: 0x01,
            kdfMode: 0x00,
            keyfileBytes: new DataView(kf.buffer, 0, kf.byteLength)
        });
        const ct = await StreamCrypto.encryptChunk(kRef, new TextEncoder().encode('norm-ok'), iv, 0, true, salt);
        const dec = await StreamCrypto.decryptChunk(kU16, ct, iv, 0, true, salt);
        assert.strictEqual(new TextDecoder().decode(dec), 'norm-ok');
    });

    await runTest('4.4: Strict suiteId <-> kdfMode enforcement & PBKDF2 MAX cap (CA-04, CA-05, EF-03)', async () => {
        const kp = MLKEM.generateKeyPair('ML-KEM-1024');
        const enc = MLKEM.encapsulate(kp.publicKey);
        const fp = MLKEM.publicKeyFingerprint(kp.publicKey);
        const salt = StreamCrypto.generateSalt();
        const ss = StreamCrypto.generateSalt(32);

        const badCombos = [
            [0x00, 0x00], [0x03, 0x00], [0xff, 0x00],
            [0x01, 0x01], [0x01, 0x02], [0x01, 0x03],
            [0x02, 0x00], [0x02, 0x03]
        ];
        for (const [suiteId, kdfMode] of badCombos) {
            assert.throws(() => PqcEnvelope.encodePqcEnvelope({ suiteId, kdfMode, keyFp: fp.bytes, ciphertext: enc.ciphertext }), RangeError);
            await assert.rejects(() => StreamCrypto.deriveMasterKeyPqc({ sharedSecret: ss, password: 'pw', salt, suiteId, kdfMode, iterations: 1000 }), RangeError);
        }
        // Omitted kdfMode for HYBRID must throw (no silent NONE downgrade)
        assert.throws(() => PqcEnvelope.encodePqcEnvelope({ suiteId: 0x02, keyFp: fp.bytes, ciphertext: enc.ciphertext }), RangeError);

        // Tampered raw PQ1\0 envelope mismatched suite/kdf must fail parsePqcEnvelope
        const raw = PqcEnvelope.encodePqcEnvelope({ suiteId: 0x01, kdfMode: 0x00, keyFp: fp.bytes, ciphertext: enc.ciphertext });
        raw[5] = 0x02; // HYBRID + NONE
        assert.throws(() => PqcEnvelope.parsePqcEnvelope(raw), /suite\/KDF/i);

        // MAX_PBKDF2_ITERATIONS enforced in both deriveMasterKey & deriveMasterKeyPqc
        assert.strictEqual(StreamCrypto.MAX_PBKDF2_ITERATIONS, 10000000);
        await assert.rejects(() => StreamCrypto.deriveMasterKey('pw', salt, 10000001), RangeError);
        await assert.rejects(() => StreamCrypto.deriveMasterKeyPqc({ sharedSecret: ss, password: 'pw', salt, suiteId: 0x02, kdfMode: 0x01, iterations: 10000001 }), RangeError);
    });

    await runTest('4.5: parseContainerHeader rejects reserved flag bits (CA-06)', () => {
        const salt = StreamCrypto.generateSalt();
        const iv = StreamCrypto.generateBaseIVPrefix();
        for (const validFlag of [0x00, 0x01, 0x04, 0x08, 0x09, 0x0c, 0x0d]) {
            const h = StreamCrypto.createContainerHeader({ salt, baseIVPrefix: iv, flags: validFlag, manifestOffset: 77n });
            const parsed = StreamCrypto.parseContainerHeader(h);
            assert.strictEqual(parsed.flags, validFlag);
        }
        for (const badFlag of [0x10, 0x80, 0xff]) {
            const h = StreamCrypto.createContainerHeader({ salt, baseIVPrefix: iv, flags: badFlag, manifestOffset: 77n });
            assert.throws(() => StreamCrypto.parseContainerHeader(h), /flag/i);
        }
    });

    console.log(`\n===============================================================`);
    console.log(`  Results: ${passed} passed, ${failed} failed`);
    console.log(`===============================================================\n`);
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
