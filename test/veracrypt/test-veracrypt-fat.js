/**
 * ZevSafe VeraCrypt — FAT / exFAT & Container Volume Regression Suite
 * (test/veracrypt/test-veracrypt-fat.js)
 *
 * Tests:
 * 1. Offline vendored fatfs-wasm (FAT12/FAT16/FAT32/exFAT detection, formatting, mount, LFN, truncation, path sanitization)
 * 2. Full VeraCrypt container lifecycle: create -> add files (incl. long filename & subfolder) -> save -> reopen -> list -> read byte-exact -> delete -> save -> reopen
 * 3. Backup header fallback when primary header is corrupted
 * 4. NTFS detection fallback returning isBrowsable=false and valid exportDecryptedImage()
 * 5. Wrong password / keyfile / PIM error mentioning out-of-scope algorithms
 * 6. lock() buffer zeroization & post-lock guard errors
 * 7. Default 500,000-round PBKDF2 round-trip and PIM + keyfile round-trip
 * 8. XTS data-unit 256 (dataOffset / 512) compatibility & distinct primary/backup salts
 * 9. Hygiene check: zero external URLs / inline style= / on*= in owned files
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const Fat = require(path.join(ROOT, 'js/veracrypt/fat-volume.js'));
const Volume = require(path.join(ROOT, 'js/veracrypt/volume.js'));
const XTS = require(path.join(ROOT, 'js/veracrypt/xts.js'));
const Header = require(path.join(ROOT, 'js/veracrypt/header.js'));
const PBKDF2 = require(path.join(ROOT, 'js/veracrypt/pbkdf2.js'));
const Keyfiles = require(path.join(ROOT, 'js/veracrypt/keyfiles.js'));

let passed = 0;
let total = 0;

async function test(name, fn) {
    total++;
    try {
        await fn();
        console.log('  [PASS] ' + name);
        passed++;
    } catch (err) {
        console.error('  [FAIL] ' + name);
        console.error('         ' + (err && err.stack ? err.stack : err));
        throw err;
    }
}

function sameBytes(a, b) {
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function buildSyntheticNtfsImage(sizeBytes) {
    const img = new Uint8Array(sizeBytes);
    img.fill(0xA5);
    // Standard NTFS VBR header
    img[0] = 0xEB; img[1] = 0x52; img[2] = 0x90;
    img.set(new TextEncoder().encode('NTFS    '), 3);
    const dv = new DataView(img.buffer);
    dv.setUint16(11, 512, true); // bytes per sector
    img[13] = 8; // sectors per cluster
    img[21] = 0xF8; // media descriptor
    img[510] = 0x55; img[511] = 0xAA;
    // Put a deterministic marker deeper inside the image
    const marker = new TextEncoder().encode('NTFS-RAW-IMAGE-MARKER-2026');
    img.set(marker, 4096);
    return img;
}

async function buildRawContainerWithPlainData(plainData, password, pim) {
    const sizeBytes = plainData.byteLength + 262144;
    const container = new Uint8Array(sizeBytes);
    crypto.randomFillSync(container);

    const primarySalt = crypto.randomBytes(64);
    const backupSalt = crypto.randomBytes(64);
    const masterKeyArea = crypto.randomBytes(256);
    const masterKey = masterKeyArea.subarray(0, 64);

    const pwBytes = new TextEncoder().encode(password);
    const primaryKeys = await PBKDF2.deriveHeaderKeys(pwBytes, new Uint8Array(primarySalt), pim);
    const backupKeys = await PBKDF2.deriveHeaderKeys(pwBytes, new Uint8Array(backupSalt), pim);

    const pHdr = Header.buildHeader({
        salt64: new Uint8Array(primarySalt),
        masterKeyArea256: new Uint8Array(masterKeyArea),
        volumeSize: plainData.byteLength,
        dataOffset: 131072,
        dataLength: plainData.byteLength,
        headerKeys64: primaryKeys
    });
    const bHdr = Header.buildHeader({
        salt64: new Uint8Array(backupSalt),
        masterKeyArea256: new Uint8Array(masterKeyArea),
        volumeSize: plainData.byteLength,
        dataOffset: 131072,
        dataLength: plainData.byteLength,
        headerKeys64: backupKeys
    });

    container.set(pHdr.encrypted, 0);
    container.set(bHdr.encrypted, sizeBytes - 131072);

    const encryptedData = XTS.encryptSectors(new Uint8Array(masterKey), plainData, 256);
    container.set(encryptedData, 131072);
    return container;
}

async function main() {
    console.log('===============================================================');
    console.log('  ZevSafe VeraCrypt — FAT / exFAT & Volume Regression Suite    ');
    console.log('===============================================================\n');

    console.log('--- 1. Filesystem Detection, Formatting & Path Sanitization ---');

    await test('1.1: detectFilesystem identifies FAT12, FAT16, FAT32, exFAT, NTFS, unknown', async () => {
        const fat12Img = await Fat.format(1 * 1024 * 1024, 'auto', 'TINY');
        assert.strictEqual(Fat.detectFilesystem(fat12Img), 'fat12');

        const fat16Img = await Fat.format(16 * 1024 * 1024, 'fat16', 'MIDVOL');
        assert.strictEqual(Fat.detectFilesystem(fat16Img), 'fat16');

        const fat32Img = await Fat.format(34 * 1024 * 1024, 'auto', 'BIGVOL');
        assert.strictEqual(Fat.detectFilesystem(fat32Img), 'fat32');

        const exfatImg = await Fat.format(4 * 1024 * 1024, 'exfat', 'EXVOL');
        assert.strictEqual(Fat.detectFilesystem(exfatImg), 'exfat');

        const ntfsImg = buildSyntheticNtfsImage(65536);
        assert.strictEqual(Fat.detectFilesystem(ntfsImg), 'ntfs');

        assert.strictEqual(Fat.detectFilesystem(new Uint8Array(128)), 'unknown');
        assert.strictEqual(Fat.detectFilesystem(new Uint8Array(1024)), 'unknown');
    });

    await test('1.2: detectFilesystem detects FAT16 inside MBR partition table', async () => {
        const inner = await Fat.format(16 * 1024 * 1024, 'fat16', 'PART');
        const mbrDisk = new Uint8Array(inner.byteLength + 512 * 64);
        const dv = new DataView(mbrDisk.buffer);
        // MBR partition 1: type 0x06 (FAT16), LBA start 64, size in sectors
        mbrDisk[446] = 0x80;
        mbrDisk[446 + 4] = 0x06;
        dv.setUint32(446 + 8, 64, true);
        dv.setUint32(446 + 12, inner.byteLength / 512, true);
        mbrDisk[510] = 0x55;
        mbrDisk[511] = 0xAA;
        mbrDisk.set(inner, 64 * 512);
        assert.strictEqual(Fat.detectFilesystem(mbrDisk), 'fat16');
    });

    await test('1.3: format validates FatFs size minimums with clear errors', async () => {
        await assert.rejects(
            () => Fat.format(4 * 1024 * 1024, 'fat32', ''),
            /FAT32 requires at least 33 MB/i
        );
        await assert.rejects(
            () => Fat.format(1 * 1024 * 1024, 'exfat', ''),
            /exFAT requires at least 2 MB/i
        );
        await assert.rejects(
            () => Fat.format(64 * 1024, 'fat16', ''),
            /at least 256 KB/i
        );
        await assert.rejects(
            () => Fat.format(1000, 'auto', ''),
            /multiple of 512/i
        );
    });

    await test('1.4: sanitizePath rejects traversal, null bytes, control chars, drive prefixes, invalid FAT chars', () => {
        assert.strictEqual(Fat.sanitizePath('/', true), '/');
        assert.strictEqual(Fat.sanitizePath('', true), '/');
        assert.strictEqual(Fat.sanitizePath('docs\\my file (1).txt', false), '/docs/my file (1).txt');
        assert.throws(() => Fat.sanitizePath('../secret.txt', false), /traversal/i);
        assert.throws(() => Fat.sanitizePath('/a/b/../../c', false), /traversal/i);
        assert.throws(() => Fat.sanitizePath('/a/./b', false), /traversal/i);
        assert.throws(() => Fat.sanitizePath('/bad\x00file.txt', false), /control character/i);
        assert.throws(() => Fat.sanitizePath('/bad\nfile.txt', false), /control character/i);
        assert.throws(() => Fat.sanitizePath('C:/windows/system32', false), /drive prefix/i);
        assert.throws(() => Fat.sanitizePath('/bad*name?.txt', false), /disallowed FAT/i);
        assert.throws(() => Fat.sanitizePath('/trailing ', false), /space or dot/i);
    });

    await test('1.5: addFile truncates when overwriting larger file with shorter content', async () => {
        const img = await Fat.format(2 * 1024 * 1024, 'auto', 'TRUNC');
        const vol = await Fat.open(img);
        try {
            const big = new Uint8Array(4096).fill(0x41);
            const small = new TextEncoder().encode('tiny!');
            vol.addFile('/data.bin', big);
            assert.strictEqual(vol.readFile('/data.bin').byteLength, 4096);
            vol.addFile('/data.bin', small);
            const readBack = vol.readFile('/data.bin');
            assert.ok(sameBytes(readBack, small), 'Overwritten file must truncate to new length');
        } finally {
            vol.close();
        }
    });

    console.log('\n--- 2. Full VeraCrypt Container Lifecycle ---');

    await test('2.1: create -> add files (long name & subfolder) -> save -> reopen -> list -> read byte-exact -> delete -> save -> reopen', async () => {
        const sizeBytes = 2 * 1024 * 1024; // 2 MB container (1.75 MB data area)
        const password = 'ZevSafe-Test-Password-🔐';
        const pim = 1; // 16,000 PBKDF2 rounds for fast regression test

        const session = await Volume.createVolume({
            sizeBytes,
            password,
            pim,
            fsType: 'auto',
            label: 'VAULT1'
        });

        assert.strictEqual(session.isBrowsable, true);
        assert.strictEqual(session.usedBackupHeader, false);
        assert.strictEqual(session.isDirty, false);
        assert.strictEqual(session.dataLength, sizeBytes - 262144);
        assert.strictEqual(session.volumeSize, sizeBytes - 262144);

        const longName = 'Confidential Project Report (Final Revision 2026) — αβγ.txt';
        const longPayload = new TextEncoder().encode('Line 1: VeraCrypt XTS-AES-256\nLine 2: Exact byte integrity!\n');
        const binPayload = new Uint8Array(crypto.randomBytes(65537)); // > 64KB multi-cluster binary

        session.mkdir('/Archive');
        session.mkdir('/Archive/2026');
        session.addFile('/' + longName, longPayload);
        session.addFile('/Archive/2026/random-blob.bin', binPayload);
        assert.strictEqual(session.isDirty, true);

        const savedHc = await session.save();
        assert.strictEqual(savedHc.byteLength, sizeBytes);
        assert.strictEqual(session.isDirty, false);

        // Verify distinct primary and backup salts on disk
        const primarySalt = savedHc.subarray(0, 64);
        const backupSalt = savedHc.subarray(sizeBytes - 131072, sizeBytes - 131072 + 64);
        assert.strictEqual(sameBytes(primarySalt, backupSalt), false, 'Primary and backup salts must be distinct');

        // Verify XTS data-unit numbering matches VeraCrypt v2/v5 (dataOffset / 512 = 256)
        const plainFromXts = XTS.decryptSectors(
            session.header.masterKey,
            savedHc.subarray(131072, sizeBytes - 131072),
            256
        );
        assert.strictEqual(Fat.detectFilesystem(plainFromXts), session.fsType);
        plainFromXts.fill(0);

        session.lock();

        // Reopen saved container
        const reopened = await Volume.openVolume({
            fileBytes: savedHc,
            password,
            pim
        });

        assert.strictEqual(reopened.isBrowsable, true);
        assert.strictEqual(reopened.usedBackupHeader, false);
        assert.strictEqual(reopened.isDirty, false);

        const rootEntries = reopened.listFiles('/');
        assert.ok(rootEntries.some(e => e.name === 'Archive' && e.isDirectory));
        assert.ok(rootEntries.some(e => e.name === longName && !e.isDirectory));

        const subEntries = reopened.listFiles('/Archive/2026');
        assert.strictEqual(subEntries.length, 1);
        assert.strictEqual(subEntries[0].name, 'random-blob.bin');

        assert.ok(sameBytes(reopened.readFile('/' + longName), longPayload));
        assert.ok(sameBytes(reopened.readFile('/Archive/2026/random-blob.bin'), binPayload));

        // Delete long-named file, save, and reopen
        reopened.deleteFile('/' + longName);
        assert.strictEqual(reopened.isDirty, true);
        const savedHc2 = await reopened.save();
        assert.strictEqual(reopened.isDirty, false);
        reopened.lock();

        const reopened2 = await Volume.openVolume({
            fileBytes: savedHc2,
            password,
            pim
        });
        const rootEntries2 = reopened2.listFiles('/');
        assert.strictEqual(rootEntries2.some(e => e.name === longName), false);
        assert.ok(sameBytes(reopened2.readFile('/Archive/2026/random-blob.bin'), binPayload));
        reopened2.lock();
    });

    await test('2.2: exFAT container full round-trip', async () => {
        const sizeBytes = 4 * 1024 * 1024;
        const s = await Volume.createVolume({
            sizeBytes,
            password: 'exfat-password',
            pim: 1,
            fsType: 'exfat',
            label: 'EXFATVOL'
        });
        assert.strictEqual(s.fsType, 'exfat');
        const msg = new TextEncoder().encode('exFAT Unicode LFN payload: 日本語テスト');
        s.addFile('/exFAT Long Name — 日本語.txt', msg);
        const hc = await s.save();
        s.lock();

        const r = await Volume.openVolume({ fileBytes: hc, password: 'exfat-password', pim: 1 });
        assert.strictEqual(r.fsType, 'exfat');
        assert.ok(sameBytes(r.readFile('/exFAT Long Name — 日本語.txt'), msg));
        r.lock();
    });

    await test('2.3: backup header fallback unlocks container when primary header is corrupted', async () => {
        const s = await Volume.createVolume({
            sizeBytes: 2 * 1024 * 1024,
            password: 'backup-header-test',
            pim: 1,
            fsType: 'auto'
        });
        const payload = new TextEncoder().encode('Recovered via backup header!');
        s.addFile('/recovery.txt', payload);
        const hc = await s.save();
        s.lock();

        // Corrupt primary header bytes (salt + encrypted header body)
        const corrupted = new Uint8Array(hc);
        for (let i = 0; i < 512; i++) {
            corrupted[i] ^= 0xFF;
        }

        const reopened = await Volume.openVolume({
            fileBytes: corrupted,
            password: 'backup-header-test',
            pim: 1
        });
        assert.strictEqual(reopened.usedBackupHeader, true);
        assert.strictEqual(reopened.isBrowsable, true);
        assert.ok(sameBytes(reopened.readFile('/recovery.txt'), payload));
        reopened.lock();
    });

    await test('2.4: NTFS container unlocks cleanly with isBrowsable=false and exports exact plain image', async () => {
        const ntfsPlain = buildSyntheticNtfsImage(256 * 1024);
        const hc = await buildRawContainerWithPlainData(ntfsPlain, 'ntfs-pass', 1);

        const session = await Volume.openVolume({
            fileBytes: hc,
            password: 'ntfs-pass',
            pim: 1
        });
        assert.strictEqual(session.fsType, 'ntfs');
        assert.strictEqual(session.isBrowsable, false);
        assert.throws(() => session.listFiles('/'), /not browsable/i);

        const exported = session.exportDecryptedImage();
        assert.ok(sameBytes(exported, ntfsPlain), 'Exported decrypted image must match original NTFS bytes exactly');
        session.lock();

        // Exporting copy survives lock()
        assert.ok(sameBytes(exported, ntfsPlain));
    });

    await test('2.5: wrong password throws clear error mentioning out-of-scope algorithms', async () => {
        const s = await Volume.createVolume({
            sizeBytes: 1 * 1024 * 1024,
            password: 'correct-password',
            pim: 1,
            fsType: 'auto'
        });
        const hc = await s.save();
        s.lock();

        await assert.rejects(
            () => Volume.openVolume({ fileBytes: hc, password: 'wrong-password', pim: 1 }),
            (err) => {
                assert.match(err.message, /password/i);
                assert.match(err.message, /Argon2id/i);
                assert.match(err.message, /Whirlpool/i);
                assert.match(err.message, /Serpent/i);
                assert.match(err.message, /Twofish/i);
                assert.match(err.message, /hidden volumes/i);
                return true;
            }
        );
    });

    await test('2.6: keyfile + PIM round-trip and wrong keyfile rejection', async () => {
        const kf1 = new Uint8Array(crypto.randomBytes(2048));
        const kf2 = new Uint8Array(crypto.randomBytes(512));
        const s = await Volume.createVolume({
            sizeBytes: 1 * 1024 * 1024,
            password: 'pw-plus-keyfiles',
            keyfileBuffers: [kf1, kf2],
            pim: 2,
            fsType: 'auto'
        });
        const secret = new TextEncoder().encode('keyfile protected');
        s.addFile('/secret.txt', secret);
        const hc = await s.save();
        s.lock();

        // Missing keyfile fails
        await assert.rejects(() => Volume.openVolume({
            fileBytes: hc,
            password: 'pw-plus-keyfiles',
            pim: 2
        }));

        // Correct password + keyfiles + PIM succeeds
        const r = await Volume.openVolume({
            fileBytes: hc,
            password: 'pw-plus-keyfiles',
            keyfileBuffers: [kf1, kf2],
            pim: 2
        });
        assert.ok(sameBytes(r.readFile('/secret.txt'), secret));
        r.lock();
    });

    await test('2.7: default PBKDF2 (500,000 rounds, no PIM) create + open round-trip', async () => {
        const s = await Volume.createVolume({
            sizeBytes: 1 * 1024 * 1024,
            password: 'default-rounds-password',
            pim: null,
            fsType: 'auto'
        });
        const msg = new TextEncoder().encode('500k pbkdf2 ok');
        s.addFile('/default.txt', msg);
        const hc = await s.save();
        s.lock();

        const r = await Volume.openVolume({
            fileBytes: hc,
            password: 'default-rounds-password'
        });
        assert.ok(sameBytes(r.readFile('/default.txt'), msg));
        r.lock();
    });

    await test('2.8: lock() zeroizes key/salt buffers and blocks further operations', async () => {
        const s = await Volume.createVolume({
            sizeBytes: 1 * 1024 * 1024,
            password: 'wipe-test-password',
            pim: 1,
            fsType: 'auto'
        });
        const masterKeyRef = s.header.masterKey;
        const masterKeyAreaRef = s.header.masterKeyArea;
        const saltRef = s.header.salt;

        // Sanity check: non-zero before lock
        assert.ok(masterKeyRef.some(b => b !== 0));
        assert.ok(masterKeyAreaRef.some(b => b !== 0));
        assert.ok(saltRef.some(b => b !== 0));

        s.lock();
        // Idempotent second call
        s.lock();

        assert.ok(masterKeyRef.every(b => b === 0), 'masterKey must be zeroized on lock()');
        assert.ok(masterKeyAreaRef.every(b => b === 0), 'masterKeyArea must be zeroized on lock()');
        assert.ok(saltRef.every(b => b === 0), 'salt must be zeroized on lock()');
        assert.strictEqual(s.isDirty, false);
        assert.throws(() => s.listFiles('/'), /locked/i);
        assert.throws(() => s.readFile('/x'), /locked/i);
        assert.throws(() => s.addFile('/x', new Uint8Array([1])), /locked/i);
        assert.throws(() => s.exportDecryptedImage(), /locked/i);
        await assert.rejects(() => s.save(), /locked/i);
    });

    await test('2.9: container validation rejects undersized or misaligned containers', async () => {
        await assert.rejects(
            () => Volume.createVolume({ sizeBytes: 256 * 1024, password: 'x', pim: 1 }),
            /at least 512 KB/i
        );
        await assert.rejects(
            () => Volume.createVolume({ sizeBytes: 1024 * 1024 + 13, password: 'x', pim: 1 }),
            /multiple of 512/i
        );
        await assert.rejects(
            () => Volume.openVolume({ fileBytes: new Uint8Array(1024), password: 'x', pim: 1 }),
            /too small/i
        );
    });

    await test('2.10: security hardening — backup-header overlap rejection, unsupported-primary short-circuit, exFAT 15-char label, fatfs bounds/oversized stat', async () => {
        // 1. Reject header geometry overlapping backup header region
        const sizeBytes = 1 * 1024 * 1024;
        const container = new Uint8Array(sizeBytes);
        crypto.randomFillSync(container);
        const salt = new Uint8Array(crypto.randomBytes(64));
        const mka = new Uint8Array(crypto.randomBytes(256));
        const pwBytes = new TextEncoder().encode('geom-pw');
        const hKeys = await PBKDF2.deriveHeaderKeys(pwBytes, salt, 1);
        const overlapHdr = Header.buildHeader({
            salt64: salt,
            masterKeyArea256: mka,
            volumeSize: sizeBytes - 131072,
            dataOffset: 131072,
            dataLength: sizeBytes - 131072, // overlaps last 131072B backup header!
            headerKeys64: hKeys
        });
        container.set(overlapHdr.encrypted, 0);
        await assert.rejects(
            () => Volume.openVolume({ fileBytes: container, password: 'geom-pw', pim: 1 }),
            /Invalid VeraCrypt header geometry/i
        );

        // 2. Reject dataOffset < HEADER_REGION_SIZE (65536)
        const lowOffHdr = Header.buildHeader({
            salt64: salt,
            masterKeyArea256: mka,
            volumeSize: 262144,
            dataOffset: 4096, // overlaps primary header region!
            dataLength: 262144,
            headerKeys64: hKeys
        });
        container.set(lowOffHdr.encrypted, 0);
        await assert.rejects(
            () => Volume.openVolume({ fileBytes: container, password: 'geom-pw', pim: 1 }),
            /Invalid VeraCrypt header geometry/i
        );

        // 3. Short-circuit backup-header PBKDF2 when primary reports specific unsupported error (hidden volume)
        const hiddenHdrPlain = Header.buildHeader({
            salt64: salt,
            masterKeyArea256: mka,
            volumeSize: 262144,
            dataOffset: 131072,
            dataLength: 262144
        }).plaintext;
        // Set hiddenVolumeSize (offset 92..99 BE) = 4096 and recompute header CRC-32 (64..251)
        const dvH = new DataView(hiddenHdrPlain.buffer);
        dvH.setUint32(96, 4096, false);
        const newHeaderCrc = (Keyfiles.crc32Running(0xFFFFFFFF, hiddenHdrPlain.subarray(64, 252)) ^ 0xFFFFFFFF) >>> 0;
        dvH.setUint32(252, newHeaderCrc, false);
        const hiddenEnc = Header.encryptHeader(hiddenHdrPlain, salt, hKeys);
        container.set(hiddenEnc, 0);

        const origDerive = PBKDF2.deriveHeaderKeys;
        let deriveCalls = 0;
        PBKDF2.deriveHeaderKeys = async function () {
            deriveCalls++;
            return origDerive.apply(this, arguments);
        };
        try {
            await assert.rejects(
                () => Volume.openVolume({ fileBytes: container, password: 'geom-pw', pim: 1 }),
                /Hidden VeraCrypt/i
            );
            assert.strictEqual(deriveCalls, 1, 'Must short-circuit without deriving backup header key');
        } finally {
            PBKDF2.deriveHeaderKeys = origDerive;
        }

        // 4. exFAT allows up to 15-char label; FAT16 trims to 11
        assert.strictEqual(Fat.sanitizeLabel('EXFAT_15_CHARS!', 'exfat'), 'EXFAT_15_CHARS!');
        assert.strictEqual(Fat.sanitizeLabel('EXFAT_15_CHARS!', 'fat16'), 'EXFAT_15_CH');

        // 5. fatfs.js readFile rejects oversized stat & guards negative/OOB count
        const { FatFsDisk } = require(path.join(ROOT, 'js/veracrypt/vendor/fatfs.js'));
        const tinyDisk = await Fat.format(512 * 1024, 'auto', 'BOUNDS');
        const rawDisk = await FatFsDisk.create(tinyDisk, { exfat: true });
        rawDisk.mount('', 1);
        rawDisk.writeFile('a.txt', new Uint8Array([1, 2, 3, 4]));
        const origStat = rawDisk.stat.bind(rawDisk);
        rawDisk.stat = () => ({ size: tinyDisk.byteLength + 1024 });
        assert.throws(() => rawDisk.readFile('a.txt'), /exceeds safe limit/i);
        rawDisk.stat = origStat;
        assert.deepStrictEqual(rawDisk.readFile('a.txt'), new Uint8Array([1, 2, 3, 4]));
        rawDisk.unmount('');
        rawDisk.wipeMemory();
    });

    console.log('\n--- 3. Static Offline & Security Hygiene ---');

    await test('3.1: owned JS files have zero external URLs, zero inline style=, and zero on*= handlers', () => {
        const owned = [
            'js/veracrypt/vendor/fatfs.js',
            'js/veracrypt/fat-volume.js',
            'js/veracrypt/volume.js'
        ];
        for (const rel of owned) {
            const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
            assert.strictEqual(/https?:\/\//i.test(code), false, rel + ' must contain zero http(s):// URLs');
            assert.strictEqual(/style\s*=\s*["'][^"']+/.test(code), false, rel + ' must contain zero inline style= attributes');
            assert.strictEqual(/\bon[a-z]+\s*=\s*["']/i.test(code), false, rel + ' must contain zero inline on*= handlers');
        }
        assert.ok(fs.existsSync(path.join(ROOT, 'js/veracrypt/vendor/fatfs.wasm')), 'fatfs.wasm must exist');
    });

    console.log('\n===============================================================');
    console.log('  ALL ' + passed + '/' + total + ' VERACRYPT FAT & VOLUME TESTS PASSED (100%)');
    console.log('===============================================================');
}

main().catch((err) => {
    console.error('\nTEST SUITE FAILED:', err && err.message ? err.message : err);
    process.exit(1);
});
