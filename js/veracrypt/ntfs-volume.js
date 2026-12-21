/**
 * ZevSafe VeraCrypt — Pure-JS Read-Only NTFS Volume Parser
 * (js/veracrypt/ntfs-volume.js)
 *
 * Zero-dependency, 100% client-side, read-only NTFS reader supporting:
 *   - Boot Sector / BPB validation (superfloppy VBR and MBR type 0x07 fallback)
 *   - Update Sequence Array (USA) fixup verification on copies (never mutates diskBytes)
 *   - Fragmented $MFT runlists & $ATTRIBUTE_LIST extension records
 *   - $STANDARD_INFORMATION (0x10), $ATTRIBUTE_LIST (0x20), $FILE_NAME (0x30),
 *     $VOLUME_NAME (0x60), $DATA (0x80), $INDEX_ROOT (0x90), $INDEX_ALLOCATION (0xA0)
 *   - Resident & non-resident data streams, signed delta LCNs, sparse zero runs,
 *     and initializedSize zero-tail handling
 *   - Win32/POSIX/Win32+DOS filename preference & MFT ref deduplication
 *   - Explicit errors for EFS-encrypted and LZNT1-compressed $DATA streams
 *   - Safe path sanitization & case-insensitive path lookup
 *
 * Exposes window.ZevVeraCryptNtfs (browser) and module.exports (Node.js).
 */
(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && typeof module.exports === 'object') {
        module.exports = factory();
    } else {
        var api = factory();
        root.ZevVeraCryptNtfs = api;
        if (typeof globalThis !== 'undefined') {
            globalThis.ZevVeraCryptNtfs = api;
        }
    }
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    var ATTR_STANDARD_INFO = 0x10;
    var ATTR_ATTRIBUTE_LIST = 0x20;
    var ATTR_FILE_NAME = 0x30;
    var ATTR_VOLUME_NAME = 0x60;
    var ATTR_DATA = 0x80;
    var ATTR_INDEX_ROOT = 0x90;
    var ATTR_INDEX_ALLOCATION = 0xA0;
    var ATTR_END = 0xFFFFFFFF;

    var ATTR_FLAG_COMPRESSED = 0x0001;
    var ATTR_FLAG_ENCRYPTED = 0x4000;
    var ATTR_FLAG_SPARSE = 0x8000;

    var FILE_ATTR_COMPRESSED = 0x0800;
    var FILE_ATTR_ENCRYPTED = 0x4000;
    var FILE_ATTR_DIRECTORY = 0x10000000;

    var INDEX_ENTRY_NODE = 0x01;
    var INDEX_ENTRY_END = 0x02;

    var MFT_REC_MFT = 0;
    var MFT_REC_VOLUME = 3;
    var MFT_REC_ROOT = 5;
    var MFT_FIRST_USER_RECORD = 24;

    var MFT_FLAG_IN_USE = 0x0001;
    var MFT_FLAG_DIRECTORY = 0x0002;

    var MAX_INDX_BLOCKS = 16384;
    var MAX_INDEX_DEPTH = 64;
    var MAX_ATTR_LIST_RECORDS = 1024;
    var MAX_DIR_ENTRIES = 100000;
    var HARD_MAX_ATTR_LIST_BYTES = 16 * 1024 * 1024;
    var HARD_MAX_READ_FILE_BYTES = 512 * 1024 * 1024;

    var CONTROL_CHARS = /[\x00-\x1f\x7f]/;
    var FILETIME_EPOCH_DIFF = 116444736000000000n;
    var REF_MASK = 0xFFFFFFFFFFFFn;

    var utf16Decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-16le') : null;

    function toUint8View(input) {
        if (input instanceof Uint8Array) {
            return input;
        }
        if (input instanceof ArrayBuffer) {
            return new Uint8Array(input);
        }
        if (ArrayBuffer.isView(input)) {
            return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        }
        throw new TypeError('Expected Uint8Array or ArrayBuffer for NTFS disk image.');
    }

    function readAscii(bytes, offset, length) {
        var out = '';
        for (var i = 0; i < length && offset + i < bytes.length; i++) {
            out += String.fromCharCode(bytes[offset + i]);
        }
        return out;
    }

    function decodeUtf16Le(bytes, offset, byteLength) {
        if (byteLength <= 0) return '';
        var slice = bytes.subarray(offset, offset + byteLength);
        if (utf16Decoder) {
            return utf16Decoder.decode(slice);
        }
        var out = '';
        for (var i = 0; i + 1 < slice.length; i += 2) {
            out += String.fromCharCode(slice[i] | (slice[i + 1] << 8));
        }
        return out;
    }

    function isPowerOfTwo(n) {
        return n > 0 && (n & (n - 1)) === 0;
    }

    function readU64LEBig(view, offset) {
        var lo = BigInt(view.getUint32(offset, true));
        var hi = BigInt(view.getUint32(offset + 4, true));
        return (hi << 32n) | lo;
    }

    function bigToSafeNumber(val, label) {
        if (val < 0n || val > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new RangeError('NTFS ' + label + ' is outside JavaScript safe integer range.');
        }
        return Number(val);
    }

    function filetimeToDate(ftBig) {
        if (!ftBig || ftBig <= FILETIME_EPOCH_DIFF) {
            return new Date(0);
        }
        var ms = (ftBig - FILETIME_EPOCH_DIFF) / 10000n;
        var num = Number(ms);
        if (!Number.isFinite(num) || num < -8640000000000000 || num > 8640000000000000) {
            return new Date(0);
        }
        return new Date(num);
    }

    function sanitizePath(rawPath, allowRoot) {
        if (rawPath === undefined || rawPath === null || rawPath === '') {
            if (allowRoot) return '/';
            throw new Error('File path must not be empty.');
        }
        if (typeof rawPath !== 'string') {
            throw new TypeError('File path must be a string.');
        }
        if (CONTROL_CHARS.test(rawPath)) {
            throw new Error('Invalid NTFS path: contains null byte or control character.');
        }
        if (/^[A-Za-z0-9]+:/.test(rawPath)) {
            throw new Error('Invalid NTFS path: drive prefixes are not allowed.');
        }

        var parts = rawPath.replace(/\\/g, '/').split('/');
        var clean = [];
        for (var i = 0; i < parts.length; i++) {
            var seg = parts[i];
            if (seg === '') continue;
            if (seg === '.' || seg === '..') {
                throw new Error('Invalid NTFS path: directory traversal ("." or "..") is not allowed.');
            }
            clean.push(seg);
        }

        if (clean.length === 0) {
            if (allowRoot) return '/';
            throw new Error('File path must specify a file or folder name.');
        }
        return '/' + clean.join('/');
    }

    function namespaceRank(ns) {
        if (ns === 1 || ns === 3) return 4; // Win32 / Win32+DOS
        if (ns === 0) return 3;             // POSIX
        if (ns === 2) return 1;             // DOS 8.3
        return 0;
    }

    function findNtfsVolumeSlice(diskBytes) {
        if (diskBytes.byteLength < 512) {
            throw new Error('Disk image is too small to contain an NTFS boot sector.');
        }
        if (readAscii(diskBytes, 3, 8) === 'NTFS    ' && diskBytes[510] === 0x55 && diskBytes[511] === 0xAA) {
            return diskBytes;
        }
        // MBR fallback for partitioned VeraCrypt NTFS containers (partition type 0x07)
        if (diskBytes[510] === 0x55 && diskBytes[511] === 0xAA) {
            var dv = new DataView(diskBytes.buffer, diskBytes.byteOffset, 512);
            for (var i = 0; i < 4; i++) {
                var off = 446 + i * 16;
                var status = diskBytes[off];
                var partType = diskBytes[off + 4];
                if (partType === 0x07 && (status === 0x00 || status === 0x80)) {
                    var lbaStart = dv.getUint32(off + 8, true);
                    var lbaCount = dv.getUint32(off + 12, true);
                    var byteStart = bigToSafeNumber(BigInt(lbaStart) * 512n, 'MBR partition offset');
                    var partBytes = bigToSafeNumber(BigInt(lbaCount) * 512n, 'MBR partition length');
                    if (lbaStart > 0 && lbaCount > 0 && byteStart + 512 <= diskBytes.byteLength) {
                        var subLen = Math.min(partBytes, diskBytes.byteLength - byteStart);
                        var sub = diskBytes.subarray(byteStart, byteStart + subLen);
                        if (readAscii(sub, 3, 8) === 'NTFS    ' && sub[510] === 0x55 && sub[511] === 0xAA) {
                            return sub;
                        }
                    }
                }
            }
        }
        throw new Error('Not a valid NTFS volume (missing "NTFS    " boot sector signature).');
    }

    function parseBootSector(volBytes) {
        var view = new DataView(volBytes.buffer, volBytes.byteOffset, 512);
        var bytesPerSector = view.getUint16(0x0B, true);
        if (bytesPerSector < 512 || bytesPerSector > 4096 || !isPowerOfTwo(bytesPerSector)) {
            throw new Error('Invalid NTFS bytesPerSector: ' + bytesPerSector);
        }

        var spcRaw = volBytes[0x0D];
        var bytesPerCluster;
        if (spcRaw === 0) {
            throw new Error('Invalid NTFS sectorsPerCluster: 0');
        } else if (spcRaw <= 128 && isPowerOfTwo(spcRaw)) {
            bytesPerCluster = spcRaw * bytesPerSector;
        } else if (spcRaw >= 0xF4) {
            // Negative signed 8-bit value means 2^(-n) bytes
            bytesPerCluster = 1 << (256 - spcRaw);
            if (bytesPerCluster < bytesPerSector) {
                throw new Error('Invalid NTFS sectorsPerCluster: cluster size (' + bytesPerCluster + ') is smaller than sector size (' + bytesPerSector + ').');
            }
        } else {
            throw new Error('Invalid NTFS sectorsPerCluster: ' + spcRaw);
        }

        var totalSectors = bigToSafeNumber(readU64LEBig(view, 0x28), 'totalSectors');
        var mftLcn = bigToSafeNumber(readU64LEBig(view, 0x30), 'mftLcn');
        var cprRaw = view.getInt8(0x40);
        var fileRecordSize;
        if (cprRaw > 0) {
            fileRecordSize = cprRaw * bytesPerCluster;
        } else if (cprRaw < 0 && -cprRaw <= 20) {
            fileRecordSize = 1 << (-cprRaw);
        } else {
            throw new Error('Invalid NTFS clustersPerFileRecord: ' + cprRaw);
        }

        var cibRaw = view.getInt8(0x44);
        var indexBufferSize;
        if (cibRaw > 0) {
            indexBufferSize = cibRaw * bytesPerCluster;
        } else if (cibRaw < 0 && -cibRaw <= 20) {
            indexBufferSize = 1 << (-cibRaw);
        } else {
            throw new Error('Invalid NTFS clustersPerIndexBuffer: ' + cibRaw);
        }

        if (fileRecordSize < 256 || fileRecordSize > 65536 || fileRecordSize % bytesPerSector !== 0) {
            throw new Error('Unsupported NTFS MFT record size: ' + fileRecordSize);
        }
        if (indexBufferSize < 512 || indexBufferSize > 65536 || indexBufferSize % bytesPerSector !== 0) {
            throw new Error('Unsupported NTFS index buffer size: ' + indexBufferSize);
        }
        var mftByteOffset = bigToSafeNumber(BigInt(mftLcn) * BigInt(bytesPerCluster), '$MFT byte offset');
        if (mftByteOffset < 0 || !Number.isSafeInteger(mftByteOffset + fileRecordSize) || mftByteOffset + fileRecordSize > volBytes.byteLength) {
            throw new Error('NTFS $MFT location is out of bounds (mftLcn=' + mftLcn + ').');
        }

        return {
            bytesPerSector: bytesPerSector,
            bytesPerCluster: bytesPerCluster,
            totalSectors: totalSectors,
            mftLcn: mftLcn,
            fileRecordSize: fileRecordSize,
            indexBufferSize: indexBufferSize,
            clustersPerIndexBuffer: cibRaw,
            indexVcnSize: cibRaw > 0 ? bytesPerCluster : bytesPerSector
        };
    }

    /**
     * Apply Update Sequence Array (USA) fixups on a fresh copy of a FILE or INDX record.
     * Never mutates caller's diskBytes.
     */
    function copyAndApplyFixups(sourceSlice, expectedMagic, bytesPerSector) {
        var buf = new Uint8Array(sourceSlice.byteLength);
        try {
            buf.set(sourceSlice);
            var magic = readAscii(buf, 0, 4);
            if (magic !== expectedMagic) {
                throw new Error('Invalid NTFS ' + expectedMagic + ' record signature (got "' + magic + '").');
            }
            var view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
            var usaOffset = view.getUint16(0x04, true);
            var usaCount = view.getUint16(0x06, true);

            if (usaCount < 2 || usaOffset < 8 || usaOffset + usaCount * 2 > buf.byteLength) {
                throw new Error('Invalid NTFS USA header in ' + expectedMagic + ' record.');
            }

            var seqNum = view.getUint16(usaOffset, true);
            var sectorCount = usaCount - 1;
            if (sectorCount * bytesPerSector > buf.byteLength) {
                throw new Error('NTFS USA entry count exceeds ' + expectedMagic + ' record size.');
            }

            for (var i = 1; i <= sectorCount; i++) {
                var endOff = i * bytesPerSector - 2;
                var actual = view.getUint16(endOff, true);
                if (actual !== seqNum) {
                    throw new Error(
                        'Corrupted NTFS USA fixup in ' + expectedMagic + ' record (sector ' + i +
                        ' expected 0x' + seqNum.toString(16) + ', got 0x' + actual.toString(16) + ').'
                    );
                }
                var origWord = view.getUint16(usaOffset + i * 2, true);
                view.setUint16(endOff, origWord, true);
            }
            return buf;
        } catch (err) {
            buf.fill(0);
            throw err;
        }
    }

    /**
     * Decode an NTFS non-resident data runlist into [{ vcn, count, lcn|null }].
     */
    function decodeRunlist(runBytes, startVcn) {
        var runs = [];
        var p = 0;
        var currentVcn = startVcn || 0;
        var prevLcn = 0n;

        while (p < runBytes.byteLength) {
            var header = runBytes[p++];
            if (header === 0) break;

            var lenSize = header & 0x0F;
            var offSize = (header >> 4) & 0x0F;
            if (lenSize === 0 || lenSize > 8 || offSize > 8) {
                throw new Error('Invalid NTFS data run header byte: 0x' + header.toString(16));
            }
            if (p + lenSize + offSize > runBytes.byteLength) {
                throw new Error('Truncated NTFS data runlist entry.');
            }

            var countBig = 0n;
            for (var i = 0; i < lenSize; i++) {
                countBig |= BigInt(runBytes[p + i]) << BigInt(i * 8);
            }
            p += lenSize;
            var count = bigToSafeNumber(countBig, 'run cluster count');

            var lcn = null;
            if (offSize > 0) {
                var deltaBig = 0n;
                for (var j = 0; j < offSize; j++) {
                    deltaBig |= BigInt(runBytes[p + j]) << BigInt(j * 8);
                }
                p += offSize;
                // Sign-extend delta from bit (offSize * 8 - 1)
                var signBit = 1n << BigInt(offSize * 8 - 1);
                if ((deltaBig & signBit) !== 0n) {
                    deltaBig -= 1n << BigInt(offSize * 8);
                }
                prevLcn += deltaBig;
                if (prevLcn < 0n) {
                    throw new Error('Invalid negative NTFS LCN in runlist.');
                }
                lcn = bigToSafeNumber(prevLcn, 'run LCN');
            }

            if (count > 0) {
                runs.push({ vcn: currentVcn, count: count, lcn: lcn });
                currentVcn += count;
            }
        }
        return runs;
    }

    function parseRecordAttributes(recordBuf) {
        var view = new DataView(recordBuf.buffer, recordBuf.byteOffset, recordBuf.byteLength);
        var firstAttrOff = view.getUint16(0x14, true);
        var recordFlags = view.getUint16(0x16, true);
        var bytesInUse = view.getUint32(0x18, true);
        var limit = bytesInUse > 0 && bytesInUse <= recordBuf.byteLength ? bytesInUse : recordBuf.byteLength;
        var attrs = [];
        var off = firstAttrOff;

        while (off + 8 <= limit) {
            var type = view.getUint32(off, true);
            if (type === ATTR_END || type === 0) break;

            var length = view.getUint32(off + 0x04, true);
            if (length < 16 || off + length > recordBuf.byteLength) {
                throw new Error('Corrupted NTFS attribute length in MFT record.');
            }

            var nonResident = recordBuf[off + 0x08] !== 0;
            var nameLength = recordBuf[off + 0x09];
            var nameOffset = view.getUint16(off + 0x0A, true);
            var attrFlags = view.getUint16(off + 0x0C, true);
            var attrId = view.getUint16(off + 0x0E, true);
            var name = '';
            if (nameLength > 0) {
                if (nameOffset + nameLength * 2 > length) {
                    throw new Error('Corrupted NTFS attribute name bounds.');
                }
                name = decodeUtf16Le(recordBuf, off + nameOffset, nameLength * 2);
            }

            if (!nonResident) {
                if (length < 24) {
                    throw new Error('Truncated resident NTFS attribute header.');
                }
                var contentLength = view.getUint32(off + 0x10, true);
                var contentOffset = view.getUint16(off + 0x14, true);
                if (contentOffset + contentLength > length) {
                    throw new Error('Corrupted resident NTFS attribute content bounds.');
                }
                var contentCopy = new Uint8Array(contentLength);
                contentCopy.set(recordBuf.subarray(off + contentOffset, off + contentOffset + contentLength));
                attrs.push({
                    type: type,
                    name: name,
                    nonResident: false,
                    flags: attrFlags,
                    attrId: attrId,
                    content: contentCopy
                });
            } else {
                if (length < 64) {
                    throw new Error('Truncated non-resident NTFS attribute header.');
                }
                var startVcn = bigToSafeNumber(readU64LEBig(view, off + 0x10), 'startVcn');
                var endVcn = bigToSafeNumber(readU64LEBig(view, off + 0x18), 'endVcn');
                var runListOffset = view.getUint16(off + 0x20, true);
                var compressionUnit = view.getUint16(off + 0x22, true);
                var allocatedSize = bigToSafeNumber(readU64LEBig(view, off + 0x28), 'allocatedSize');
                var dataSize = bigToSafeNumber(readU64LEBig(view, off + 0x30), 'dataSize');
                var initializedSize = bigToSafeNumber(readU64LEBig(view, off + 0x38), 'initializedSize');
                if (runListOffset > length) {
                    throw new Error('Invalid NTFS runlist offset.');
                }
                var runs = decodeRunlist(recordBuf.subarray(off + runListOffset, off + length), startVcn);
                attrs.push({
                    type: type,
                    name: name,
                    nonResident: true,
                    flags: attrFlags,
                    attrId: attrId,
                    startVcn: startVcn,
                    endVcn: endVcn,
                    compressionUnit: compressionUnit,
                    allocatedSize: allocatedSize,
                    dataSize: dataSize,
                    initializedSize: initializedSize,
                    runs: runs
                });
            }

            off += length;
        }

        return {
            recordFlags: recordFlags,
            attrs: attrs
        };
    }

    function readFromRunsInto(volBytes, bpc, runs, streamOffset, length, target) {
        if (length <= 0) return target;
        var bpcBig = BigInt(bpc);
        var startByteBig = BigInt(streamOffset);
        var endByteBig = startByteBig + BigInt(length);

        for (var i = 0; i < runs.length; i++) {
            var run = runs[i];
            var runStartBig = BigInt(run.vcn) * bpcBig;
            var runEndBig = (BigInt(run.vcn) + BigInt(run.count)) * bpcBig;
            if (runEndBig <= startByteBig) continue;
            if (runStartBig >= endByteBig) break;

            var copyStartBig = startByteBig > runStartBig ? startByteBig : runStartBig;
            var copyEndBig = endByteBig < runEndBig ? endByteBig : runEndBig;
            var copyLen = bigToSafeNumber(copyEndBig - copyStartBig, 'run copy length');
            var outOff = bigToSafeNumber(copyStartBig - startByteBig, 'run output offset');

            if (run.lcn !== null) {
                var diskOff = bigToSafeNumber(BigInt(run.lcn) * bpcBig + (copyStartBig - runStartBig), 'run disk offset');
                if (diskOff < 0 || !Number.isSafeInteger(diskOff + copyLen) || diskOff + copyLen > volBytes.byteLength) {
                    throw new Error('NTFS data run points beyond volume boundary (offset ' + diskOff + ').');
                }
                target.set(volBytes.subarray(diskOff, diskOff + copyLen), outOff);
            }
            // Sparse runs (lcn === null) remain zeros
        }
        return target;
    }

    function readFromRuns(volBytes, bpc, runs, streamOffset, length) {
        var out = new Uint8Array(length);
        try {
            return readFromRunsInto(volBytes, bpc, runs, streamOffset, length, out);
        } catch (err) {
            out.fill(0);
            throw err;
        }
    }

    function parseAttributeListEntries(listBytes) {
        var entries = [];
        var view = new DataView(listBytes.buffer, listBytes.byteOffset, listBytes.byteLength);
        var p = 0;
        while (p + 26 <= listBytes.byteLength) {
            var attrType = view.getUint32(p, true);
            var entryLen = view.getUint16(p + 0x04, true);
            if (entryLen < 26 || p + entryLen > listBytes.byteLength) {
                break;
            }
            var mftRefBig = readU64LEBig(view, p + 0x10);
            var mftRecNum = bigToSafeNumber(mftRefBig & REF_MASK, 'attribute list record ref');
            entries.push({
                type: attrType,
                recordNum: mftRecNum
            });
            p += entryLen;
        }
        return entries;
    }

    function parseFileNameStruct(bytes, offset, availableLen) {
        if (availableLen < 66) return null;
        var view = new DataView(bytes.buffer, bytes.byteOffset + offset, availableLen);
        var parentRef = bigToSafeNumber(readU64LEBig(view, 0x00) & REF_MASK, 'parentRef');
        var lastModified = filetimeToDate(readU64LEBig(view, 0x18));
        var realSize = bigToSafeNumber(readU64LEBig(view, 0x30), 'fileName realSize');
        var fileFlags = view.getUint32(0x38, true);
        var nameLen = bytes[offset + 0x40];
        var namespace = bytes[offset + 0x41];
        if (66 + nameLen * 2 > availableLen) return null;
        var name = decodeUtf16Le(bytes, offset + 0x42, nameLen * 2);
        return {
            parentRef: parentRef,
            lastModified: lastModified,
            realSize: realSize,
            fileFlags: fileFlags,
            namespace: namespace,
            name: name
        };
    }

    function parseStandardInfo(content) {
        if (content.byteLength < 36) {
            return { flags: 0, lastModified: new Date(0) };
        }
        var view = new DataView(content.buffer, content.byteOffset, content.byteLength);
        var lastModified = filetimeToDate(readU64LEBig(view, 0x08));
        var flags = view.getUint32(0x20, true);
        return { flags: flags, lastModified: lastModified };
    }

    function mergeNonResidentExtents(attrs, type, name) {
        var matching = [];
        for (var i = 0; i < attrs.length; i++) {
            var a = attrs[i];
            if (a.type === type && a.name === name && a.nonResident) {
                matching.push(a);
            }
        }
        if (matching.length === 0) return null;
        matching.sort(function (a, b) { return a.startVcn - b.startVcn; });
        var base = matching[0];
        if (base.startVcn !== 0) {
            throw new Error('NTFS non-resident attribute is missing base extent (startVcn=' + base.startVcn + ').');
        }
        var combinedFlags = 0;
        var allRuns = [];
        for (var j = 0; j < matching.length; j++) {
            combinedFlags |= matching[j].flags;
            var extRuns = matching[j].runs;
            for (var k = 0; k < extRuns.length; k++) {
                allRuns.push(extRuns[k]);
            }
        }
        allRuns.sort(function (a, b) { return a.vcn - b.vcn; });
        return {
            nonResident: true,
            flags: combinedFlags,
            compressionUnit: base.compressionUnit,
            dataSize: base.dataSize,
            initializedSize: base.initializedSize,
            runs: allRuns
        };
    }

    /**
     * Open a decrypted NTFS volume image in read-only mode.
     * @param {Uint8Array|ArrayBuffer} diskBytes
     * @param {object} [opts] { includeMetadata?: boolean }
     */
    function open(diskBytes, opts) {
        var options = opts || {};
        var includeMetadata = !!options.includeMetadata;
        var closed = false;
        var rawView = toUint8View(diskBytes);
        var volBytes = findNtfsVolumeSlice(rawView);
        var bpb = parseBootSector(volBytes);
        var bpc = bpb.bytesPerCluster;
        var recSize = bpb.fileRecordSize;
        var maxAttrListBytes = Math.min(volBytes.byteLength, HARD_MAX_ATTR_LIST_BYTES);
        var maxReadFileBytes = options.maxReadBytes !== undefined
            ? options.maxReadBytes
            : Math.min(volBytes.byteLength, HARD_MAX_READ_FILE_BYTES);

        // ── Bootstrap $MFT (record 0) ────────────────────────
        var mftRuns = [];
        var mftDataSize = 0;

        function computeMaxMftByte(runs) {
            var maxByte = 0n;
            var bpcBig = BigInt(bpc);
            for (var i = 0; i < runs.length; i++) {
                var endB = (BigInt(runs[i].vcn) + BigInt(runs[i].count)) * bpcBig;
                if (endB > maxByte) maxByte = endB;
            }
            return bigToSafeNumber(maxByte, 'maxMftByte');
        }

        function readMftRecordFromRuns(recNum) {
            var byteOff = bigToSafeNumber(BigInt(recNum) * BigInt(recSize), 'MFT record offset');
            var raw = readFromRuns(volBytes, bpc, mftRuns, byteOff, recSize);
            try {
                var magic = readAscii(raw, 0, 4);
                if (magic !== 'FILE') {
                    return null;
                }
                return copyAndApplyFixups(raw, 'FILE', bpb.bytesPerSector);
            } finally {
                raw.fill(0);
            }
        }

        function readAttrListBytes(al) {
            if (!al.nonResident) {
                return al.content;
            }
            if (!Number.isSafeInteger(al.dataSize) || al.dataSize < 0 || al.dataSize > maxAttrListBytes) {
                throw new Error(
                    'NTFS $ATTRIBUTE_LIST size (' + al.dataSize +
                    ' bytes) exceeds safe limit (' + maxAttrListBytes + ' bytes).'
                );
            }
            return readFromRuns(volBytes, bpc, al.runs, 0, al.dataSize);
        }

        function bootstrapMft() {
            var rec0Off = bigToSafeNumber(BigInt(bpb.mftLcn) * BigInt(bpc), '$MFT record 0 offset');
            var rec0Buf = copyAndApplyFixups(
                volBytes.subarray(rec0Off, rec0Off + recSize),
                'FILE',
                bpb.bytesPerSector
            );
            var allAttrs;
            try {
                var rec0Parsed = parseRecordAttributes(rec0Buf);
                allAttrs = rec0Parsed.attrs.slice();
            } finally {
                rec0Buf.fill(0);
            }

            var merged = mergeNonResidentExtents(allAttrs, ATTR_DATA, '');
            if (!merged || merged.runs.length === 0) {
                throw new Error('NTFS $MFT record 0 is missing its non-resident $DATA runlist.');
            }
            mftRuns = merged.runs;
            mftDataSize = merged.dataSize;
            var maxMftByte = computeMaxMftByte(mftRuns);

            // If $MFT itself uses an $ATTRIBUTE_LIST, read extension records using runs collected so far
            var attrListAttrs = allAttrs.filter(function (a) { return a.type === ATTR_ATTRIBUTE_LIST; });
            if (attrListAttrs.length > 0) {
                var visited = { 0: true };
                var listEntries = [];
                for (var i = 0; i < attrListAttrs.length; i++) {
                    var al = attrListAttrs[i];
                    var alBytes = readAttrListBytes(al);
                    try {
                        var parsedEntries = parseAttributeListEntries(alBytes);
                        for (var j = 0; j < parsedEntries.length; j++) {
                            listEntries.push(parsedEntries[j]);
                        }
                    } finally {
                        if (al.nonResident) alBytes.fill(0);
                    }
                }
                var extAdded = false;
                var extCount = 0;
                for (var k = 0; k < listEntries.length; k++) {
                    if (extCount >= MAX_ATTR_LIST_RECORDS) break;
                    var extRecNum = listEntries[k].recordNum;
                    if (visited[extRecNum]) continue;
                    visited[extRecNum] = true;
                    extCount++;
                    var extOff = bigToSafeNumber(BigInt(extRecNum) * BigInt(recSize), 'MFT ext record offset');
                    if (extOff + recSize > mftDataSize && extOff >= maxMftByte) {
                        continue;
                    }
                    var extBuf = null;
                    try {
                        extBuf = readMftRecordFromRuns(extRecNum);
                        if (extBuf) {
                            var extParsed = parseRecordAttributes(extBuf);
                            for (var x = 0; x < extParsed.attrs.length; x++) {
                                if (extParsed.attrs[x].type === ATTR_DATA && extParsed.attrs[x].name === '') {
                                    allAttrs.push(extParsed.attrs[x]);
                                    extAdded = true;
                                }
                            }
                        }
                    } catch (_) {
                        // Skip unreadable extension records during bootstrap
                    } finally {
                        if (extBuf) extBuf.fill(0);
                    }
                }
                if (extAdded) {
                    var updated = mergeNonResidentExtents(allAttrs, ATTR_DATA, '');
                    if (updated) {
                        mftRuns = updated.runs;
                        if (updated.dataSize > mftDataSize) {
                            mftDataSize = updated.dataSize;
                        }
                    }
                }
            }
        }

        bootstrapMft();

        function ensureOpen() {
            if (closed) {
                throw new Error('NTFS volume handle has been closed.');
            }
        }

        function readRecordWithAttrs(recNum) {
            var baseBuf = readMftRecordFromRuns(recNum);
            if (!baseBuf) {
                throw new Error('NTFS MFT record #' + recNum + ' is missing or invalid.');
            }
            var baseParsed;
            try {
                baseParsed = parseRecordAttributes(baseBuf);
            } finally {
                baseBuf.fill(0);
            }
            var allAttrs = baseParsed.attrs.slice();

            // Expand $ATTRIBUTE_LIST extension records (bounded)
            var attrLists = allAttrs.filter(function (a) { return a.type === ATTR_ATTRIBUTE_LIST; });
            if (attrLists.length > 0) {
                var visited = {};
                visited[recNum] = true;
                var extCount = 0;
                for (var i = 0; i < attrLists.length; i++) {
                    var al = attrLists[i];
                    var alBytes = readAttrListBytes(al);
                    var entries;
                    try {
                        entries = parseAttributeListEntries(alBytes);
                    } finally {
                        if (al.nonResident) alBytes.fill(0);
                    }
                    for (var j = 0; j < entries.length; j++) {
                        if (extCount >= MAX_ATTR_LIST_RECORDS) {
                            throw new Error('NTFS $ATTRIBUTE_LIST exceeds safe extension record limit (' + MAX_ATTR_LIST_RECORDS + ').');
                        }
                        var extNum = entries[j].recordNum;
                        if (visited[extNum]) continue;
                        visited[extNum] = true;
                        extCount++;
                        var extBuf = readMftRecordFromRuns(extNum);
                        if (!extBuf) continue;
                        try {
                            var extParsed = parseRecordAttributes(extBuf);
                            for (var k = 0; k < extParsed.attrs.length; k++) {
                                allAttrs.push(extParsed.attrs[k]);
                            }
                        } finally {
                            extBuf.fill(0);
                        }
                    }
                }
            }

            return {
                recordFlags: baseParsed.recordFlags,
                inUse: (baseParsed.recordFlags & MFT_FLAG_IN_USE) !== 0,
                isDirectory: (baseParsed.recordFlags & MFT_FLAG_DIRECTORY) !== 0,
                attrs: allAttrs
            };
        }

        function getRecordMetadata(recNum) {
            var rec = readRecordWithAttrs(recNum);
            var stdFlags = 0;
            var stdDate = null;
            var dataSize = 0;
            var isCompressed = false;
            var isEncrypted = false;
            var bestName = null;
            var bestRank = -1;

            for (var i = 0; i < rec.attrs.length; i++) {
                var a = rec.attrs[i];
                if (a.type === ATTR_STANDARD_INFO && !a.nonResident) {
                    var si = parseStandardInfo(a.content);
                    stdFlags = si.flags;
                    stdDate = si.lastModified;
                    if ((si.flags & FILE_ATTR_ENCRYPTED) !== 0) isEncrypted = true;
                } else if (a.type === ATTR_FILE_NAME && !a.nonResident) {
                    var fn = parseFileNameStruct(a.content, 0, a.content.byteLength);
                    if (fn) {
                        var rank = namespaceRank(fn.namespace);
                        if (rank > bestRank) {
                            bestRank = rank;
                            bestName = fn;
                        }
                    }
                }
            }

            // Unnamed $DATA attribute determines real file size & stream flags
            var resData = null;
            for (var j = 0; j < rec.attrs.length; j++) {
                var da = rec.attrs[j];
                if (da.type === ATTR_DATA && da.name === '' && !da.nonResident) {
                    resData = da;
                    break;
                }
            }
            if (resData) {
                dataSize = resData.content.byteLength;
                if ((resData.flags & ATTR_FLAG_ENCRYPTED) !== 0) isEncrypted = true;
            } else {
                var nrData = mergeNonResidentExtents(rec.attrs, ATTR_DATA, '');
                if (nrData) {
                    dataSize = nrData.dataSize;
                    if ((nrData.flags & ATTR_FLAG_ENCRYPTED) !== 0) isEncrypted = true;
                    if (
                        (nrData.flags & ATTR_FLAG_COMPRESSED) !== 0 ||
                        ((stdFlags & FILE_ATTR_COMPRESSED) !== 0 && (nrData.flags & ATTR_FLAG_SPARSE) === 0)
                    ) {
                        isCompressed = true;
                    }
                }
            }

            return {
                recordNum: recNum,
                isDirectory: rec.isDirectory,
                size: rec.isDirectory ? 0 : dataSize,
                date: stdDate || (bestName ? bestName.lastModified : new Date(0)),
                attrib: stdFlags,
                isCompressed: isCompressed,
                isEncrypted: isEncrypted,
                name: bestName ? bestName.name : ''
            };
        }

        function readDirectoryEntries(dirRecNum, parentPath) {
            var rec = readRecordWithAttrs(dirRecNum);
            if (!rec.isDirectory) {
                throw new Error('Path "' + parentPath + '" is not a directory.');
            }

            var indexRoot = null;
            for (var i = 0; i < rec.attrs.length; i++) {
                if (rec.attrs[i].type === ATTR_INDEX_ROOT && rec.attrs[i].name === '$I30' && !rec.attrs[i].nonResident) {
                    indexRoot = rec.attrs[i];
                    break;
                }
            }
            if (!indexRoot) {
                throw new Error('NTFS directory "' + parentPath + '" is missing $INDEX_ROOT ($I30).');
            }

            var irBytes = indexRoot.content;
            if (irBytes.byteLength < 32) {
                throw new Error('Truncated NTFS $INDEX_ROOT header.');
            }
            var irView = new DataView(irBytes.buffer, irBytes.byteOffset, irBytes.byteLength);
            var indexBlockSize = irView.getUint32(0x08, true);
            var irCib = irView.getInt8(0x0C);
            var idxVcnSize = irCib > 0 ? bpc : (bpb.indexVcnSize || bpb.bytesPerSector);
            if (indexBlockSize < 512 || indexBlockSize > 65536 || indexBlockSize % bpb.bytesPerSector !== 0) {
                throw new Error('Unsupported NTFS index block size in $INDEX_ROOT: ' + indexBlockSize);
            }

            var indexAlloc = mergeNonResidentExtents(rec.attrs, ATTR_INDEX_ALLOCATION, '$I30');
            var visitedVcns = {};
            var visitedIndxCount = 0;
            var entryMap = {}; // mftRecNum -> { recordNum, name, rank, size, isDirectory, date, attrib }
            var entryCount = 0;

            function walkIndexIterative(rootBuf, rootHdrOffset, rootMaxLen) {
                var stack = [{
                    buf: rootBuf,
                    hdrOffset: rootHdrOffset,
                    maxLen: rootMaxLen,
                    depth: 0,
                    ownsBuf: false
                }];

                while (stack.length > 0) {
                    var frame = stack.pop();
                    var buf = frame.buf;
                    var hdrOffset = frame.hdrOffset;
                    var maxLen = frame.maxLen;
                    try {
                        if (hdrOffset + 16 > maxLen) continue;
                        var view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
                        var entriesRelOff = view.getUint32(hdrOffset + 0x00, true);
                        var totalSize = view.getUint32(hdrOffset + 0x04, true);
                        if (entriesRelOff < 16 || entriesRelOff > totalSize) {
                            continue;
                        }
                        var pos = hdrOffset + entriesRelOff;
                        var end = Math.min(hdrOffset + totalSize, maxLen);

                        while (pos + 16 <= end) {
                            var mftRefBig = readU64LEBig(view, pos);
                            var entryLen = view.getUint16(pos + 0x08, true);
                            var keyLen = view.getUint16(pos + 0x0A, true);
                            var entryFlags = view.getUint16(pos + 0x0C, true);

                            if (entryLen < 16 || pos + entryLen > end) {
                                break;
                            }

                            // Push child INDX block for iterative traversal
                            if ((entryFlags & INDEX_ENTRY_NODE) !== 0 && indexAlloc && entryLen >= 24) {
                                if (frame.depth + 1 > MAX_INDEX_DEPTH) {
                                    throw new Error('NTFS directory index B-tree exceeds maximum safe depth (' + MAX_INDEX_DEPTH + ').');
                                }
                                var childVcn = bigToSafeNumber(readU64LEBig(view, pos + entryLen - 8), 'index childVcn');
                                if (!visitedVcns[childVcn]) {
                                    if (visitedIndxCount >= MAX_INDX_BLOCKS) {
                                        throw new Error('NTFS directory exceeds maximum safe INDX block count (' + MAX_INDX_BLOCKS + ').');
                                    }
                                    visitedVcns[childVcn] = true;
                                    visitedIndxCount++;
                                    var byteOff = bigToSafeNumber(BigInt(childVcn) * BigInt(idxVcnSize), 'INDX byte offset');
                                    if (byteOff + indexBlockSize <= indexAlloc.dataSize) {
                                        var rawIndx = readFromRuns(volBytes, bpc, indexAlloc.runs, byteOff, indexBlockSize);
                                        var fixedIndx = null;
                                        try {
                                            if (readAscii(rawIndx, 0, 4) === 'INDX') {
                                                fixedIndx = copyAndApplyFixups(rawIndx, 'INDX', bpb.bytesPerSector);
                                            }
                                        } finally {
                                            rawIndx.fill(0);
                                        }
                                        if (fixedIndx) {
                                            stack.push({
                                                buf: fixedIndx,
                                                hdrOffset: 0x18,
                                                maxLen: fixedIndx.byteLength,
                                                depth: frame.depth + 1,
                                                ownsBuf: true
                                            });
                                        }
                                    }
                                }
                            }

                            if ((entryFlags & INDEX_ENTRY_END) !== 0) {
                                break;
                            }

                            if (keyLen >= 66 && 0x10 + keyLen <= entryLen) {
                                var recNum = bigToSafeNumber(mftRefBig & REF_MASK, 'index mftRef');
                                var fn = parseFileNameStruct(buf, pos + 0x10, keyLen);
                                if (fn && fn.name && fn.name !== '.' && fn.name !== '..') {
                                    var skipMeta = !includeMetadata && dirRecNum === MFT_REC_ROOT && recNum < MFT_FIRST_USER_RECORD;
                                    if (!skipMeta) {
                                        var rank = namespaceRank(fn.namespace);
                                        var existing = entryMap[recNum];
                                        if (!existing) {
                                            if (entryCount >= MAX_DIR_ENTRIES) {
                                                throw new Error('NTFS directory exceeds maximum safe entry count (' + MAX_DIR_ENTRIES + ').');
                                            }
                                            entryCount++;
                                        }
                                        if (!existing || rank > existing.rank) {
                                            var isDir = (fn.fileFlags & FILE_ATTR_DIRECTORY) !== 0;
                                            entryMap[recNum] = {
                                                recordNum: recNum,
                                                name: fn.name,
                                                rank: rank,
                                                size: isDir ? 0 : fn.realSize,
                                                isDirectory: isDir,
                                                date: fn.lastModified,
                                                attrib: fn.fileFlags
                                            };
                                        }
                                    }
                                }
                            }

                            pos += entryLen;
                        }
                    } finally {
                        if (frame.ownsBuf && buf) {
                            buf.fill(0);
                        }
                    }
                }
            }

            walkIndexIterative(irBytes, 0x10, irBytes.byteLength);

            var metaCache = {};
            var results = [];
            var keys = Object.keys(entryMap);
            for (var k = 0; k < keys.length; k++) {
                var item = entryMap[keys[k]];
                var fullPath = parentPath === '/' ? '/' + item.name : parentPath + '/' + item.name;
                // Enrich size/directory flag/date from actual MFT record (cached per directory walk)
                var size = item.size;
                var isDir = item.isDirectory;
                var date = item.date;
                var attrib = item.attrib;
                try {
                    var meta = metaCache[item.recordNum];
                    if (meta === undefined) {
                        meta = getRecordMetadata(item.recordNum);
                        metaCache[item.recordNum] = meta;
                    }
                    if (meta) {
                        isDir = meta.isDirectory;
                        size = meta.size;
                        date = meta.date;
                        attrib = meta.attrib;
                    }
                } catch (_) {
                    metaCache[item.recordNum] = null;
                    // Keep index entry values if record cannot be read
                }
                results.push({
                    name: item.name,
                    path: fullPath,
                    size: size,
                    isDirectory: isDir,
                    date: date,
                    attrib: attrib,
                    recordNum: item.recordNum
                });
            }

            results.sort(function (a, b) {
                if (a.isDirectory !== b.isDirectory) {
                    return a.isDirectory ? -1 : 1;
                }
                return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
            });
            return results;
        }

        function resolvePathToRecord(rawPath, allowRoot) {
            var clean = sanitizePath(rawPath, allowRoot);
            if (clean === '/') {
                return { recordNum: MFT_REC_ROOT, path: '/', isDirectory: true };
            }
            var parts = clean.slice(1).split('/');
            var currentRec = MFT_REC_ROOT;
            var currentPath = '/';

            for (var i = 0; i < parts.length; i++) {
                var targetLower = parts[i].toLowerCase();
                var entries = readDirectoryEntries(currentRec, currentPath);
                var match = null;
                for (var j = 0; j < entries.length; j++) {
                    if (entries[j].name.toLowerCase() === targetLower) {
                        match = entries[j];
                        break;
                    }
                }
                if (!match) {
                    throw new Error('File or folder not found: ' + clean);
                }
                currentRec = match.recordNum;
                currentPath = match.path;
                if (i < parts.length - 1 && !match.isDirectory) {
                    throw new Error('Path component is not a directory: ' + match.path);
                }
            }
            return { recordNum: currentRec, path: currentPath };
        }

        // Read optional NTFS volume label from record 3 ($Volume) $VOLUME_NAME (0x60)
        var label = '';
        try {
            var volRec = readRecordWithAttrs(MFT_REC_VOLUME);
            for (var vi = 0; vi < volRec.attrs.length; vi++) {
                var va = volRec.attrs[vi];
                if (va.type === ATTR_VOLUME_NAME && !va.nonResident && va.content.byteLength > 0) {
                    label = decodeUtf16Le(va.content, 0, va.content.byteLength);
                    break;
                }
            }
        } catch (_) {
            label = '';
        }

        return {
            fsType: 'ntfs',
            readOnly: true,
            label: label,

            listFiles: function (dir) {
                ensureOpen();
                var resolved = resolvePathToRecord(dir || '/', true);
                return readDirectoryEntries(resolved.recordNum, resolved.path).map(function (e) {
                    return {
                        name: e.name,
                        path: e.path,
                        size: e.size,
                        isDirectory: e.isDirectory,
                        date: e.date,
                        attrib: e.attrib
                    };
                });
            },

            readFile: function (filePath) {
                ensureOpen();
                var cleanPath = sanitizePath(filePath, false);
                var resolved = resolvePathToRecord(cleanPath, false);
                var rec = readRecordWithAttrs(resolved.recordNum);
                if (rec.isDirectory) {
                    throw new Error('Cannot read directory as file: ' + cleanPath);
                }

                var stdFlags = 0;
                for (var s = 0; s < rec.attrs.length; s++) {
                    if (rec.attrs[s].type === ATTR_STANDARD_INFO && !rec.attrs[s].nonResident) {
                        stdFlags = parseStandardInfo(rec.attrs[s].content).flags;
                        break;
                    }
                }
                if ((stdFlags & FILE_ATTR_ENCRYPTED) !== 0) {
                    throw new Error(
                        'Cannot read "' + cleanPath + '": file is encrypted with Windows EFS (Encrypting File System). ' +
                        'Export the decrypted .img image or disable EFS in Windows.'
                    );
                }

                // Prefer resident unnamed $DATA
                for (var i = 0; i < rec.attrs.length; i++) {
                    var a = rec.attrs[i];
                    if (a.type === ATTR_DATA && a.name === '' && !a.nonResident) {
                        if ((a.flags & ATTR_FLAG_ENCRYPTED) !== 0) {
                            throw new Error(
                                'Cannot read "' + cleanPath + '": stream is encrypted with Windows EFS.'
                            );
                        }
                        var outRes = new Uint8Array(a.content.byteLength);
                        outRes.set(a.content);
                        return outRes;
                    }
                }

                // Non-resident unnamed $DATA (supports multi-extent via $ATTRIBUTE_LIST)
                var dataStream = mergeNonResidentExtents(rec.attrs, ATTR_DATA, '');
                if (!dataStream) {
                    return new Uint8Array(0);
                }
                if ((dataStream.flags & ATTR_FLAG_ENCRYPTED) !== 0) {
                    throw new Error(
                        'Cannot read "' + cleanPath + '": stream is encrypted with Windows EFS.'
                    );
                }
                if (
                    (dataStream.flags & ATTR_FLAG_COMPRESSED) !== 0 ||
                    ((stdFlags & FILE_ATTR_COMPRESSED) !== 0 && (dataStream.flags & ATTR_FLAG_SPARSE) === 0)
                ) {
                    throw new Error(
                        'Cannot read "' + cleanPath + '": file uses NTFS compression (LZNT1), which is not supported in the browser. ' +
                        'Export the decrypted .img image to inspect or extract it locally.'
                    );
                }

                var dataSize = dataStream.dataSize;
                if (!Number.isSafeInteger(dataSize) || dataSize < 0 || dataSize > maxReadFileBytes) {
                    throw new Error(
                        'Refusing to read "' + cleanPath + '": reported size (' + dataSize +
                        ' bytes) exceeds safe limit (' + maxReadFileBytes + ' bytes).'
                    );
                }
                var initSize = Math.min(dataStream.initializedSize, dataSize);
                if (dataSize === 0) {
                    return new Uint8Array(0);
                }

                var out = new Uint8Array(dataSize);
                try {
                    if (initSize > 0) {
                        readFromRunsInto(volBytes, bpc, dataStream.runs, 0, initSize, out.subarray(0, initSize));
                    }
                    // Bytes from initSize..dataSize remain 0
                    return out;
                } catch (err) {
                    out.fill(0);
                    throw err;
                }
            },

            close: function () {
                if (closed) return;
                closed = true;
                volBytes = null;
                rawView = null;
                mftRuns = [];
            }
        };
    }

    return {
        open: open,
        sanitizePath: sanitizePath
    };
});
