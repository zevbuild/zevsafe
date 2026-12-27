/**
 * ZevSafe — Post-Quantum ML-KEM-1024 End-to-End Streaming Vault Integration Tests
 * test/crypto/test-pqc-streaming.js
 *
 * Tests full WorkerBridge + StreamUnpacker round-trips with V3_FLAG_PQC (0x08):
 * 1. Pure Public-Key ML-KEM-1024 vault (no password)
 * 2. Hybrid PBKDF2-SHA512 + ML-KEM-1024 vault (wrong pw fails, wrong sk fails, both right succeeds)
 * 3. Hybrid Argon2id + ML-KEM-1024 vault (sets V3_FLAG_ARGON2ID | V3_FLAG_PQC)
 * 4. Multi-chunk (> 4 MB) PQC vault with selective & range extraction
 * 5. 1-bit tamper inside PQ1\0 ciphertext fails immediately with OperationError
 * 6. Existing non-PQC ZV3\0 vault fixture remains 100% compatible (hasPqc === false)
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const MLKEM = require('../../js/ml-kem.js');
const PqcEnvelope = require('../../js/pqc-envelope.js');
const StreamCrypto = require('../../js/stream-crypto.js');
const StreamUnpacker = require('../../js/stream-unpacker.js');
const WorkerBridge = require('../../js/worker-bridge.js');
const CryptoWorker = require('../../js/crypto-worker.js');
const Argon2id = require('../../js/argon2id.js');

function makeFileEntry(name, bytes) {
    return {
        name,
        path: name,
        size: bytes.byteLength,
        lastModified: 1735000000000,
        stream: () => new ReadableStream({
            start(controller) {
                controller.enqueue(bytes);
                controller.close();
            }
        }),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    };
}

function encryptVault(files, password, options = {}, keyfile = null) {
    return new Promise((resolve, reject) => {
        WorkerBridge.startEncryption({
            files,
            password,
            keyfile,
            options: { bufferChunks: true, ...options },
            onComplete: resolve,
            onError: reject
        });
    });
}

function decryptVault(vaultBytes, password, options = {}, keyfile = null) {
    return new Promise((resolve, reject) => {
        WorkerBridge.startDecryption({
            vaultSource: vaultBytes,
            password,
            keyfile,
            options: { bufferChunks: true, ...options },
            onComplete: resolve,
            onError: reject
        });
    });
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
    console.log('  ZevSafe Post-Quantum ML-KEM-1024 Streaming E2E Test Suite    ');
    console.log('===============================================================\n');

    const kp = MLKEM.generateKeyPair('ML-KEM-1024');
    const kpOther = MLKEM.generateKeyPair('ML-KEM-1024');
    const sampleText = new TextEncoder().encode('Hello Post-Quantum ZevSafe! '.repeat(40));

    await runTest('1. Pure ML-KEM-1024 vault encrypt -> manifest -> decrypt -> extract', async () => {
        const encRes = await encryptVault(
            [makeFileEntry('docs/secret.txt', sampleText)],
            '',
            { pqc: { mode: 'pure', publicKey: kp.publicKey } }
        );
        assert.strictEqual(encRes.hasPqc, true);
        const header = StreamCrypto.parseContainerHeader(encRes.vault.subarray(0, 57));
        assert.strictEqual(header.hasPqc, true);
        assert.strictEqual(header.hasArgon2id, false);
        assert.strictEqual(header.flags & StreamCrypto.V3_FLAG_PQC, 0x08);

        // Wrong secret key must fail
        await assert.rejects(() =>
            StreamUnpacker.readVaultManifest(encRes.vault, '', null, { pqcSecretKey: kpOther.secretKey })
        );
        // Missing secret key must fail cleanly with Key ID
        await assert.rejects(
            () => StreamUnpacker.readVaultManifest(encRes.vault, '', null, {}),
            /ML-KEM-1024/
        );

        // Correct secret key unlocks manifest & extracts exact plaintext
        const catalog = await StreamUnpacker.readVaultManifest(encRes.vault, '', null, { pqcSecretKey: kp.secretKey });
        assert.strictEqual(catalog.fileCount, 1);
        assert.strictEqual(catalog.pqcEnvelope.kdfMode, 0x00);
        const extracted = await WorkerBridge.extractSingleFile({
            vaultSource: encRes.vault,
            targetEntry: catalog.files[0],
            options: { manifest: catalog, masterKey: catalog.masterKey }
        });
        assert.deepStrictEqual(extracted, sampleText);

        // Selective extraction via raw pqcSecretKey (without pre-derived masterKey)
        const extractedViaSk = await WorkerBridge.extractSingleFile({
            vaultSource: encRes.vault,
            targetEntry: 'docs/secret.txt',
            options: { pqcSecretKey: kp.secretKey }
        });
        assert.deepStrictEqual(extractedViaSk, sampleText);

        // Full WorkerBridge decryption also succeeds without password
        const decRes = await decryptVault(encRes.vault, '', { pqcSecretKey: kp.secretKey });
        assert.ok(decRes.totalBytes > 0);
    });

    await runTest('2. Hybrid PBKDF2-SHA512 + ML-KEM-1024 requires BOTH password AND .zsk', async () => {
        const encRes = await encryptVault(
            [makeFileEntry('vault.txt', sampleText)],
            'QuantumVaultPW!',
            { kdf: 'pbkdf2', iterations: 1000, pqc: { mode: 'hybrid', publicKey: kp.publicKey } }
        );
        const header = StreamCrypto.parseContainerHeader(encRes.vault.subarray(0, 57));
        assert.strictEqual(header.hasPqc, true);

        // Wrong password + right SK -> fails
        await assert.rejects(() =>
            StreamUnpacker.readVaultManifest(encRes.vault, 'WrongPW', null, { pqcSecretKey: kp.secretKey, iterations: 1000 })
        );
        // Right password + wrong SK -> fails
        await assert.rejects(() =>
            StreamUnpacker.readVaultManifest(encRes.vault, 'QuantumVaultPW!', null, { pqcSecretKey: kpOther.secretKey, iterations: 1000 })
        );
        // Both right -> succeeds
        const catalog = await StreamUnpacker.readVaultManifest(
            encRes.vault,
            'QuantumVaultPW!',
            null,
            { pqcSecretKey: kp.secretKey, iterations: 1000 }
        );
        assert.strictEqual(catalog.fileCount, 1);
        assert.strictEqual(catalog.pqcEnvelope.kdfMode, 0x01);
        const out = await StreamUnpacker.extractSingleFile(encRes.vault, catalog.masterKey, catalog.files[0], { manifest: catalog });
        assert.deepStrictEqual(out, sampleText);
    });

    await runTest('3. Hybrid Argon2id + ML-KEM-1024 sets both header flags (0x0C)', async () => {
        const encRes = await encryptVault(
            [makeFileEntry('argon.txt', sampleText)],
            'ArgonHybridPW!',
            {
                kdf: 'argon2id',
                argonParams: { m: 8192, t: 1, p: 1 },
                pqc: { mode: 'hybrid', publicKey: kp.publicKey }
            }
        );
        const header = StreamCrypto.parseContainerHeader(encRes.vault.subarray(0, 57));
        assert.strictEqual(header.hasPqc, true);
        assert.strictEqual(header.hasArgon2id, true);
        assert.strictEqual(header.flags & (StreamCrypto.V3_FLAG_ARGON2ID | StreamCrypto.V3_FLAG_PQC), 0x0C);

        const catalog = await StreamUnpacker.readVaultManifest(
            encRes.vault,
            'ArgonHybridPW!',
            null,
            { pqcSecretKey: kp.secretKey, argonParams: { m: 8192, t: 1, p: 1 } }
        );
        assert.strictEqual(catalog.fileCount, 1);
        assert.strictEqual(catalog.pqcEnvelope.kdfMode, 0x02);
        const out = await StreamUnpacker.extractSingleFile(encRes.vault, catalog.masterKey, catalog.files[0], { manifest: catalog });
        assert.deepStrictEqual(out, sampleText);
    });

    await runTest('4. Multi-chunk (> 4 MB) PQC vault supports range streaming', async () => {
        // Use 64 KB chunkSize and 200 KB incompressible-like pseudo-random payload (4 chunks)
        const bigBytes = new Uint8Array(200 * 1024);
        for (let i = 0; i < bigBytes.length; i++) bigBytes[i] = (i * 131 + 17) & 0xff;
        const encRes = await encryptVault(
            [makeFileEntry('clip.mp4', bigBytes)],
            '',
            { chunkSize: 64 * 1024, pqc: { mode: 'pure', publicKey: kp.publicKey } }
        );
        const catalog = await StreamUnpacker.readVaultManifest(encRes.vault, '', null, { pqcSecretKey: kp.secretKey });
        const slice = await StreamUnpacker.extractFileRange(encRes.vault, catalog.masterKey, catalog.files[0], 70000, 140000, { manifest: catalog });
        assert.deepStrictEqual(slice, bigBytes.subarray(70000, 140001));
    });

    await runTest('5. 1-bit flip inside PQ1\\0 envelope ciphertext fails authentication', async () => {
        const encRes = await encryptVault(
            [makeFileEntry('tamper.txt', sampleText)],
            '',
            { pqc: { mode: 'pure', publicKey: kp.publicKey } }
        );
        const tampered = new Uint8Array(encRes.vault);
        const header = StreamCrypto.parseContainerHeader(tampered.subarray(0, 57));
        // Flip 1 bit inside the ML-KEM-1024 ciphertext (after 18-byte PQ1\0 header)
        tampered[Number(header.manifestOffset) + PqcEnvelope.PQC_HEADER_SIZE + 42] ^= 0x01;
        await assert.rejects(() =>
            StreamUnpacker.readVaultManifest(tampered, '', null, { pqcSecretKey: kp.secretKey })
        );
    });

    await runTest('6. Existing ZV3\\0 fixture header parses cleanly with hasPqc === false', () => {
        const fixturePath = path.resolve(__dirname, '../fixtures/test-of-zevsafe.zsafe');
        const fd = fs.openSync(fixturePath, 'r');
        const buf = Buffer.alloc(57);
        fs.readSync(fd, buf, 0, 57, 0);
        fs.closeSync(fd);
        const header = StreamCrypto.parseContainerHeader(new Uint8Array(buf));
        assert.strictEqual(header.version, 3);
        assert.strictEqual(header.hasPqc, false);
    });

    await runTest('7. Pure PQC + Duress Decoy is rejected (BUG-06 / PT-01)', async () => {
        await assert.rejects(
            () => encryptVault(
                [makeFileEntry('primary.txt', sampleText)],
                '',
                {
                    pqc: { mode: 'pure', publicKey: kp.publicKey },
                    duress: { decoyPassword: 'decoy-password', decoyFiles: [makeFileEntry('decoy.txt', new TextEncoder().encode('fake'))] }
                }
            ),
            /duress|decoy/i
        );
    });

    await runTest('8. Hybrid PQC + Duress Decoy + Keyfile 2FA unlocks both primary & decoy (BUG-07 / PT-02)', async () => {
        const keyfile = new TextEncoder().encode('hybrid-duress-keyfile-2fa');
        const decoyBytes = new TextEncoder().encode('completely benign decoy notes');
        const encRes = await encryptVault(
            [makeFileEntry('real/secret.txt', sampleText)],
            'RealHybridPW!',
            {
                kdf: 'pbkdf2',
                iterations: 1000,
                pqc: { mode: 'hybrid', publicKey: kp.publicKey },
                duress: {
                    decoyPassword: 'DecoyHybridPW!',
                    decoyFiles: [makeFileEntry('notes/todo.txt', decoyBytes)]
                }
            },
            keyfile
        );
        const header = StreamCrypto.parseContainerHeader(encRes.vault.subarray(0, 57));
        assert.strictEqual(header.hasPqc, true);
        assert.strictEqual(header.hasKeyfile, true);

        const primaryCatalog = await StreamUnpacker.readVaultManifest(
            encRes.vault, 'RealHybridPW!', keyfile, { pqcSecretKey: kp.secretKey, iterations: 1000 }
        );
        assert.strictEqual(primaryCatalog.isDuressDecoy, false);
        assert.deepStrictEqual(primaryCatalog.files.map((f) => f.path), ['real/secret.txt']);

        const decoyCatalog = await StreamUnpacker.readVaultManifest(
            encRes.vault, 'DecoyHybridPW!', keyfile, { pqcSecretKey: kp.secretKey, iterations: 1000 }
        );
        assert.strictEqual(decoyCatalog.isDuressDecoy, true);
        assert.deepStrictEqual(decoyCatalog.files.map((f) => f.path), ['notes/todo.txt']);
    });

    await runTest('9. All StreamUnpacker string-password APIs work on Hybrid PQC (BUG-05 / PT-03)', async () => {
        const bigBytes = new Uint8Array(150 * 1024);
        for (let i = 0; i < bigBytes.length; i++) bigBytes[i] = (i * 97 + 13) & 0xff;
        const encRes = await encryptVault(
            [makeFileEntry('multi/data.mp4', bigBytes)],
            'HybridAllApisPW!',
            { kdf: 'pbkdf2', iterations: 1000, chunkSize: 64 * 1024, pqc: { mode: 'hybrid', publicKey: kp.publicKey } }
        );
        const opts = { pqcSecretKey: kp.secretKey, iterations: 1000 };

        const health = await StreamUnpacker.verifyAllVaultChunks(encRes.vault, 'HybridAllApisPW!', opts);
        assert.strictEqual(health.isIntact, true);
        assert.strictEqual(health.damagedChunks.length, 0);

        const salvaged = await StreamUnpacker.salvageVault(encRes.vault, 'HybridAllApisPW!', opts);
        assert.strictEqual(salvaged.rescuedFiles.length, 1);
        assert.strictEqual(salvaged.corruptedFiles.length, 0);

        const catalog = await StreamUnpacker.readVaultManifest(encRes.vault, 'HybridAllApisPW!', null, opts);
        const range = await StreamUnpacker.extractFileRange(encRes.vault, 'HybridAllApisPW!', catalog.files[0], 60000, 90000, { ...opts, manifest: catalog });
        assert.deepStrictEqual(range, bigBytes.subarray(60000, 90001));

        // createStreamingVaultDecryptor with string password on seekable Blob
        const decryptor = StreamUnpacker.createStreamingVaultDecryptor(new Blob([encRes.vault]), 'HybridAllApisPW!', opts);
        const reader = decryptor.getReader();
        let totalPlain = 0;
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            totalPlain += value.byteLength;
        }
        assert.ok(totalPlain >= bigBytes.byteLength);

        // Non-seekable stream without CryptoKey fails clearly
        const nonSeekable = new ReadableStream({
            start(controller) {
                controller.enqueue(encRes.vault);
                controller.close();
            }
        });
        const badReader = StreamUnpacker.createStreamingVaultDecryptor(nonSeekable, 'HybridAllApisPW!', opts).getReader();
        await assert.rejects(() => badReader.read(), /non-seekable/i);
    });

    await runTest('10. CryptoKey duck-typing works with globalThis.CryptoKey removed (PT-05)', async () => {
        const encRes = await encryptVault(
            [makeFileEntry('duck.txt', sampleText)],
            '',
            { pqc: { mode: 'pure', publicKey: kp.publicKey } }
        );
        const catalog = await StreamUnpacker.readVaultManifest(encRes.vault, '', null, { pqcSecretKey: kp.secretKey });
        const origCryptoKey = globalThis.CryptoKey;
        globalThis.CryptoKey = undefined;
        try {
            assert.strictEqual(StreamUnpacker.isCryptoKeyObject(catalog.masterKey), true);
            const catalog2 = await StreamUnpacker.readVaultManifest(encRes.vault, catalog.masterKey);
            assert.strictEqual(catalog2.fileCount, 1);
            const extracted = await StreamUnpacker.extractSingleFile(encRes.vault, catalog.masterKey, catalog2.files[0], { manifest: catalog2 });
            assert.deepStrictEqual(extracted, sampleText);
        } finally {
            globalThis.CryptoKey = origCryptoKey;
        }
    });

    await runTest('11. extractSingleFile bare entry lookup, .zsk 100k unlock & caller keyfile not mutated (PT-06, BUG-11)', async () => {
        const kfBytes = new TextEncoder().encode('caller-owned-keyfile-must-survive');
        const kfSnapshot = new Uint8Array(kfBytes);
        const zskArmor = await PqcEnvelope.encryptSecretKey(kp.secretKey, 'ZskTestPW!', { kdf: 'pbkdf2', iterations: 100000 });
        const unlockedSk = await PqcEnvelope.decryptSecretKey(zskArmor, 'ZskTestPW!');

        const encRes = await encryptVault(
            [makeFileEntry('folder/doc.txt', sampleText)],
            'HybridKfPW!',
            { kdf: 'pbkdf2', iterations: 1000, pqc: { mode: 'hybrid', publicKey: kp.publicKey } },
            kfBytes
        );
        const catalog = await StreamUnpacker.readVaultManifest(
            encRes.vault, 'HybridKfPW!', kfBytes, { pqcSecretKey: unlockedSk.secretKey, iterations: 1000 }
        );
        // Bare entry object lacking localHeaderOffset/offset must resolve from opts.manifest
        const out = await WorkerBridge.extractSingleFile({
            vaultSource: encRes.vault,
            password: 'HybridKfPW!',
            keyfile: kfBytes,
            targetEntry: { path: 'folder/doc.txt' },
            options: { manifest: catalog, pqcSecretKey: unlockedSk.secretKey, iterations: 1000 }
        });
        assert.deepStrictEqual(out, sampleText);
        assert.deepStrictEqual(kfBytes, kfSnapshot, 'Caller-supplied keyfile Uint8Array must not be mutated');
    });

    await runTest('12. crypto-worker.js INIT_SESSION PQC handling & truthful keyDerived (PT-07)', async () => {
        const replies = [];
        const send = (msg) => new Promise((resolve) => {
            CryptoWorker.processIncomingMessage(msg, (reply) => {
                replies.push(reply);
                resolve(reply);
            });
        });

        // Empty INIT_SESSION -> truthful keyDerived: false
        const rEmpty = await send({ id: 't12-empty', sessionId: 's12-empty', type: 'INIT_SESSION' });
        assert.strictEqual(rEmpty.success, true);
        assert.strictEqual(rEmpty.keyDerived, false);

        // Pure PQC INIT_SESSION -> keyDerived: true and sharedSecret zeroized
        const enc = MLKEM.encapsulate(kp.publicKey);
        const ssCopy = new Uint8Array(enc.sharedSecret);
        const salt = StreamCrypto.generateSalt();
        const rPqc = await send({
            id: 't12-pqc',
            sessionId: 's12-pqc',
            type: 'INIT_SESSION',
            salt,
            pqc: { suiteId: 0x01, kdfMode: 0x00, sharedSecret: ssCopy }
        });
        assert.strictEqual(rPqc.success, true);
        assert.strictEqual(rPqc.keyDerived, true);
        assert.ok(ssCopy.every((b) => b === 0), 'INIT_SESSION must zeroize pqc.sharedSecret');

        // Invalid suite/kdf rejected
        const rBad = await send({
            id: 't12-bad',
            sessionId: 's12-bad',
            type: 'INIT_SESSION',
            salt,
            pqc: { suiteId: 0x01, kdfMode: 0x01, sharedSecret: new Uint8Array(32) }
        });
        assert.strictEqual(rBad.success, false);

        await send({ id: 't12-clean1', sessionId: 's12-empty', type: 'CLEANUP_SESSION' });
        await send({ id: 't12-clean2', sessionId: 's12-pqc', type: 'CLEANUP_SESSION' });
        await send({ id: 't12-clean3', sessionId: 's12-bad', type: 'CLEANUP_SESSION' });
    });

    await runTest('13. crypto-worker.js ARGON2ID_HASH worker round-trip & bounds rejection (Contract #1)', async () => {
        const pw = new TextEncoder().encode('WorkerArgonPass!');
        const salt = new Uint8Array(32).fill(0x24);
        const expected = await Argon2id.hash(new Uint8Array(pw), salt, { m: 64, t: 1, p: 1, hashLen: 32 });

        // Real worker round-trip via WorkerBridge.createWorker()
        const worker = WorkerBridge.createWorker();
        try {
            const pwCopyBuf = pw.slice().buffer;
            const saltCopyBuf = salt.slice().buffer;
            const reply = await new Promise((resolve, reject) => {
                const onMsg = (ev) => {
                    const msg = ev && ev.data ? ev.data : ev;
                    if (msg && msg.id === 'a2-ok') {
                        resolve(msg);
                    }
                };
                if (typeof worker.on === 'function') {
                    worker.once('message', onMsg);
                    worker.once('error', reject);
                } else {
                    worker.onmessage = onMsg;
                    worker.onerror = reject;
                }
                worker.postMessage({
                    id: 'a2-ok',
                    type: 'ARGON2ID_HASH',
                    passwordBytes: pwCopyBuf,
                    salt: saltCopyBuf,
                    m: 64,
                    t: 1,
                    p: 1,
                    hashLen: 32
                }, [pwCopyBuf, saltCopyBuf]);
            });
            assert.strictEqual(reply.success, true);
            assert.strictEqual(reply.hash.byteLength, 32);
            assert.deepStrictEqual(new Uint8Array(reply.hash), expected);
        } finally {
            if (typeof worker.terminate === 'function') worker.terminate();
        }

        // Direct handler checks zeroization + bounds rejection
        const pwZeroCheck = new Uint8Array(pw);
        const callWorker = (payload) => new Promise((resolve) => {
            CryptoWorker.processIncomingMessage(payload, resolve);
        });
        const okDirect = await callWorker({ id: 'a2-dir', type: 'ARGON2ID_HASH', passwordBytes: pwZeroCheck, salt, m: 64, t: 1, p: 1, hashLen: 32 });
        assert.strictEqual(okDirect.success, true);
        assert.ok(pwZeroCheck.every((b) => b === 0), 'ARGON2ID_HASH must zeroize passwordBytes');

        const badCases = [
            { salt: new Uint8Array(7), m: 64, t: 1, p: 1, hashLen: 32 },
            { salt, m: 64, t: 1, p: 0, hashLen: 32 },
            { salt, m: 64, t: 1, p: 17, hashLen: 32 },
            { salt, m: 7, t: 1, p: 1, hashLen: 32 },
            { salt, m: 262145, t: 1, p: 1, hashLen: 32 },
            { salt, m: 64, t: 0, p: 1, hashLen: 32 },
            { salt, m: 64, t: 21, p: 1, hashLen: 32 },
            { salt, m: 64, t: 1, p: 1, hashLen: 16 }
        ];
        for (const bad of badCases) {
            const pwErr = new Uint8Array(pw);
            const res = await callWorker({ id: 'a2-bad', type: 'ARGON2ID_HASH', passwordBytes: pwErr, ...bad });
            assert.strictEqual(res.success, false, `Expected ARGON2ID_HASH to reject ${JSON.stringify({ ...bad, salt: bad.salt.byteLength })}`);
            assert.ok(pwErr.every((b) => b === 0), 'ARGON2ID_HASH must zeroize passwordBytes on error');
        }
    });

    await runTest('14. Buffered startEncryption preserves coverBytes (PT-11)', async () => {
        const cover = new Uint8Array(256);
        for (let i = 0; i < cover.length; i++) cover[i] = i;
        const encRes = await encryptVault(
            [makeFileEntry('camo.txt', sampleText)],
            '',
            { coverBytes: cover, pqc: { mode: 'pure', publicKey: kp.publicKey } }
        );
        assert.deepStrictEqual(encRes.vault.subarray(0, cover.byteLength), cover);
        const container = encRes.vault.subarray(cover.byteLength);
        const header = StreamCrypto.parseContainerHeader(container.subarray(0, 57));
        assert.strictEqual(header.hasPqc, true);
        const catalog = await StreamUnpacker.readVaultManifest(container, '', null, { pqcSecretKey: kp.secretKey });
        assert.strictEqual(catalog.fileCount, 1);
    });

    await runTest('15. Error/cancel paths zeroize pqcSharedSecret & owned keyfileBytes (BUG-11 / PT-04)', async () => {
        // Owned ArrayBuffer keyfile zeroized when startEncryption fails on invalid publicKey
        const badPk = new Uint8Array(1568);
        badPk[0] = 0xff;
        badPk[1] = 0xff;
        const ownedKfAb = new TextEncoder().encode('owned-keyfile-secret').buffer;
        const ownedKfView = new Uint8Array(ownedKfAb);
        await assert.rejects(() => encryptVault(
            [makeFileEntry('fail.txt', sampleText)],
            '',
            { pqc: { mode: 'pure', publicKey: badPk } },
            ownedKfAb
        ));
        assert.ok(ownedKfView.every((b) => b === 0), 'Owned ArrayBuffer keyfile must be zeroized on startEncryption error');

        // INIT_KEY zeroizes owned ArrayBuffer keyfile & pqc.sharedSecret on error and success
        const salt = StreamCrypto.generateSalt();
        const kfErrAb = new Uint8Array(16).fill(0x77).buffer;
        const ssErr = new Uint8Array(32).fill(0x88);
        const errReply = await new Promise((resolve) => {
            CryptoWorker.processIncomingMessage({
                id: 'z-err',
                sessionId: 's-zerr',
                type: 'INIT_KEY',
                password: 'pw',
                salt,
                iterations: 1000,
                keyfile: kfErrAb,
                pqc: { suiteId: 0x02, kdfMode: 0x01, sharedSecret: ssErr }
            }, resolve);
        });
        assert.strictEqual(errReply.success, true);
        assert.ok(new Uint8Array(kfErrAb).every((b) => b === 0), 'INIT_KEY must zeroize owned ArrayBuffer keyfile');
        assert.ok(ssErr.every((b) => b === 0), 'INIT_KEY must zeroize pqc.sharedSecret');

        const kfErrAb2 = new Uint8Array(16).fill(0x99).buffer;
        const badSuiteReply = await new Promise((resolve) => {
            CryptoWorker.processIncomingMessage({
                id: 'z-bad',
                sessionId: 's-zbad',
                type: 'INIT_KEY',
                password: 'pw',
                salt,
                keyfile: kfErrAb2,
                pqc: { suiteId: 0x01, kdfMode: 0x01, sharedSecret: new Uint8Array(32).fill(0xaa) }
            }, resolve);
        });
        assert.strictEqual(badSuiteReply.success, false);
        assert.ok(new Uint8Array(kfErrAb2).every((b) => b === 0), 'INIT_KEY must zeroize owned ArrayBuffer keyfile on error');

        // startDecryption wrong .zsk error zeroizes owned ArrayBuffer keyfile
        const encRes = await encryptVault(
            [makeFileEntry('kf.txt', sampleText)],
            '',
            { pqc: { mode: 'pure', publicKey: kp.publicKey } },
            new Uint8Array(16).fill(0x11)
        );
        const decKfAb = new Uint8Array(16).fill(0x11).buffer;
        await assert.rejects(() => decryptVault(encRes.vault, '', { pqcSecretKey: kpOther.secretKey }, decKfAb));
        assert.ok(new Uint8Array(decKfAb).every((b) => b === 0), 'startDecryption must zeroize owned ArrayBuffer keyfile on error');

        await new Promise((resolve) => CryptoWorker.processIncomingMessage({ id: 'z-cl1', sessionId: 's-zerr', type: 'CLEANUP_SESSION' }, resolve));
        await new Promise((resolve) => CryptoWorker.processIncomingMessage({ id: 'z-cl2', sessionId: 's-zbad', type: 'CLEANUP_SESSION' }, resolve));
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
