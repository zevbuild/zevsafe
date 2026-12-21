/**
 * ZevSafe VeraCrypt — FAT12 / FAT16 / FAT32 / exFAT Volume Wrapper
 * (js/veracrypt/fat-volume.js)
 *
 * Wraps the vendored offline fatfs-wasm loader (js/veracrypt/vendor/fatfs.js)
 * with filesystem detection, superfloppy (SFD) formatting, strict path
 * sanitization, Unicode LFN support, and memory zeroization on close.
 *
 * Exposes window.ZevVeraCryptFat (browser) and module.exports (Node.js).
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        var fatfsMod = require('./vendor/fatfs.js');
        module.exports = factory(fatfsMod);
    } else {
        root.ZevVeraCryptFat = factory(root['fatfs-wasm']);
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (FatFsLib) {
    'use strict';

    var SECTOR_SIZE = 512;
    var MIN_FAT_BYTES = 256 * 1024;                    // 256 KB
    var MIN_EXFAT_BYTES = 2 * 1024 * 1024;             // 2 MB (FatFs f_mkfs minimum)
    var MIN_FAT32_BYTES = 33 * 1024 * 1024 - 262144;   // ~32.75 MB (33 MB container minus headers)
    var AUTO_FAT32_THRESHOLD = 33 * 1024 * 1024;       // Auto picks FAT16 < 33 MB, FAT32 >= 33 MB

    var BROWSABLE_TYPES = {
        fat12: true,
        fat16: true,
        fat32: true,
        exfat: true
    };

    var INVALID_NAME_CHARS = /[<>:"|?*]/;
    var CONTROL_CHARS = /[\x00-\x1f\x7f]/;

    function getFatFs() {
        var lib = FatFsLib || (typeof globalThis !== 'undefined' && globalThis['fatfs-wasm']);
        if (!lib || !lib.FatFsDisk) {
            throw new Error('FatFS WebAssembly library is not loaded. Ensure js/veracrypt/vendor/fatfs.js is included.');
        }
        return lib;
    }

    function readAscii(bytes, offset, length) {
        var out = '';
        for (var i = 0; i < length && offset + i < bytes.length; i++) {
            out += String.fromCharCode(bytes[offset + i]);
        }
        return out;
    }

    function isPowerOfTwo(n) {
        return n > 0 && (n & (n - 1)) === 0;
    }

    function toUint8Array(input, copyIfView) {
        if (input instanceof Uint8Array) {
            return copyIfView ? new Uint8Array(input) : input;
        }
        if (input instanceof ArrayBuffer) {
            return new Uint8Array(input);
        }
        if (ArrayBuffer.isView(input)) {
            return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        }
        throw new TypeError('Expected Uint8Array or ArrayBuffer');
    }

    function inspectBootSector(bytes, depth) {
        if (!bytes || bytes.length < SECTOR_SIZE) {
            return 'unknown';
        }
        if (bytes[510] !== 0x55 || bytes[511] !== 0xAA) {
            return 'unknown';
        }

        // Check exFAT and NTFS OEM signatures first
        var oemId = readAscii(bytes, 3, 8);
        if (oemId === 'EXFAT   ') {
            return 'exfat';
        }
        if (oemId === 'NTFS    ') {
            return 'ntfs';
        }

        // Check FAT12 / FAT16 / FAT32 BPB
        var hasJump =
            (bytes[0] === 0xEB && bytes[2] === 0x90) ||
            bytes[0] === 0xE9;

        var view = new DataView(bytes.buffer, bytes.byteOffset, SECTOR_SIZE);
        var bytesPerSector = view.getUint16(11, true);
        var sectorsPerCluster = bytes[13];
        var reservedSectors = view.getUint16(14, true);
        var numFats = bytes[16];
        var rootEntryCount = view.getUint16(17, true);
        var totalSectors16 = view.getUint16(19, true);
        var media = bytes[21];
        var fatSize16 = view.getUint16(22, true);
        var totalSectors32 = view.getUint32(32, true);
        var fatSize32 = view.getUint32(36, true);

        var validMedia = media === 0xF0 || media >= 0xF8;
        var validBpb =
            hasJump &&
            bytesPerSector >= 512 &&
            bytesPerSector <= 4096 &&
            isPowerOfTwo(bytesPerSector) &&
            sectorsPerCluster >= 1 &&
            sectorsPerCluster <= 128 &&
            isPowerOfTwo(sectorsPerCluster) &&
            reservedSectors > 0 &&
            numFats >= 1 &&
            numFats <= 4 &&
            validMedia;

        if (validBpb) {
            var fatSize = fatSize16 !== 0 ? fatSize16 : fatSize32;
            var totalSectors = totalSectors16 !== 0 ? totalSectors16 : totalSectors32;
            var rootDirSectors = Math.floor(((rootEntryCount * 32) + (bytesPerSector - 1)) / bytesPerSector);
            if (fatSize > 0 && totalSectors > 0) {
                var dataSectors = totalSectors - (reservedSectors + (numFats * fatSize) + rootDirSectors);
                if (dataSectors > 0) {
                    var clusterCount = Math.floor(dataSectors / sectorsPerCluster);
                    if (fatSize16 === 0 && fatSize32 > 0 && clusterCount >= 65525) {
                        return 'fat32';
                    }
                    if (clusterCount < 4085) {
                        return 'fat12';
                    }
                    if (clusterCount < 65525) {
                        return 'fat16';
                    }
                    return 'fat32';
                }
            }
        }

        // Fallback: check MBR partition table (up to 1 level deep)
        if (depth === 0) {
            for (var i = 0; i < 4; i++) {
                var entryOff = 446 + i * 16;
                var status = bytes[entryOff];
                var partType = bytes[entryOff + 4];
                if (partType === 0 || (status !== 0x00 && status !== 0x80)) {
                    continue;
                }
                var lbaStart = view.getUint32(entryOff + 8, true);
                var lbaCount = view.getUint32(entryOff + 12, true);
                if (lbaStart > 0 && lbaCount > 0) {
                    var byteStart = lbaStart * SECTOR_SIZE;
                    if (byteStart + SECTOR_SIZE <= bytes.length) {
                        var inner = inspectBootSector(bytes.subarray(byteStart), 1);
                        if (inner !== 'unknown') {
                            return inner;
                        }
                    }
                    if (partType === 0x07) return 'ntfs';
                    if (partType === 0x01) return 'fat12';
                    if (partType === 0x04 || partType === 0x06 || partType === 0x0E) return 'fat16';
                    if (partType === 0x0B || partType === 0x0C) return 'fat32';
                }
            }
        }

        return 'unknown';
    }

    /**
     * Detect filesystem type from a decrypted volume image buffer.
     * @param {Uint8Array|ArrayBuffer} diskBytes
     * @returns {'fat12'|'fat16'|'fat32'|'exfat'|'ntfs'|'unknown'}
     */
    function detectFilesystem(diskBytes) {
        if (!diskBytes) return 'unknown';
        var bytes = toUint8Array(diskBytes, false);
        return inspectBootSector(bytes, 0);
    }

    function isBrowsableFilesystem(fsType) {
        return !!BROWSABLE_TYPES[String(fsType || '').toLowerCase()];
    }

    /**
     * Sanitize and validate a path inside the FAT/exFAT volume.
     * Rejects null bytes, control chars, '..', '.', drive prefixes, and invalid FAT chars.
     * @param {string} rawPath
     * @param {boolean} allowRoot
     * @returns {string} normalized path with leading '/' (e.g. '/' or '/Docs/report.txt')
     */
    function sanitizePath(rawPath, allowRoot) {
        if (rawPath === undefined || rawPath === null || rawPath === '') {
            if (allowRoot) return '/';
            throw new Error('File path must not be empty.');
        }
        if (typeof rawPath !== 'string') {
            throw new TypeError('File path must be a string.');
        }
        if (CONTROL_CHARS.test(rawPath)) {
            throw new Error('Invalid path: contains null byte or control character.');
        }
        // Reject Windows drive prefix like "C:" or "0:"
        if (/^[A-Za-z0-9]+:/.test(rawPath)) {
            throw new Error('Invalid path: drive prefixes are not allowed.');
        }

        var normalized = rawPath.replace(/\\/g, '/');
        var rawParts = normalized.split('/');
        var cleanParts = [];

        for (var i = 0; i < rawParts.length; i++) {
            var seg = rawParts[i];
            if (seg === '') {
                continue;
            }
            if (seg === '.' || seg === '..') {
                throw new Error('Invalid path: directory traversal ("." or "..") is not allowed.');
            }
            if (INVALID_NAME_CHARS.test(seg)) {
                throw new Error('Invalid path segment "' + seg + '": contains disallowed FAT character.');
            }
            // Disallow trailing dots or spaces on FAT segments (breaks Windows/DOS compatibility)
            if (seg.charAt(seg.length - 1) === ' ' || seg.charAt(seg.length - 1) === '.') {
                throw new Error('Invalid path segment "' + seg + '": cannot end with a space or dot.');
            }
            if (seg.length > 255) {
                throw new Error('Invalid path segment: exceeds maximum length of 255 characters.');
            }
            cleanParts.push(seg);
        }

        if (cleanParts.length === 0) {
            if (allowRoot) return '/';
            throw new Error('File path must specify a file or folder name.');
        }

        return '/' + cleanParts.join('/');
    }

    function sanitizeLabel(label, fsType) {
        if (label === undefined || label === null) return '';
        var str = String(label).trim();
        if (!str) return '';
        if (CONTROL_CHARS.test(str)) {
            throw new Error('Volume label contains invalid control characters.');
        }
        if (/[<>:"/\\|?*.,;+=\[\]]/.test(str)) {
            throw new Error('Volume label contains disallowed characters.');
        }
        var maxLen = String(fsType || '').toLowerCase() === 'exfat' ? 15 : 11;
        if (str.length > maxLen) {
            str = str.slice(0, maxLen).trim();
        }
        return str;
    }

    /**
     * Create and format a new raw (superfloppy / SFD) FAT or exFAT volume image.
     * @param {number} sizeBytes Total image size in bytes (multiple of 512).
     * @param {'auto'|'fat16'|'fat32'|'exfat'} [fsType='auto']
     * @param {string} [label=''] Optional volume label (max 11 chars).
     * @param {object} [opts] Optional FatFsDisk.create options (e.g., wasmUrl, wasmBytes).
     * @returns {Promise<Uint8Array>}
     */
    async function format(sizeBytes, fsType, label, opts) {
        if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes % SECTOR_SIZE !== 0) {
            throw new Error('Volume data size must be a positive multiple of 512 bytes.');
        }

        var lib = getFatFs();
        var requested = String(fsType || 'auto').toLowerCase();
        var chosen;

        if (requested === 'auto') {
            chosen = sizeBytes < AUTO_FAT32_THRESHOLD ? 'fat16' : 'fat32';
        } else if (requested === 'fat' || requested === 'fat12' || requested === 'fat16') {
            chosen = 'fat16';
        } else if (requested === 'fat32') {
            chosen = 'fat32';
        } else if (requested === 'exfat') {
            chosen = 'exfat';
        } else {
            throw new Error('Unsupported filesystem type "' + requested + '". Use auto, fat16, fat32, or exfat.');
        }

        var fmtFlag;
        var nFat = 2;

        if (chosen === 'fat16') {
            if (sizeBytes < MIN_FAT_BYTES) {
                throw new Error('FAT volume requires at least ' + (MIN_FAT_BYTES / 1024) + ' KB of data space.');
            }
            fmtFlag = lib.FatFsFormat.FAT | lib.FatFsFormat.SFD;
        } else if (chosen === 'fat32') {
            if (sizeBytes < MIN_FAT32_BYTES) {
                throw new Error(
                    'FAT32 requires at least 33 MB of data space (selected: ' +
                    (sizeBytes / (1024 * 1024)).toFixed(2) +
                    ' MB). Choose Auto or FAT16, or increase container size to 34 MB or larger.'
                );
            }
            fmtFlag = lib.FatFsFormat.FAT32 | lib.FatFsFormat.SFD;
        } else {
            if (sizeBytes < MIN_EXFAT_BYTES) {
                throw new Error(
                    'exFAT requires at least 2 MB of data space (selected: ' +
                    (sizeBytes / (1024 * 1024)).toFixed(2) +
                    ' MB). Choose Auto or FAT16, or increase container size to 3 MB or larger.'
                );
            }
            fmtFlag = lib.FatFsFormat.EXFAT | lib.FatFsFormat.SFD;
            nFat = 0; // exFAT manages its own FAT count
        }

        var cleanLabel = sanitizeLabel(label, chosen);
        var diskBytes;
        try {
            diskBytes = new Uint8Array(sizeBytes);
        } catch (err) {
            throw new Error(
                'Failed to allocate ' + Math.round(sizeBytes / (1024 * 1024)) +
                ' MB in memory for the filesystem. Try a smaller container size.'
            );
        }

        var createOpts = Object.assign({ sectorSize: SECTOR_SIZE, exfat: true }, opts || {});
        var disk = await lib.FatFsDisk.create(diskBytes, createOpts);
        var mounted = false;
        try {
            disk.mkfs({
                fmt: fmtFlag,
                nFat: nFat
            });
            if (cleanLabel) {
                disk.mount('', 1);
                mounted = true;
                disk.setLabel(cleanLabel);
                disk.unmount('');
                mounted = false;
            }
            return diskBytes;
        } catch (err) {
            if (mounted) {
                try { disk.unmount(''); } catch (_) {}
            }
            throw new Error('Failed to format ' + chosen.toUpperCase() + ' filesystem: ' + (err && err.message ? err.message : String(err)));
        } finally {
            try { disk.wipeMemory(); } catch (_) {}
        }
    }

    /**
     * Mount an existing FAT12 / FAT16 / FAT32 / exFAT disk image in memory via fatfs-wasm.
     * Mutates the provided Uint8Array in place on writes. Call close() to unmount and wipe WASM RAM.
     * @param {Uint8Array|ArrayBuffer} diskBytes
     * @param {object} [opts] Optional FatFsDisk.create options (e.g., wasmUrl, wasmBytes).
     */
    async function open(diskBytes, opts) {
        var bytes = toUint8Array(diskBytes, false);
        var fsType = detectFilesystem(bytes);
        if (!isBrowsableFilesystem(fsType)) {
            throw new Error(
                'Filesystem "' + fsType + '" cannot be browsed in the browser. ' +
                'Only FAT12, FAT16, FAT32, and exFAT volumes are supported for browsing.'
            );
        }

        var lib = getFatFs();
        var createOpts = Object.assign({ sectorSize: SECTOR_SIZE, exfat: true }, opts || {});
        var disk = await lib.FatFsDisk.create(bytes, createOpts);
        var closed = false;

        try {
            disk.mount('', 1);
        } catch (err) {
            try { disk.wipeMemory(); } catch (_) {}
            throw new Error('Failed to mount ' + fsType.toUpperCase() + ' filesystem: ' + (err && err.message ? err.message : String(err)));
        }

        var label = '';
        try {
            var labelPair = disk.getLabel('');
            if (labelPair && typeof labelPair[0] === 'string') {
                label = labelPair[0];
            }
        } catch (_) {
            label = '';
        }

        function ensureOpen() {
            if (closed) {
                throw new Error('FAT volume handle has been closed.');
            }
        }

        return {
            fsType: fsType,
            label: label,

            listFiles: function (dir) {
                ensureOpen();
                var cleanDir = sanitizePath(dir || '/', true);
                var handle = disk.openDir(cleanDir);
                var entries = [];
                try {
                    var info;
                    while ((info = handle.read()) && info.name !== '') {
                        if (info.name === '.' || info.name === '..') continue;
                        var fullPath = cleanDir === '/' ? '/' + info.name : cleanDir + '/' + info.name;
                        entries.push({
                            name: info.name,
                            path: fullPath,
                            size: info.size,
                            isDirectory: info.isDirectory,
                            date: info.date,
                            attrib: info.attrib
                        });
                    }
                } finally {
                    handle.close();
                }

                entries.sort(function (a, b) {
                    if (a.isDirectory !== b.isDirectory) {
                        return a.isDirectory ? -1 : 1;
                    }
                    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
                });
                return entries;
            },

            addFile: function (filePath, fileBytes) {
                ensureOpen();
                var cleanPath = sanitizePath(filePath, false);
                var data = toUint8Array(fileBytes, false);
                disk.writeFile(cleanPath, data);
                return cleanPath;
            },

            readFile: function (filePath) {
                ensureOpen();
                var cleanPath = sanitizePath(filePath, false);
                return disk.readFile(cleanPath);
            },

            deleteFile: function (targetPath) {
                ensureOpen();
                var cleanPath = sanitizePath(targetPath, false);
                disk.unlink(cleanPath);
            },

            mkdir: function (dirPath) {
                ensureOpen();
                var cleanPath = sanitizePath(dirPath, false);
                disk.mkdir(cleanPath);
                return cleanPath;
            },

            getFreeBytes: function () {
                ensureOpen();
                var pair = disk.getFree('');
                var freeClusters = pair[0];
                var fsObj = pair[1];
                var csize = fsObj && fsObj.cSize ? fsObj.cSize : 1;
                return freeClusters * csize * SECTOR_SIZE;
            },

            getDiskBytes: function () {
                ensureOpen();
                return bytes;
            },

            close: function () {
                if (closed) return;
                closed = true;
                try {
                    disk.unmount('');
                } catch (_) {
                    // Ignore unmount errors during shutdown/wipe
                }
                try {
                    disk.wipeMemory();
                } catch (_) {
                    // Ignore memory wipe errors
                }
                bytes = null;
            }
        };
    }

    return {
        SECTOR_SIZE: SECTOR_SIZE,
        MIN_FAT_BYTES: MIN_FAT_BYTES,
        MIN_EXFAT_BYTES: MIN_EXFAT_BYTES,
        MIN_FAT32_BYTES: MIN_FAT32_BYTES,
        detectFilesystem: detectFilesystem,
        isBrowsableFilesystem: isBrowsableFilesystem,
        sanitizePath: sanitizePath,
        sanitizeLabel: sanitizeLabel,
        format: format,
        open: open
    };
});
