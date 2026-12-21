/**
 * ZevSafe VeraCrypt — Pure-JS Read-Only NTFS Regression Suite
 * (test/veracrypt/test-veracrypt-ntfs.js)
 *
 * Tests:
 * 1. NTFS Boot Sector/BPB parsing (negative clustersPerFileRecord -10 => 1024B) + USA fixups
 * 2. Torn/corrupted USA fixup rejection & caller diskBytes immutability
 * 3. $VOLUME_NAME label, root metadata skipping ($MFT/$Volume/etc.)
 * 4. Win32 + DOS 8.3 dual $FILE_NAME deduplication (prefers Win32/POSIX long Unicode name)
 * 5. Resident file & empty file exact byte reads
 * 6. Non-resident multi-run file (negative LCN delta + sparse zero run + initializedSize zero tail)
 * 7. Subfolder + INDX block ($INDEX_ALLOCATION) B-tree walking with USA fixups
 * 8. $ATTRIBUTE_LIST extension record resolution (for split $DATA)
 * 9. Fragmented $MFT (multi-run record 0 with negative delta LCN)
 * 10. EFS-encrypted & LZNT1-compressed stream rejection + sparse-only allowed
 * 11. Path sanitization & case-insensitive lookup
 * 12. MBR-partitioned NTFS (type 0x07) support
 * 13. Full VeraCrypt .hc -> NTFS openVolume(), read-only guards, exportDecryptedImage(), lock() zeroization
 * 14. Static offline/CSP hygiene check
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const Ntfs = require(path.join(ROOT, 'js/veracrypt/ntfs-volume.js'));
const Volume = require(path.join(ROOT, 'js/veracrypt/volume.js'));
const XTS = require(path.join(ROOT, 'js/veracrypt/xts.js'));
const Header = require(path.join(ROOT, 'js/veracrypt/header.js'));
const PBKDF2 = require(path.join(ROOT, 'js/veracrypt/pbkdf2.js'));

const BPS = 512;
const SPC = 8;
const BPC = BPS * SPC; // 4096 bytes per cluster
const REC_SIZE = 1024;
const INDX_SIZE = 4096;
const TOTAL_CLUSTERS = 128; // 512 KB volume
const VOL_SIZE = TOTAL_CLUSTERS * BPC;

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

function u16le(val) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, val, true);
    return b;
}

function u32le(val) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, val, true);
    return b;
}

function u64le(val) {
    const big = BigInt(val);
    const b = new Uint8Array(8);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, Number(big & 0xFFFFFFFFn), true);
    dv.setUint32(4, Number((big >> 32n) & 0xFFFFFFFFn), true);
    return b;
}

function utf16le(str) {
    const out = new Uint8Array(str.length * 2);
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        out[i * 2] = code & 0xFF;
        out[i * 2 + 1] = (code >> 8) & 0xFF;
    }
    return out;
}

function concatBytes(parts) {
    let totalLen = 0;
    for (const p of parts) totalLen += p.byteLength;
    const out = new Uint8Array(totalLen);
    let off = 0;
    for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
    }
    return out;
}

function align8(n) {
    return (n + 7) & ~7;
}

function encodeSignedLE(val) {
    let big = BigInt(val);
    const bytes = [];
    while (true) {
        const byte = Number(big & 0xFFn);
        bytes.push(byte);
        big >>= 8n;
        const signSet = (byte & 0x80) !== 0;
        if ((big === 0n && !signSet) || (big === -1n && signSet)) {
            break;
        }
    }
    return Uint8Array.from(bytes);
}

function encodeUnsignedLE(val) {
    let big = BigInt(val);
    const bytes = [];
    do {
        bytes.push(Number(big & 0xFFn));
        big >>= 8n;
    } while (big > 0n);
    return Uint8Array.from(bytes);
}

/**
 * Encode run array [{ count, lcn|null }] into NTFS runlist bytes.
 */
function encodeRunlist(runs) {
    const parts = [];
    let prevLcn = 0;
    for (const r of runs) {
        const lenBytes = encodeUnsignedLE(r.count);
        if (r.lcn === null) {
            parts.push(Uint8Array.from([lenBytes.length]));
            parts.push(lenBytes);
        } else {
            const delta = r.lcn - prevLcn;
            const offBytes = encodeSignedLE(delta);
            const hdr = (offBytes.length << 4) | lenBytes.length;
            parts.push(Uint8Array.from([hdr]));
            parts.push(lenBytes);
            parts.push(offBytes);
            prevLcn = r.lcn;
        }
    }
    parts.push(Uint8Array.from([0]));
    return concatBytes(parts);
}

function buildResidentAttr(type, content, opts) {
    const o = opts || {};
    const nameBytes = o.name ? utf16le(o.name) : new Uint8Array(0);
    const nameLenChars = o.name ? o.name.length : 0;
    const nameOff = 24;
    const contentOff = align8(nameOff + nameBytes.byteLength);
    const totalLen = align8(contentOff + content.byteLength);
    const buf = new Uint8Array(totalLen);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0x00, type, true);
    dv.setUint32(0x04, totalLen, true);
    buf[0x08] = 0; // resident
    buf[0x09] = nameLenChars;
    dv.setUint16(0x0A, nameOff, true);
    dv.setUint16(0x0C, o.flags || 0, true);
    dv.setUint16(0x0E, o.attrId || 0, true);
    dv.setUint32(0x10, content.byteLength, true);
    dv.setUint16(0x14, contentOff, true);
    if (nameBytes.byteLength) buf.set(nameBytes, nameOff);
    buf.set(content, contentOff);
    return buf;
}

function buildNonResidentAttr(type, runlist, dataSize, opts) {
    const o = opts || {};
    const nameBytes = o.name ? utf16le(o.name) : new Uint8Array(0);
    const nameLenChars = o.name ? o.name.length : 0;
    const nameOff = 64;
    const runOff = align8(nameOff + nameBytes.byteLength);
    const totalLen = align8(runOff + runlist.byteLength);
    const buf = new Uint8Array(totalLen);
    const dv = new DataView(buf.buffer);
    const startVcn = o.startVcn || 0;
    const endVcn = o.endVcn !== undefined ? o.endVcn : (dataSize > 0 ? Math.ceil(dataSize / BPC) - 1 : 0);
    const allocSize = o.allocatedSize !== undefined ? o.allocatedSize : Math.ceil(dataSize / BPC) * BPC;
    const initSize = o.initializedSize !== undefined ? o.initializedSize : dataSize;

    dv.setUint32(0x00, type, true);
    dv.setUint32(0x04, totalLen, true);
    buf[0x08] = 1; // non-resident
    buf[0x09] = nameLenChars;
    dv.setUint16(0x0A, nameOff, true);
    dv.setUint16(0x0C, o.flags || 0, true);
    dv.setUint16(0x0E, o.attrId || 0, true);
    buf.set(u64le(startVcn), 0x10);
    buf.set(u64le(endVcn), 0x18);
    dv.setUint16(0x20, runOff, true);
    dv.setUint16(0x22, o.compressionUnit || 0, true);
    buf.set(u64le(allocSize), 0x28);
    buf.set(u64le(dataSize), 0x30);
    buf.set(u64le(initSize), 0x38);
    if (nameBytes.byteLength) buf.set(nameBytes, nameOff);
    buf.set(runlist, runOff);
    return buf;
}

function buildStdInfo(flags) {
    const buf = new Uint8Array(48);
    // 2026-06-15T12:00:00Z FILETIME
    const ft = BigInt(Date.UTC(2026, 5, 15, 12, 0, 0)) * 10000n + 116444736000000000n;
    buf.set(u64le(ft), 0x00);
    buf.set(u64le(ft), 0x08);
    buf.set(u64le(ft), 0x10);
    buf.set(u64le(ft), 0x18);
    new DataView(buf.buffer).setUint32(0x20, flags || 0, true);
    return buf;
}

function buildFileName(parentRec, name, opts) {
    const o = opts || {};
    const nameBytes = utf16le(name);
    const buf = new Uint8Array(66 + nameBytes.byteLength);
    const dv = new DataView(buf.buffer);
    buf.set(u64le(parentRec), 0x00);
    const ft = BigInt(Date.UTC(2026, 5, 15, 12, 0, 0)) * 10000n + 116444736000000000n;
    buf.set(u64le(ft), 0x18);
    buf.set(u64le(o.realSize || 0), 0x30);
    dv.setUint32(0x38, o.fileFlags || 0, true);
    buf[0x40] = name.length;
    buf[0x41] = o.namespace !== undefined ? o.namespace : 1; // Win32
    buf.set(nameBytes, 0x42);
    return buf;
}

function buildIndexEntry(recNum, fnBytes, opts) {
    const o = opts || {};
    const flags = o.flags || 0;
    const isEnd = (flags & 0x02) !== 0;
    const isNode = (flags & 0x01) !== 0;
    const keyLen = isEnd ? 0 : fnBytes.byteLength;
    let len = align8(16 + keyLen + (isNode ? 8 : 0));
    if (len < 16) len = 16;
    const buf = new Uint8Array(len);
    const dv = new DataView(buf.buffer);
    buf.set(u64le(recNum), 0x00);
    dv.setUint16(0x08, len, true);
    dv.setUint16(0x0A, keyLen, true);
    dv.setUint16(0x0C, flags, true);
    if (!isEnd) buf.set(fnBytes, 0x10);
    if (isNode) buf.set(u64le(o.childVcn || 0), len - 8);
    return buf;
}

function buildIndexRoot(entries, hasSubNodes) {
    const entriesBytes = concatBytes(entries);
    const hdr = new Uint8Array(16 + 16 + entriesBytes.byteLength);
    const dv = new DataView(hdr.buffer);
    // INDEX_ROOT header (16B)
    dv.setUint32(0x00, 0x30, true);      // indexed attr type = $FILE_NAME
    dv.setUint32(0x04, 1, true);         // collation rule
    dv.setUint32(0x08, INDX_SIZE, true); // index block size
    hdr[0x0C] = 1;                       // clustersPerIndexBuffer = 1 (4096B)
    // INDEX_HEADER at 0x10 (16B)
    dv.setUint32(0x10, 16, true);
    dv.setUint32(0x14, 16 + entriesBytes.byteLength, true);
    dv.setUint32(0x18, 16 + entriesBytes.byteLength, true);
    dv.setUint32(0x1C, hasSubNodes ? 1 : 0, true);
    hdr.set(entriesBytes, 32);
    return buildResidentAttr(0x90, hdr, { name: '$I30' });
}

function applyUsaWrite(buf, usaOffset, seqNum) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const sectorCount = buf.byteLength / BPS;
    dv.setUint16(usaOffset, seqNum, true);
    for (let i = 1; i <= sectorCount; i++) {
        const endOff = i * BPS - 2;
        const orig = dv.getUint16(endOff, true);
        dv.setUint16(usaOffset + i * 2, orig, true);
        dv.setUint16(endOff, seqNum, true);
    }
}

function buildIndxBlock(vcn, entries, seqNum) {
    const buf = new Uint8Array(INDX_SIZE);
    const dv = new DataView(buf.buffer);
    buf.set(new TextEncoder().encode('INDX'), 0x00);
    dv.setUint16(0x04, 0x28, true); // usaOffset
    dv.setUint16(0x06, 1 + INDX_SIZE / BPS, true); // 9 entries
    buf.set(u64le(vcn), 0x10);
    const entriesBytes = concatBytes(entries);
    // INDEX_HEADER starts at 0x18, entries start at 0x18 + 0x28 = 0x40
    dv.setUint32(0x18, 0x28, true);
    dv.setUint32(0x1C, 0x28 + entriesBytes.byteLength, true);
    dv.setUint32(0x20, INDX_SIZE - 0x18, true);
    dv.setUint32(0x24, 0, true);
    buf.set(entriesBytes, 0x40);
    applyUsaWrite(buf, 0x28, seqNum || 7);
    return buf;
}

function buildMftRecord(recNum, flags, attrs, seqNum) {
    const buf = new Uint8Array(REC_SIZE);
    const dv = new DataView(buf.buffer);
    buf.set(new TextEncoder().encode('FILE'), 0x00);
    dv.setUint16(0x04, 0x30, true); // usaOffset
    dv.setUint16(0x06, 1 + REC_SIZE / BPS, true); // 3 entries
    dv.setUint16(0x14, 0x38, true); // firstAttrOffset
    dv.setUint16(0x16, flags, true);
    dv.setUint32(0x1C, REC_SIZE, true);
    dv.setUint32(0x2C, recNum, true);

    let off = 0x38;
    for (const a of attrs) {
        buf.set(a, off);
        off += a.byteLength;
    }
    buf.set(u32le(0xFFFFFFFF), off);
    off += 4;
    dv.setUint32(0x18, off, true); // bytesInUse
    applyUsaWrite(buf, 0x30, seqNum || 1);
    return buf;
}

function buildAttrListEntry(attrType, recNum, startVcn) {
    const buf = new Uint8Array(32);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0x00, attrType, true);
    dv.setUint16(0x04, 32, true);
    buf[0x06] = 0; // nameLen
    buf[0x07] = 26;
    buf.set(u64le(startVcn || 0), 0x08);
    buf.set(u64le(recNum), 0x10);
    dv.setUint16(0x18, 0, true);
    return buf;
}

/**
 * Build a complete synthetic NTFS volume image testing:
 * - Fragmented $MFT: records 0..3 at LCN 20 (1 cluster = 4 records), records 24..35 at LCN 10 (negative delta -10, 3 clusters = 12 records!)
 * - Record 3 ($Volume): label "ZEVNTFS"
 * - Record 5 (Root): skips $MFT (0), $Volume (3); shows Win32+DOS dual name dedup, resident, empty, multi-run+sparse+tail, subdir (INDX), attrlist, EFS, compressed, sparse-only
 * - Record 24: resident file "Hello Resident.txt" (plus DOS 8.3 "HELLOR~1.TXT"!)
 * - Record 25: empty file "empty.txt"
 * - Record 26: non-resident multi-run file "multirun.bin" (LCN 50 [1 cluster], SPARSE [1 cluster], LCN 40 [1 cluster, negative delta!], dataSize = 11000, initializedSize = 10000 => trailing 1000 zeros!)
 * - Record 27: subfolder "SubFolder" whose entries live in an INDX block at LCN 60 (childVcn = 0)
 * - Record 28: "deep-file-日本語.txt" inside SubFolder
 * - Record 29: "attrlist.txt" with $ATTRIBUTE_LIST pointing to extension record 30 holding its $DATA
 * - Record 30: extension record for record 29
 * - Record 31: "efs-secret.txt" (EFS encrypted flag 0x4000)
 * - Record 32: "compressed.bin" (LZNT1 compressed flag 0x0001 non-resident)
 * - Record 33: "sparse-ok.bin" (ATTR_FLAG_SPARSE 0x8000 + compressionUnit 4 + FILE_ATTR_COMPRESSED, must STILL be readable!)
 */
function buildSyntheticNtfsFixture() {
    const img = new Uint8Array(VOL_SIZE);

    // Boot sector (VBR)
    img[0] = 0xEB; img[1] = 0x52; img[2] = 0x90;
    img.set(new TextEncoder().encode('NTFS    '), 0x03);
    const dv = new DataView(img.buffer);
    dv.setUint16(0x0B, BPS, true);
    img[0x0D] = SPC;
    img[0x15] = 0xF8;
    img.set(u64le(VOL_SIZE / BPS), 0x28);
    img.set(u64le(20), 0x30); // mftLcn = 20 (fragmented: [20, 1], [10, 8])
    img.set(u64le(2), 0x38);
    dv.setInt8(0x40, -10); // 1024-byte MFT records
    dv.setInt8(0x44, 1);   // 1 cluster (4096B) INDX blocks
    img[510] = 0x55; img[511] = 0xAA;

    // Fragmented $MFT layout:
    // VCN 0 -> LCN 20 (records 0..3)
    // VCN 1..8 -> LCN 10..17 (records 4..35) — negative delta LCN (-10)!
    const mftRunlist = encodeRunlist([
        { count: 1, lcn: 20 },
        { count: 8, lcn: 10 }
    ]);
    const mftDataSize = 36 * REC_SIZE;

    function writeRec(recNum, buf) {
        let cluster;
        let offsetInCluster;
        if (recNum < 4) {
            cluster = 20;
            offsetInCluster = recNum * REC_SIZE;
        } else {
            const idx = recNum - 4;
            cluster = 10 + Math.floor(idx / 4);
            offsetInCluster = (idx % 4) * REC_SIZE;
        }
        img.set(buf, cluster * BPC + offsetInCluster);
    }

    // Record 0: $MFT
    writeRec(0, buildMftRecord(0, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x06)),
        buildResidentAttr(0x30, buildFileName(5, '$MFT')),
        buildNonResidentAttr(0x80, mftRunlist, mftDataSize)
    ], 11));

    // Record 3: $Volume
    writeRec(3, buildMftRecord(3, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x06)),
        buildResidentAttr(0x30, buildFileName(5, '$Volume')),
        buildResidentAttr(0x60, utf16le('ZEVNTFS'))
    ], 12));

    // Record 24: resident file with BOTH DOS 8.3 and Win32 names
    const residentContent = new TextEncoder().encode('Hello from resident NTFS $DATA! — 日本語');
    const r24Dos = buildFileName(5, 'HELLOR~1.TXT', { namespace: 2, realSize: 999 }); // stale realSize
    const r24Win = buildFileName(5, 'Hello Resident.txt', { namespace: 1, realSize: 999 });
    writeRec(24, buildMftRecord(24, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x20)),
        buildResidentAttr(0x30, r24Dos),
        buildResidentAttr(0x30, r24Win),
        buildResidentAttr(0x80, residentContent)
    ], 13));

    // Record 25: empty file
    writeRec(25, buildMftRecord(25, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x20)),
        buildResidentAttr(0x30, buildFileName(5, 'empty.txt')),
        buildResidentAttr(0x80, new Uint8Array(0))
    ], 14));

    // Record 26: non-resident multi-run + negative delta + sparse zero + initializedSize < dataSize
    const chunkA = new Uint8Array(BPC);
    const chunkB = new Uint8Array(BPC);
    for (let i = 0; i < BPC; i++) {
        chunkA[i] = (i * 3 + 7) & 0xFF;
        chunkB[i] = (i * 5 + 19) & 0xFF;
    }
    img.set(chunkA, 50 * BPC); // VCN 0 -> LCN 50
    img.set(chunkB, 40 * BPC); // VCN 2 -> LCN 40 (negative delta!)
    const multiExpected = new Uint8Array(11000);
    multiExpected.set(chunkA, 0);
    // bytes 4096..8191 remain 0 (sparse run)
    multiExpected.set(chunkB.subarray(0, 10000 - 8192), 8192);
    // bytes 10000..10999 remain 0 (beyond initializedSize)
    const multiRuns = encodeRunlist([
        { count: 1, lcn: 50 },
        { count: 1, lcn: null },
        { count: 1, lcn: 40 }
    ]);
    writeRec(26, buildMftRecord(26, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x20)),
        buildResidentAttr(0x30, buildFileName(5, 'multirun.bin')),
        buildNonResidentAttr(0x80, multiRuns, 11000, { initializedSize: 10000, allocatedSize: 3 * BPC })
    ], 15));

    // Record 27: SubFolder using $INDEX_ALLOCATION INDX block at LCN 60
    const deepPayload = new TextEncoder().encode('Inside INDX B-tree block! αβγ');
    writeRec(28, buildMftRecord(28, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x20)),
        buildResidentAttr(0x30, buildFileName(27, 'deep-file-日本語.txt')),
        buildResidentAttr(0x80, deepPayload)
    ], 16));

    const indxBlock = buildIndxBlock(0, [
        buildIndexEntry(28, buildFileName(27, 'deep-file-日本語.txt', { realSize: deepPayload.byteLength })),
        buildIndexEntry(0, null, { flags: 0x02 })
    ], 21);
    img.set(indxBlock, 60 * BPC);

    writeRec(27, buildMftRecord(27, 3, [ // flags = 3 (in-use | directory)
        buildResidentAttr(0x10, buildStdInfo(0x10)),
        buildResidentAttr(0x30, buildFileName(5, 'SubFolder', { fileFlags: 0x10000000 })),
        buildIndexRoot([
            buildIndexEntry(0, null, { flags: 0x03, childVcn: 0 }) // END + NODE -> child VCN 0
        ], true),
        buildNonResidentAttr(0xA0, encodeRunlist([{ count: 1, lcn: 60 }]), INDX_SIZE, { name: '$I30' })
    ], 17));

    // Record 29 + Extension Record 30: $ATTRIBUTE_LIST splitting $DATA
    const attrListContent = new TextEncoder().encode('Loaded via $ATTRIBUTE_LIST extension record!');
    writeRec(30, buildMftRecord(30, 1, [
        buildResidentAttr(0x80, attrListContent)
    ], 18));
    writeRec(29, buildMftRecord(29, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x20)),
        buildResidentAttr(0x30, buildFileName(5, 'attrlist.txt')),
        buildResidentAttr(0x20, concatBytes([
            buildAttrListEntry(0x80, 30, 0)
        ]))
    ], 19));

    // Record 31: EFS encrypted file
    writeRec(31, buildMftRecord(31, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x4020)), // FILE_ATTRIBUTE_ENCRYPTED
        buildResidentAttr(0x30, buildFileName(5, 'efs-secret.txt')),
        buildResidentAttr(0x80, new TextEncoder().encode('ciphertext'), { flags: 0x4000 })
    ], 20));

    // Record 32: LZNT1 compressed non-resident file
    img.set(new Uint8Array(BPC).fill(0xCC), 70 * BPC);
    writeRec(32, buildMftRecord(32, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x0820)), // FILE_ATTRIBUTE_COMPRESSED
        buildResidentAttr(0x30, buildFileName(5, 'compressed.bin')),
        buildNonResidentAttr(0x80, encodeRunlist([{ count: 1, lcn: 70 }]), 4096, { flags: 0x0001, compressionUnit: 4 })
    ], 21));

    // Record 33: Sparse-only (uncompressed) file with compressionUnit=4 + ATTR_FLAG_SPARSE (0x8000)
    const sparseExpected = new Uint8Array(BPC * 2);
    sparseExpected.set(new TextEncoder().encode('SPARSE-END'), BPC);
    img.set(sparseExpected.subarray(BPC), 75 * BPC);
    writeRec(33, buildMftRecord(33, 1, [
        buildResidentAttr(0x10, buildStdInfo(0x0820)), // even with FILE_ATTR_COMPRESSED set
        buildResidentAttr(0x30, buildFileName(5, 'sparse-ok.bin')),
        buildNonResidentAttr(
            0x80,
            encodeRunlist([{ count: 1, lcn: null }, { count: 1, lcn: 75 }]),
            BPC * 2,
            { flags: 0x8000, compressionUnit: 4 }
        )
    ], 22));

    // Record 5: Root directory with large $INDEX_ALLOCATION INDX block at LCN 61
    // (real Windows NTFS puts directories with more than ~5 entries into an INDX block!)
    const rootEntries = [
        buildIndexEntry(0, buildFileName(5, '$MFT')),
        buildIndexEntry(3, buildFileName(5, '$Volume')),
        buildIndexEntry(24, r24Dos),
        buildIndexEntry(24, r24Win),
        buildIndexEntry(25, buildFileName(5, 'empty.txt')),
        buildIndexEntry(26, buildFileName(5, 'multirun.bin')),
        buildIndexEntry(27, buildFileName(5, 'SubFolder', { fileFlags: 0x10000000 })),
        buildIndexEntry(29, buildFileName(5, 'attrlist.txt')),
        buildIndexEntry(31, buildFileName(5, 'efs-secret.txt')),
        buildIndexEntry(32, buildFileName(5, 'compressed.bin')),
        buildIndexEntry(33, buildFileName(5, 'sparse-ok.bin')),
        buildIndexEntry(0, null, { flags: 0x02 })
    ];
    const rootIndxBlock = buildIndxBlock(0, rootEntries, 31);
    img.set(rootIndxBlock, 61 * BPC);
    writeRec(5, buildMftRecord(5, 3, [
        buildResidentAttr(0x10, buildStdInfo(0x10)),
        buildResidentAttr(0x30, buildFileName(5, '.', { fileFlags: 0x10000000 })),
        buildIndexRoot([
            buildIndexEntry(0, null, { flags: 0x03, childVcn: 0 })
        ], true),
        buildNonResidentAttr(0xA0, encodeRunlist([{ count: 1, lcn: 61 }]), INDX_SIZE, { name: '$I30' })
    ], 23));

    return {
        image: img,
        residentContent,
        multiExpected,
        deepPayload,
        attrListContent,
        sparseExpected
    };
}

function sameBytes(a, b) {
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

async function wrapInVeraCryptHc(plainData, password, pim) {
    const sizeBytes = plainData.byteLength + 262144;
    const container = new Uint8Array(sizeBytes);
    crypto.randomFillSync(container);

    const primarySalt = new Uint8Array(crypto.randomBytes(64));
    const backupSalt = new Uint8Array(crypto.randomBytes(64));
    const masterKeyArea = new Uint8Array(crypto.randomBytes(256));
    const pwBytes = new TextEncoder().encode(password);

    const pKeys = await PBKDF2.deriveHeaderKeys(pwBytes, primarySalt, pim);
    const bKeys = await PBKDF2.deriveHeaderKeys(pwBytes, backupSalt, pim);

    const pHdr = Header.buildHeader({
        salt64: primarySalt,
        masterKeyArea256: masterKeyArea,
        volumeSize: plainData.byteLength,
        dataOffset: 131072,
        dataLength: plainData.byteLength,
        headerKeys64: pKeys
    });
    const bHdr = Header.buildHeader({
        salt64: backupSalt,
        masterKeyArea256: masterKeyArea,
        volumeSize: plainData.byteLength,
        dataOffset: 131072,
        dataLength: plainData.byteLength,
        headerKeys64: bKeys
    });

    container.set(pHdr.encrypted, 0);
    container.set(bHdr.encrypted, sizeBytes - 131072);
    container.set(XTS.encryptSectors(masterKeyArea.subarray(0, 64), plainData, 256), 131072);
    return container;
}

async function main() {
    console.log('===============================================================');
    console.log('  ZevSafe VeraCrypt — Pure-JS Read-Only NTFS Test Suite        ');
    console.log('===============================================================\n');

    const fixture = buildSyntheticNtfsFixture();
    const beforeHash = crypto.createHash('sha256').update(fixture.image).digest('hex');

    await test('1.1: Opens synthetic NTFS volume, reads label, skips root metadata, deduplicates Win32+DOS names', () => {
        const vol = Ntfs.open(fixture.image);
        assert.strictEqual(vol.fsType, 'ntfs');
        assert.strictEqual(vol.readOnly, true);
        assert.strictEqual(vol.label, 'ZEVNTFS');

        const root = vol.listFiles('/');
        const names = root.map(e => e.name);
        assert.strictEqual(names.includes('$MFT'), false, '$MFT should be hidden at root');
        assert.strictEqual(names.includes('$Volume'), false, '$Volume should be hidden at root');
        assert.strictEqual(names.includes('HELLOR~1.TXT'), false, 'DOS 8.3 name must yield to Win32 name');
        assert.strictEqual(names.filter(n => n === 'Hello Resident.txt').length, 1, 'No duplicate entry for dual-named file');
        assert.ok(names.includes('SubFolder'));
        assert.ok(names.includes('multirun.bin'));
        assert.ok(names.includes('attrlist.txt'));

        // Verify real $DATA size (not stale 999 from $FILE_NAME)
        const helloEntry = root.find(e => e.name === 'Hello Resident.txt');
        assert.strictEqual(helloEntry.size, fixture.residentContent.byteLength);

        // includeMetadata option shows system records
        const volMeta = Ntfs.open(fixture.image, { includeMetadata: true });
        assert.ok(volMeta.listFiles('/').some(e => e.name === '$MFT'));
        volMeta.close();
        vol.close();
    });

    await test('1.2: Reads resident, empty, and case-insensitive paths accurately', () => {
        const vol = Ntfs.open(fixture.image);
        assert.ok(sameBytes(vol.readFile('/hello resident.txt'), fixture.residentContent));
        assert.ok(sameBytes(vol.readFile('\\HELLO RESIDENT.TXT'), fixture.residentContent));
        assert.strictEqual(vol.readFile('/empty.txt').byteLength, 0);
        vol.close();
    });

    await test('1.3: Reads non-resident multi-run file (negative LCN delta + sparse zero run + initializedSize tail)', () => {
        const vol = Ntfs.open(fixture.image);
        const data = vol.readFile('/multirun.bin');
        assert.strictEqual(data.byteLength, 11000);
        assert.ok(sameBytes(data, fixture.multiExpected));
        vol.close();
    });

    await test('1.4: Walks subfolder INDX block ($INDEX_ALLOCATION) with USA fixups & Unicode LFN', () => {
        const vol = Ntfs.open(fixture.image);
        const sub = vol.listFiles('/subfolder');
        assert.strictEqual(sub.length, 1);
        assert.strictEqual(sub[0].name, 'deep-file-日本語.txt');
        assert.ok(sameBytes(vol.readFile('/SubFolder/DEEP-FILE-日本語.TXT'), fixture.deepPayload));
        vol.close();
    });

    await test('1.5: Resolves $ATTRIBUTE_LIST extension record $DATA', () => {
        const vol = Ntfs.open(fixture.image);
        assert.ok(sameBytes(vol.readFile('/attrlist.txt'), fixture.attrListContent));
        vol.close();
    });

    await test('1.6: Rejects EFS-encrypted and LZNT1-compressed streams; allows sparse-only stream', () => {
        const vol = Ntfs.open(fixture.image);
        assert.throws(() => vol.readFile('/efs-secret.txt'), /EFS/i);
        assert.throws(() => vol.readFile('/compressed.bin'), /compression|LZNT1/i);
        assert.ok(sameBytes(vol.readFile('/sparse-ok.bin'), fixture.sparseExpected));
        vol.close();
    });

    await test('1.7: Rejects corrupted USA fixup cleanly', () => {
        const bad = new Uint8Array(fixture.image);
        // Corrupt sector-1 end word inside record 0 (LCN 20, offset 510)
        bad[20 * BPC + 510] ^= 0xFF;
        assert.throws(() => Ntfs.open(bad), /USA fixup/i);
    });

    await test('1.8: Rejects path traversal, null bytes, control chars, drive prefixes', () => {
        const vol = Ntfs.open(fixture.image);
        assert.throws(() => vol.readFile('../secret'), /traversal/i);
        assert.throws(() => vol.readFile('/SubFolder/../../x'), /traversal/i);
        assert.throws(() => vol.readFile('/bad\x00name'), /control/i);
        assert.throws(() => vol.readFile('C:/Windows/System32'), /drive prefix/i);
        vol.close();
    });

    await test('1.9: Opens MBR-partitioned NTFS (type 0x07)', () => {
        const mbrDisk = new Uint8Array(fixture.image.byteLength + 64 * 512);
        const dv = new DataView(mbrDisk.buffer);
        mbrDisk[446] = 0x80;
        mbrDisk[446 + 4] = 0x07;
        dv.setUint32(446 + 8, 64, true);
        dv.setUint32(446 + 12, fixture.image.byteLength / 512, true);
        mbrDisk[510] = 0x55;
        mbrDisk[511] = 0xAA;
        mbrDisk.set(fixture.image, 64 * 512);

        const vol = Ntfs.open(mbrDisk);
        assert.strictEqual(vol.label, 'ZEVNTFS');
        assert.ok(sameBytes(vol.readFile('/Hello Resident.txt'), fixture.residentContent));
        vol.close();
    });

    await test('1.10: Never mutates caller diskBytes', () => {
        const afterHash = crypto.createHash('sha256').update(fixture.image).digest('hex');
        assert.strictEqual(afterHash, beforeHash);
    });

    await test('2.1: Full VeraCrypt .hc -> NTFS openVolume(), read-only guards, exportDecryptedImage(), lock() zeroization', async () => {
        const hc = await wrapInVeraCryptHc(fixture.image, 'ntfs-vault-pw', 1);
        const session = await Volume.openVolume({
            fileBytes: hc,
            password: 'ntfs-vault-pw',
            pim: 1
        });

        assert.strictEqual(session.fsType, 'ntfs');
        assert.strictEqual(session.isBrowsable, true);
        assert.strictEqual(session.isReadOnly, true);
        assert.strictEqual(session.mountError, null);
        assert.strictEqual(session.label, 'ZEVNTFS');

        assert.ok(sameBytes(session.readFile('/Hello Resident.txt'), fixture.residentContent));
        assert.ok(sameBytes(session.readFile('/multirun.bin'), fixture.multiExpected));
        assert.ok(sameBytes(session.readFile('/SubFolder/deep-file-日本語.txt'), fixture.deepPayload));
        assert.ok(sameBytes(session.readFile('/attrlist.txt'), fixture.attrListContent));

        // Read-only write guards
        assert.throws(() => session.addFile('/new.txt', new Uint8Array([1])), /read-only/i);
        assert.throws(() => session.deleteFile('/empty.txt'), /read-only/i);
        assert.throws(() => session.mkdir('/NewDir'), /read-only/i);
        await assert.rejects(() => session.save(), /read-only/i);

        // exportDecryptedImage() still works and survives lock()
        const exported = session.exportDecryptedImage();
        assert.ok(sameBytes(exported, fixture.image));

        const keyRef = session.header.masterKey;
        session.lock();
        assert.ok(keyRef.every(b => b === 0), 'masterKey must be zeroized on lock()');
        assert.ok(sameBytes(exported, fixture.image));
        assert.throws(() => session.listFiles('/'), /locked/i);
    });

    await test('2.2: Security hardening — rejects OOM bombs (dataSize & $ATTRIBUTE_LIST), invalid indexBufferSize, sub-sector cluster, deep INDX > 64', () => {
        // 1. Oversized non-resident $DATA dataSize OOM bomb (2 GiB claimed on 512 KiB volume)
        const bombImg = new Uint8Array(fixture.image);
        const rec34 = buildMftRecord(34, 1, [
            buildResidentAttr(0x10, buildStdInfo(0x20)),
            buildResidentAttr(0x30, buildFileName(5, 'oom-data.bin')),
            buildNonResidentAttr(0x80, encodeRunlist([{ count: 1, lcn: 70 }]), 2 * 1024 * 1024 * 1024, { initializedSize: 4096 })
        ], 30);
        // Place record 34 in fragmented $MFT (VCN 1..8 -> LCN 10..17, rec 34 => idx 30 => cluster 17, offset 2048)
        bombImg.set(rec34, 17 * BPC + 2 * REC_SIZE);
        // Add record 34 entry into root INDX block at LCN 61 (rebuild cleanly)
        const rootIdxWithBomb = buildIndxBlock(0, [
            buildIndexEntry(34, buildFileName(5, 'oom-data.bin')),
            buildIndexEntry(0, null, { flags: 0x02 })
        ], 35);
        bombImg.set(rootIdxWithBomb, 61 * BPC);
        const vBomb = Ntfs.open(bombImg);
        assert.throws(() => vBomb.readFile('/oom-data.bin'), /exceeds safe limit/i);
        vBomb.close();

        // 2. Oversized non-resident $ATTRIBUTE_LIST OOM bomb (32 MiB)
        const alBombImg = new Uint8Array(fixture.image);
        const rec34Al = buildMftRecord(34, 1, [
            buildResidentAttr(0x10, buildStdInfo(0x20)),
            buildResidentAttr(0x30, buildFileName(5, 'oom-al.bin')),
            buildNonResidentAttr(0x20, encodeRunlist([{ count: 1, lcn: 70 }]), 32 * 1024 * 1024, { initializedSize: 4096 })
        ], 31);
        alBombImg.set(rec34Al, 17 * BPC + 2 * REC_SIZE);
        const rootIdxWithAl = buildIndxBlock(0, [
            buildIndexEntry(34, buildFileName(5, 'oom-al.bin')),
            buildIndexEntry(0, null, { flags: 0x02 })
        ], 36);
        alBombImg.set(rootIdxWithAl, 61 * BPC);
        const vAlBomb = Ntfs.open(alBombImg);
        assert.ok(vAlBomb.listFiles('/').some(e => e.name === 'oom-al.bin'));
        assert.throws(() => vAlBomb.readFile('/oom-al.bin'), /\$ATTRIBUTE_LIST.*exceeds safe limit/i);
        vAlBomb.close();

        // 3. Invalid indexBufferSize in boot sector (e.g. 0xF7 => 128 bytes < 512)
        const badIdxBpb = new Uint8Array(fixture.image);
        new DataView(badIdxBpb.buffer).setInt8(0x44, -7); // 128 bytes
        assert.throws(() => Ntfs.open(badIdxBpb), /index buffer size/i);

        // 4. Invalid negative spcRaw yielding cluster < sector size (0xF8 => 256B < 512B)
        const badSpc = new Uint8Array(fixture.image);
        badSpc[0x0D] = 0xF8;
        assert.throws(() => Ntfs.open(badSpc), /smaller than sector size/i);

        // 5. Invalid $INDEX_ROOT indexBlockSize (not multiple of 512 / too large)
        const badIr = new Uint8Array(fixture.image);
        const badIrRoot = buildIndexRoot([buildIndexEntry(0, null, { flags: 0x02 })], false);
        // Overwrite indexBlockSize at payload offset 0x08 (attr header 24 + '$I30' 8 + 8 = 40)
        new DataView(badIrRoot.buffer).setUint32(40, 1000, true);
        badIr.set(buildMftRecord(5, 3, [
            buildResidentAttr(0x10, buildStdInfo(0x10)),
            buildResidentAttr(0x30, buildFileName(5, '.', { fileFlags: 0x10000000 })),
            badIrRoot
        ], 40), 10 * BPC + 1 * REC_SIZE);
        const vBadIr = Ntfs.open(badIr);
        assert.throws(() => vBadIr.listFiles('/'), /index block size/i);
        vBadIr.close();

        // 6. Deep INDX B-tree (> 64 levels) rejected cleanly without stack overflow
        const deepImg = new Uint8Array(VOL_SIZE);
        deepImg.set(fixture.image);
        // Build a chain of 66 INDX blocks at LCN 55..120 (VCN 0 -> 1 -> ... -> 65)
        for (let d = 0; d < 66; d++) {
            const entries = d < 65
                ? [buildIndexEntry(0, null, { flags: 0x03, childVcn: d + 1 })]
                : [buildIndexEntry(0, null, { flags: 0x02 })];
            deepImg.set(buildIndxBlock(d, entries, 50 + d), (55 + d) * BPC);
        }
        deepImg.set(buildMftRecord(5, 3, [
            buildResidentAttr(0x10, buildStdInfo(0x10)),
            buildResidentAttr(0x30, buildFileName(5, '.', { fileFlags: 0x10000000 })),
            buildIndexRoot([buildIndexEntry(0, null, { flags: 0x03, childVcn: 0 })], true),
            buildNonResidentAttr(0xA0, encodeRunlist([{ count: 66, lcn: 55 }]), 66 * INDX_SIZE, { name: '$I30' })
        ], 41), 10 * BPC + 1 * REC_SIZE);
        const vDeep = Ntfs.open(deepImg);
        assert.throws(() => vDeep.listFiles('/'), /maximum safe depth/i);
        vDeep.close();

        // 7. Missing base extent (startVcn !== 0) rejected cleanly
        const noBaseImg = new Uint8Array(fixture.image);
        const rec34NoBase = buildMftRecord(34, 1, [
            buildResidentAttr(0x10, buildStdInfo(0x20)),
            buildResidentAttr(0x30, buildFileName(5, 'nobase.bin')),
            buildNonResidentAttr(0x80, encodeRunlist([{ count: 1, lcn: 70 }]), 4096, { startVcn: 1, endVcn: 1 })
        ], 42);
        noBaseImg.set(rec34NoBase, 17 * BPC + 2 * REC_SIZE);
        noBaseImg.set(buildIndxBlock(0, [
            buildIndexEntry(34, buildFileName(5, 'nobase.bin')),
            buildIndexEntry(0, null, { flags: 0x02 })
        ], 43), 61 * BPC);
        const vNoBase = Ntfs.open(noBaseImg);
        assert.throws(() => vNoBase.readFile('/nobase.bin'), /missing base extent/i);
        vNoBase.close();
    });

    await test('3.1: Static offline/CSP hygiene on ntfs-volume.js and volume.js', () => {
        for (const rel of ['js/veracrypt/ntfs-volume.js', 'js/veracrypt/volume.js']) {
            const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
            assert.strictEqual(/https?:\/\//i.test(code), false, rel + ' must contain zero http(s):// URLs');
            assert.strictEqual(/style\s*=\s*["'][^"']+/.test(code), false, rel + ' must contain zero style= attributes');
            assert.strictEqual(/\bon[a-z]+\s*=\s*["']/i.test(code), false, rel + ' must contain zero on*= handlers');
        }
    });

    console.log('\n===============================================================');
    console.log('  ALL ' + passed + '/' + total + ' VERACRYPT NTFS TESTS PASSED (100%)       ');
    console.log('===============================================================');
}

main().catch((err) => {
    console.error('\nNTFS TEST SUITE FAILED:', err && err.message ? err.message : err);
    process.exit(1);
});
