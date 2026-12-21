/**
 * ZevSafe VeraCrypt — Container Volume Orchestrator
 * (js/veracrypt/volume.js)
 *
 * Creates, opens, modifies, saves, exports, and securely locks standard
 * VeraCrypt (.hc) file containers using:
 *   - AES-256-XTS (512-byte data units, data unit index = dataOffset / 512)
 *   - PBKDF2-HMAC-SHA-512 (default 500,000 rounds; PIM => 15,000 + PIM * 1,000)
 *   - VeraCrypt 64-byte CRC-32 keyfile mixing pool
 *   - VeraCrypt Header Version 5 (primary at 0, backup at fileSize - 131072)
 *   - Raw superfloppy (SFD) FAT12 / FAT16 / FAT32 / exFAT via fatfs-wasm
 *   - Read-only in-browser NTFS browsing via pure-JS ntfs-volume.js
 *
 * Exposes window.ZevVeraCryptVolume (browser) and module.exports (Node.js).
 */
(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && typeof module.exports === 'object') {
        module.exports = factory(
            require('./xts.js'),
            require('./keyfiles.js'),
            require('./pbkdf2.js'),
            require('./header.js'),
            require('./fat-volume.js'),
            require('./ntfs-volume.js')
        );
    } else {
        var g = typeof globalThis !== 'undefined' ? globalThis : root;
        var api = factory(
            root.ZevVeraCryptXTS || g.ZevVeraCryptXTS,
            root.ZevVeraCryptKeyfiles || g.ZevVeraCryptKeyfiles,
            root.ZevVeraCryptPBKDF2 || g.ZevVeraCryptPBKDF2,
            root.ZevVeraCryptHeader || g.ZevVeraCryptHeader,
            root.ZevVeraCryptFat || g.ZevVeraCryptFat,
            root.ZevVeraCryptNtfs || g.ZevVeraCryptNtfs
        );
        root.ZevVeraCryptVolume = api;
        if (typeof globalThis !== 'undefined') {
            globalThis.ZevVeraCryptVolume = api;
        }
    }
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function (XTS, Keyfiles, PBKDF2, Header, Fat, Ntfs) {
    'use strict';

    var SECTOR_SIZE = 512;
    var RANDOM_CHUNK_SIZE = 65536;          // WebCrypto getRandomValues limit
    var CRYPTO_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB XTS streaming chunk (4096 sectors)
    var TOTAL_HEADERS_OVERHEAD = Header.DATA_OFFSET_DEFAULT + Header.BACKUP_REGION_SIZE; // 262144 (256 KiB)
    var MIN_VOLUME_BYTES = 512 * 1024;       // 512 KiB minimum container size
    var MIN_OPEN_BYTES = TOTAL_HEADERS_OVERHEAD + SECTOR_SIZE; // 256 KiB + 512 B
    var RECOMMENDED_MAX_BYTES = 256 * 1024 * 1024; // 256 MiB recommended browser RAM ceiling

    var UNSUPPORTED_MSG =
        'Unable to unlock container. Check your password, PIM, and keyfiles. ' +
        'This tool supports only standard VeraCrypt containers using AES-256-XTS with PBKDF2-HMAC-SHA-512 ' +
        '(out-of-scope: Argon2id, SHA-256, Whirlpool, Streebog, BLAKE2s, Serpent, Twofish, cascades, ' +
        'hidden volumes, and system/boot partitions).';

    function checkDeps() {
        if (!XTS || !Keyfiles || !PBKDF2 || !Header || !Fat) {
            throw new Error(
                'ZevVeraCryptVolume requires ZevVeraCryptXTS, ZevVeraCryptKeyfiles, ' +
                'ZevVeraCryptPBKDF2, ZevVeraCryptHeader, and ZevVeraCryptFat.'
            );
        }
    }

    function reportProgress(onProgress, fraction, message, phase) {
        if (typeof onProgress === 'function') {
            var clamped = Math.max(0, Math.min(1, fraction));
            onProgress({
                phase: phase || 'working',
                progress: clamped,
                percent: Math.round(clamped * 100),
                message: message
            });
        }
    }

    function yieldEventLoop() {
        return new Promise(function (resolve) {
            setTimeout(resolve, 0);
        });
    }

    function encodePasswordBytes(password) {
        var bytes;
        if (password === undefined || password === null || password === '') {
            bytes = new Uint8Array(0);
        } else if (typeof password === 'string') {
            bytes = new TextEncoder().encode(password);
        } else if (password instanceof Uint8Array) {
            bytes = new Uint8Array(password.byteLength);
            bytes.set(password);
        } else if (password instanceof ArrayBuffer) {
            bytes = new Uint8Array(password.slice(0));
        } else if (ArrayBuffer.isView(password)) {
            var view = new Uint8Array(password.buffer, password.byteOffset, password.byteLength);
            bytes = new Uint8Array(view.byteLength);
            bytes.set(view);
        } else {
            throw new TypeError('Password must be a string or Uint8Array.');
        }

        if (bytes.byteLength > Keyfiles.MAX_PASSWORD_BYTES) {
            bytes.fill(0);
            throw new RangeError(
                'Password exceeds VeraCrypt maximum of ' + Keyfiles.MAX_PASSWORD_BYTES +
                ' UTF-8 bytes (got ' + bytes.byteLength + ').'
            );
        }
        return bytes;
    }

    function fillRandomBytes(target) {
        var len = target.byteLength;
        var hasWebCrypto =
            typeof globalThis !== 'undefined' &&
            globalThis.crypto &&
            typeof globalThis.crypto.getRandomValues === 'function';

        if (hasWebCrypto) {
            for (var off = 0; off < len; off += RANDOM_CHUNK_SIZE) {
                var end = Math.min(off + RANDOM_CHUNK_SIZE, len);
                globalThis.crypto.getRandomValues(target.subarray(off, end));
            }
            return target;
        }

        if (typeof require === 'function') {
            var nodeCrypto = require('crypto');
            nodeCrypto.randomFillSync(target);
            return target;
        }

        throw new Error('CSPRNG (crypto.getRandomValues) is unavailable in this environment.');
    }

    async function fillRandomChunkedWithProgress(target, onProgress, startFrac, endFrac) {
        var len = target.byteLength;
        var yieldInterval = 4 * 1024 * 1024; // Yield every 4 MiB for UI responsiveness
        var nextYield = yieldInterval;

        for (var off = 0; off < len; off += RANDOM_CHUNK_SIZE) {
            var end = Math.min(off + RANDOM_CHUNK_SIZE, len);
            fillRandomBytes(target.subarray(off, end));
            if (onProgress && end >= nextYield) {
                var frac = startFrac + (end / len) * (endFrac - startFrac);
                reportProgress(onProgress, frac, 'Filling container with CSPRNG random bytes…', 'random');
                await yieldEventLoop();
                nextYield = end + yieldInterval;
            }
        }
        reportProgress(onProgress, endFrac, 'CSPRNG random fill complete.', 'random');
    }

    function buffersEqual(a, b) {
        if (a.byteLength !== b.byteLength) return false;
        var diff = 0;
        for (var i = 0; i < a.byteLength; i++) {
            diff |= a[i] ^ b[i];
        }
        return diff === 0;
    }

    function allocateContainer(sizeBytes) {
        try {
            return new Uint8Array(sizeBytes);
        } catch (err) {
            throw new Error(
                'Unable to allocate ' + (sizeBytes / (1024 * 1024)).toFixed(1) +
                ' MB in memory. Try a smaller container size (recommended up to ' +
                Math.round(RECOMMENDED_MAX_BYTES / (1024 * 1024)) + ' MB).'
            );
        }
    }

    async function xtsTransformRegion(key64, src, dst, startUnitIndex, isEncrypt, onProgress, startFrac, endFrac, label, phase) {
        var totalLen = src.byteLength;
        var unit = startUnitIndex;

        for (var off = 0; off < totalLen; off += CRYPTO_CHUNK_SIZE) {
            var chunkLen = Math.min(CRYPTO_CHUNK_SIZE, totalLen - off);
            var srcSlice = src.subarray(off, off + chunkLen);
            var outChunk = isEncrypt
                ? XTS.encryptSectors(key64, srcSlice, unit)
                : XTS.decryptSectors(key64, srcSlice, unit);
            try {
                dst.set(outChunk, off);
            } finally {
                outChunk.fill(0);
            }

            unit += Math.floor(chunkLen / SECTOR_SIZE);

            if (onProgress) {
                var frac = startFrac + ((off + chunkLen) / totalLen) * (endFrac - startFrac);
                reportProgress(onProgress, frac, label, phase);
                if (off + chunkLen < totalLen) {
                    await yieldEventLoop();
                }
            }
        }
    }

    function toUint8Copy(input) {
        var src;
        if (input instanceof Uint8Array) {
            src = input;
        } else if (input instanceof ArrayBuffer) {
            src = new Uint8Array(input);
        } else if (ArrayBuffer.isView(input)) {
            src = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        } else {
            throw new TypeError('fileBytes must be a Uint8Array or ArrayBuffer.');
        }

        try {
            var copy = new Uint8Array(src.byteLength);
            copy.set(src);
            return copy;
        } catch (err) {
            throw new Error(
                'Unable to allocate ' + (src.byteLength / (1024 * 1024)).toFixed(1) +
                ' MB working copy in memory. Try a smaller container file.'
            );
        }
    }

    var READ_ONLY_MSG =
        'NTFS containers are read-only in the browser. Browse and download files directly, ' +
        'or use exportDecryptedImage() to export the decrypted .img image.';

    function createSession(state) {
        var container = state.container;
        var plainData = state.plainData;
        var masterKey = state.masterKey;
        var header = state.header;
        var fsHandle = state.fsHandle || state.fatHandle || null;
        var dataOffset = state.dataOffset;
        var dataLength = state.dataLength;
        var startUnitIndex = Math.floor(dataOffset / SECTOR_SIZE);
        var fsType = state.fsType;
        var isBrowsable = !!state.isBrowsable;
        var isReadOnly = !!state.isReadOnly;
        var mountError = state.mountError || null;
        var usedBackupHeader = !!state.usedBackupHeader;
        var label = state.label || (fsHandle && fsHandle.label ? fsHandle.label : '');
        var isDirty = false;
        var locked = false;

        function ensureUnlocked() {
            if (locked) {
                throw new Error('Container session is locked and wiped from memory.');
            }
        }

        function ensureBrowsable() {
            ensureUnlocked();
            if (!isBrowsable || !fsHandle) {
                throw new Error(
                    'Filesystem "' + String(fsType).toUpperCase() +
                    '" is not browsable in the browser. Use exportDecryptedImage() instead.'
                );
            }
        }

        function ensureWritable() {
            ensureUnlocked();
            if (isReadOnly) {
                throw new Error(READ_ONLY_MSG);
            }
        }

        return {
            header: header,
            fsType: fsType,
            label: label,
            isBrowsable: isBrowsable,
            isReadOnly: isReadOnly,
            mountError: mountError,
            volumeSize: header.volumeSize,
            dataLength: dataLength,
            usedBackupHeader: usedBackupHeader,

            get isDirty() {
                return isDirty;
            },

            listFiles: function (dir) {
                ensureBrowsable();
                return fsHandle.listFiles(dir);
            },

            addFile: function (filePath, bytes) {
                ensureWritable();
                ensureBrowsable();
                var res = fsHandle.addFile(filePath, bytes);
                isDirty = true;
                return res;
            },

            readFile: function (filePath) {
                ensureBrowsable();
                return fsHandle.readFile(filePath);
            },

            deleteFile: function (targetPath) {
                ensureWritable();
                ensureBrowsable();
                fsHandle.deleteFile(targetPath);
                isDirty = true;
            },

            mkdir: function (dirPath) {
                ensureWritable();
                ensureBrowsable();
                var res = fsHandle.mkdir(dirPath);
                isDirty = true;
                return res;
            },

            getFreeBytes: function () {
                ensureBrowsable();
                if (typeof fsHandle.getFreeBytes !== 'function') {
                    return null;
                }
                return fsHandle.getFreeBytes();
            },

            save: async function (opts) {
                ensureWritable();
                var onProgress = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
                reportProgress(onProgress, 0.05, 'Re-encrypting container data area…', 'encrypt');
                await yieldEventLoop();

                var dstSlice = container.subarray(dataOffset, dataOffset + dataLength);
                await xtsTransformRegion(
                    masterKey,
                    plainData,
                    dstSlice,
                    startUnitIndex,
                    true,
                    onProgress,
                    0.05,
                    0.95,
                    'Re-encrypting container sectors…',
                    'encrypt'
                );

                isDirty = false;
                reportProgress(onProgress, 1, 'Container saved.', 'done');

                // Return a detached copy so calling lock() does not wipe caller's saved .hc bytes
                var out = allocateContainer(container.byteLength);
                out.set(container);
                return out;
            },

            exportDecryptedImage: function () {
                ensureUnlocked();
                var out = allocateContainer(plainData.byteLength);
                out.set(plainData);
                return out;
            },

            lock: function () {
                if (locked) return;
                locked = true;
                isDirty = false;

                if (fsHandle) {
                    try { fsHandle.close(); } catch (_) {}
                    fsHandle = null;
                }
                if (plainData) {
                    plainData.fill(0);
                    plainData = null;
                }
                if (container) {
                    container.fill(0);
                    container = null;
                }
                if (masterKey) {
                    masterKey.fill(0);
                    masterKey = null;
                }
                if (header) {
                    if (header.masterKey) header.masterKey.fill(0);
                    if (header.masterKeyArea) header.masterKeyArea.fill(0);
                    if (header.salt) header.salt.fill(0);
                }
            }
        };
    }

    /**
     * Create and format a new VeraCrypt v5 (.hc) container entirely in RAM.
     */
    async function createVolume(opts) {
        checkDeps();
        if (!opts || typeof opts !== 'object') {
            throw new TypeError('createVolume options object is required.');
        }

        var sizeBytes = opts.sizeBytes;
        if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || !Number.isSafeInteger(sizeBytes)) {
            throw new RangeError('Container sizeBytes must be a valid integer number of bytes.');
        }
        if (sizeBytes < MIN_VOLUME_BYTES) {
            throw new RangeError(
                'Container size must be at least ' + (MIN_VOLUME_BYTES / 1024) + ' KB (got ' + sizeBytes + ' bytes).'
            );
        }
        if (sizeBytes % SECTOR_SIZE !== 0) {
            throw new RangeError('Container size must be a multiple of 512 bytes.');
        }

        // Validate PIM early before allocating container RAM
        PBKDF2.getIterations(opts.pim);

        var dataOffset = Header.DATA_OFFSET_DEFAULT; // 131072 (128 KiB)
        var dataLength = sizeBytes - TOTAL_HEADERS_OVERHEAD; // sizeBytes - 262144
        var startUnitIndex = Math.floor(dataOffset / SECTOR_SIZE); // 256 (VeraCrypt v2/v5 standard)
        var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
        var fatOptions = opts.fatOptions || undefined;

        var pwBytes = null;
        var mixedPassword = null;
        var primarySalt = null;
        var backupSalt = null;
        var primaryHeaderKeys = null;
        var backupHeaderKeys = null;
        var masterKeyArea = null;
        var masterKey = null;
        var primaryBuilt = null;
        var backupBuilt = null;
        var container = null;
        var plainData = null;
        var fatHandle = null;

        try {
            // 1. Validate & mix password + keyfiles
            pwBytes = encodePasswordBytes(opts.password);
            mixedPassword = Keyfiles.applyKeyfiles(pwBytes, opts.keyfileBuffers || []);

            // 2. Format filesystem first (fails fast if fsType/size combination is invalid)
            reportProgress(onProgress, 0.05, 'Formatting filesystem…', 'format');
            await yieldEventLoop();
            plainData = await Fat.format(dataLength, opts.fsType || 'auto', opts.label || '', fatOptions);
            var detectedFs = Fat.detectFilesystem(plainData);

            // 3. Allocate full container & fill with CSPRNG bytes in 64 KiB chunks
            reportProgress(onProgress, 0.12, 'Allocating container in RAM…', 'allocate');
            container = allocateContainer(sizeBytes);
            await fillRandomChunkedWithProgress(container, onProgress, 0.14, 0.30);

            // 4. Generate distinct primary salt, backup salt, and 256-byte master key area
            primarySalt = new Uint8Array(Header.SALT_SIZE);
            backupSalt = new Uint8Array(Header.SALT_SIZE);
            fillRandomBytes(primarySalt);
            do {
                fillRandomBytes(backupSalt);
            } while (buffersEqual(primarySalt, backupSalt));

            masterKeyArea = new Uint8Array(256);
            fillRandomBytes(masterKeyArea);
            masterKey = new Uint8Array(64);
            masterKey.set(masterKeyArea.subarray(0, 64));

            // 5. Derive primary header key & encrypt primary header (at offset 0)
            primaryHeaderKeys = await PBKDF2.deriveHeaderKeys(
                mixedPassword,
                primarySalt,
                opts.pim,
                function (p) {
                    reportProgress(
                        onProgress,
                        0.30 + (p && typeof p.progress === 'number' ? p.progress * 0.25 : 0),
                        (p && p.message) || 'Deriving primary header key…',
                        'pbkdf2'
                    );
                }
            );
            primaryBuilt = Header.buildHeader({
                salt64: primarySalt,
                masterKeyArea256: masterKeyArea,
                volumeSize: dataLength,
                dataOffset: dataOffset,
                dataLength: dataLength,
                headerKeys64: primaryHeaderKeys
            });
            container.set(primaryBuilt.encrypted, 0);

            // 6. Derive backup header key & encrypt backup header (at sizeBytes - 131072)
            backupHeaderKeys = await PBKDF2.deriveHeaderKeys(
                mixedPassword,
                backupSalt,
                opts.pim,
                function (p) {
                    reportProgress(
                        onProgress,
                        0.55 + (p && typeof p.progress === 'number' ? p.progress * 0.25 : 0),
                        (p && p.message) || 'Deriving backup header key…',
                        'pbkdf2'
                    );
                }
            );
            backupBuilt = Header.buildHeader({
                salt64: backupSalt,
                masterKeyArea256: masterKeyArea,
                volumeSize: dataLength,
                dataOffset: dataOffset,
                dataLength: dataLength,
                headerKeys64: backupHeaderKeys
            });
            container.set(backupBuilt.encrypted, sizeBytes - Header.BACKUP_REGION_SIZE);

            // 7. Encrypt data area with XTS starting at data unit 256 (131072 / 512)
            reportProgress(onProgress, 0.80, 'Encrypting container data area…', 'encrypt');
            var dstSlice = container.subarray(dataOffset, dataOffset + dataLength);
            await xtsTransformRegion(
                masterKey,
                plainData,
                dstSlice,
                startUnitIndex,
                true,
                onProgress,
                0.80,
                0.96,
                'Encrypting container data area…',
                'encrypt'
            );

            // 8. Mount formatted plaintext filesystem for immediate browsing
            reportProgress(onProgress, 0.97, 'Mounting volume…', 'mount');
            fatHandle = await Fat.open(plainData, fatOptions);

            var headerMeta = {
                magic: 'VERA',
                version: 5,
                minProgramVersion: 0x010b,
                volumeCreationTime: 0,
                headerCreationTime: 0,
                hiddenVolumeSize: 0,
                volumeSize: dataLength,
                dataOffset: dataOffset,
                dataLength: dataLength,
                flags: 0,
                sectorSize: SECTOR_SIZE,
                salt: new Uint8Array(primarySalt),
                masterKey: masterKey,
                masterKeyArea: new Uint8Array(masterKeyArea)
            };

            reportProgress(onProgress, 1, 'Container ready.', 'done');

            var session = createSession({
                container: container,
                plainData: plainData,
                masterKey: masterKey,
                header: headerMeta,
                fsHandle: fatHandle,
                dataOffset: dataOffset,
                dataLength: dataLength,
                fsType: detectedFs,
                isBrowsable: true,
                isReadOnly: false,
                mountError: null,
                usedBackupHeader: false
            });

            // Ownership transferred to session; prevent finally from wiping active session buffers
            container = null;
            plainData = null;
            masterKey = null;
            fatHandle = null;
            return session;
        } finally {
            if (pwBytes) pwBytes.fill(0);
            if (mixedPassword) mixedPassword.fill(0);
            if (primarySalt) primarySalt.fill(0);
            if (backupSalt) backupSalt.fill(0);
            if (primaryHeaderKeys) primaryHeaderKeys.fill(0);
            if (backupHeaderKeys) backupHeaderKeys.fill(0);
            if (masterKeyArea) masterKeyArea.fill(0);
            if (masterKey) masterKey.fill(0);
            if (primaryBuilt) {
                if (primaryBuilt.plaintext) primaryBuilt.plaintext.fill(0);
                if (primaryBuilt.salt) primaryBuilt.salt.fill(0);
                if (primaryBuilt.encrypted) primaryBuilt.encrypted.fill(0);
            }
            if (backupBuilt) {
                if (backupBuilt.plaintext) backupBuilt.plaintext.fill(0);
                if (backupBuilt.salt) backupBuilt.salt.fill(0);
                if (backupBuilt.encrypted) backupBuilt.encrypted.fill(0);
            }
            if (fatHandle) {
                try { fatHandle.close(); } catch (_) {}
            }
            if (plainData) plainData.fill(0);
            if (container) container.fill(0);
        }
    }

    async function tryDecryptHeaderAt(headerBytes512, mixedPassword, pim, onProgress, startFrac, endFrac, label) {
        var salt64 = new Uint8Array(Header.SALT_SIZE);
        var headerKeys64 = null;
        try {
            salt64.set(headerBytes512.subarray(0, Header.SALT_SIZE));
            headerKeys64 = await PBKDF2.deriveHeaderKeys(
                mixedPassword,
                salt64,
                pim,
                function (p) {
                    reportProgress(
                        onProgress,
                        startFrac + (p && typeof p.progress === 'number' ? p.progress * (endFrac - startFrac) : 0),
                        label,
                        'pbkdf2'
                    );
                }
            );
            return Header.parseHeader(headerBytes512, headerKeys64);
        } finally {
            salt64.fill(0);
            if (headerKeys64) headerKeys64.fill(0);
        }
    }

    function isSpecificUnsupportedError(err) {
        if (!err || !err.message) return false;
        var msg = err.message.toLowerCase();
        return (
            msg.indexOf('hidden veracrypt') !== -1 ||
            msg.indexOf('unsupported veracrypt volume flags') !== -1 ||
            msg.indexOf('unsupported veracrypt sector size') !== -1 ||
            msg.indexOf('unsupported veracrypt header version') !== -1
        );
    }

    /**
     * Open and decrypt an existing VeraCrypt v5 (.hc) container.
     * Tries primary header at offset 0 first, then backup header at fileSize - 131072.
     */
    async function openVolume(opts) {
        checkDeps();
        if (!opts || typeof opts !== 'object') {
            throw new TypeError('openVolume options object is required.');
        }

        var rawFile = opts.fileBytes;
        if (!rawFile) {
            throw new TypeError('opts.fileBytes is required.');
        }

        // Validate PIM early
        PBKDF2.getIterations(opts.pim);

        var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
        var fatOptions = opts.fatOptions || undefined;

        var container = null;
        var pwBytes = null;
        var mixedPassword = null;
        var parsedHeader = null;
        var usedBackupHeader = false;
        var plainData = null;
        var fatHandle = null;

        try {
            container = toUint8Copy(rawFile);

            if (container.byteLength < MIN_OPEN_BYTES) {
                throw new Error(
                    'Container file is too small (' + container.byteLength + ' bytes). ' +
                    'A standard VeraCrypt container must be at least ' + MIN_OPEN_BYTES + ' bytes (256 KB headers + 1 sector).'
                );
            }

            pwBytes = encodePasswordBytes(opts.password);
            mixedPassword = Keyfiles.applyKeyfiles(pwBytes, opts.keyfileBuffers || []);

            // 1. Try primary header at offset 0
            var primaryError = null;
            try {
                parsedHeader = await tryDecryptHeaderAt(
                    container.subarray(0, Header.HEADER_SIZE),
                    mixedPassword,
                    opts.pim,
                    onProgress,
                    0.05,
                    0.35,
                    'Checking primary header (PBKDF2-HMAC-SHA-512)…'
                );
            } catch (err) {
                primaryError = err;
            }

            // 2. Fallback to backup header at fileSize - 131072
            if (!parsedHeader) {
                if (isSpecificUnsupportedError(primaryError)) {
                    throw primaryError;
                }
                var backupError = null;
                var backupOffset = container.byteLength - Header.BACKUP_REGION_SIZE;
                try {
                    parsedHeader = await tryDecryptHeaderAt(
                        container.subarray(backupOffset, backupOffset + Header.HEADER_SIZE),
                        mixedPassword,
                        opts.pim,
                        onProgress,
                        0.35,
                        0.65,
                        'Primary header did not match — checking backup header…'
                    );
                    usedBackupHeader = true;
                } catch (err) {
                    backupError = err;
                }

                if (!parsedHeader) {
                    if (isSpecificUnsupportedError(backupError)) {
                        throw backupError;
                    }
                    throw new Error(UNSUPPORTED_MSG);
                }
            }

            var dataOffset = parsedHeader.dataOffset;
            var dataLength = parsedHeader.dataLength;

            if (
                dataOffset < Header.HEADER_REGION_SIZE ||
                dataLength < SECTOR_SIZE ||
                dataOffset % SECTOR_SIZE !== 0 ||
                dataLength % SECTOR_SIZE !== 0 ||
                !Number.isSafeInteger(dataOffset + dataLength) ||
                dataOffset + dataLength > container.byteLength - Header.BACKUP_REGION_SIZE
            ) {
                throw new Error(
                    'Invalid VeraCrypt header geometry (dataOffset=' + dataOffset +
                    ', dataLength=' + dataLength + ', fileSize=' + container.byteLength + ').'
                );
            }

            // 3. Decrypt data area using master key and VeraCrypt v2/v5 data unit offset (dataOffset / 512)
            var startUnitIndex = Math.floor(dataOffset / SECTOR_SIZE);
            plainData = allocateContainer(dataLength);
            reportProgress(onProgress, 0.65, 'Decrypting container data area…', 'decrypt');
            var srcSlice = container.subarray(dataOffset, dataOffset + dataLength);
            await xtsTransformRegion(
                parsedHeader.masterKey,
                srcSlice,
                plainData,
                startUnitIndex,
                false,
                onProgress,
                0.65,
                0.94,
                'Decrypting container data area…',
                'decrypt'
            );

            // 4. Detect filesystem and mount FAT12/16/32/exFAT (read-write) or NTFS (read-only)
            reportProgress(onProgress, 0.96, 'Inspecting filesystem…', 'mount');
            var fsType = Fat.detectFilesystem(plainData);
            var isBrowsable = false;
            var isReadOnly = false;
            var mountError = null;

            if (Fat.isBrowsableFilesystem(fsType)) {
                try {
                    fatHandle = await Fat.open(plainData, fatOptions);
                    isBrowsable = true;
                    isReadOnly = false;
                    fsType = fatHandle.fsType;
                } catch (err) {
                    // Leave unlocked with isBrowsable = false so user can export raw .img for recovery
                    fatHandle = null;
                    isBrowsable = false;
                    mountError = err && err.message ? err.message : String(err);
                }
            } else if (fsType === 'ntfs' && Ntfs && typeof Ntfs.open === 'function') {
                isReadOnly = true;
                try {
                    fatHandle = await Ntfs.open(plainData);
                    isBrowsable = true;
                    fsType = 'ntfs';
                } catch (err) {
                    fatHandle = null;
                    isBrowsable = false;
                    mountError = err && err.message ? err.message : String(err);
                }
            }

            reportProgress(onProgress, 1, 'Container unlocked.', 'done');

            var session = createSession({
                container: container,
                plainData: plainData,
                masterKey: parsedHeader.masterKey,
                header: parsedHeader,
                fsHandle: fatHandle,
                dataOffset: dataOffset,
                dataLength: dataLength,
                fsType: fsType,
                isBrowsable: isBrowsable,
                isReadOnly: isReadOnly,
                mountError: mountError,
                usedBackupHeader: usedBackupHeader
            });

            // Ownership transferred to session
            container = null;
            plainData = null;
            fatHandle = null;
            parsedHeader = null;
            return session;
        } finally {
            if (pwBytes) pwBytes.fill(0);
            if (mixedPassword) mixedPassword.fill(0);
            if (fatHandle) {
                try { fatHandle.close(); } catch (_) {}
            }
            if (plainData) plainData.fill(0);
            if (container) container.fill(0);
            if (parsedHeader) {
                if (parsedHeader.masterKey) parsedHeader.masterKey.fill(0);
                if (parsedHeader.masterKeyArea) parsedHeader.masterKeyArea.fill(0);
                if (parsedHeader.salt) parsedHeader.salt.fill(0);
            }
        }
    }

    return {
        MIN_VOLUME_BYTES: MIN_VOLUME_BYTES,
        RECOMMENDED_MAX_BYTES: RECOMMENDED_MAX_BYTES,
        DATA_OFFSET_DEFAULT: Header.DATA_OFFSET_DEFAULT,
        BACKUP_REGION_SIZE: Header.BACKUP_REGION_SIZE,
        TOTAL_HEADERS_OVERHEAD: TOTAL_HEADERS_OVERHEAD,
        createVolume: createVolume,
        openVolume: openVolume
    };
});
