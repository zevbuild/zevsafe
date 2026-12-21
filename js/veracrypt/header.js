/**
 * ZevSafe — VeraCrypt Volume Header (Version 5, 512 Bytes)
 * js/veracrypt/header.js
 *
 * Full 512-byte header layout (big-endian integers, offsets relative to 0):
 *   0..63   : 64-byte salt (plaintext)
 *   64..511 : 448-byte area encrypted with AES-256-XTS at data-unit index 0:
 *     64..67   : Magic 'VERA' (0x56 0x45 0x52 0x41)
 *     68..69   : Volume header format version (5)
 *     70..71   : Minimum program version (0x010b)
 *     72..75   : Standard IEEE CRC-32 of master key area (bytes 256..511)
 *     76..83   : Volume creation time (uint64 BE, 0)
 *     84..91   : Header creation time (uint64 BE, 0)
 *     92..99   : Hidden volume size (uint64 BE, 0 = normal volume)
 *     100..107 : Volume size (uint64 BE)
 *     108..115 : Encrypted area start / dataOffset (uint64 BE, default 131072)
 *     116..123 : Encrypted area length / dataLength (uint64 BE)
 *     124..127 : Flags (uint32 BE, 0)
 *     128..131 : Sector size (uint32 BE, 512)
 *     132..251 : Reserved (zeros)
 *     252..255 : Standard IEEE CRC-32 of header bytes 64..251
 *     256..511 : 256-byte master key area (0..31 AES key, 32..63 XTS tweak key,
 *                64..255 random padding)
 *
 * UMD exports:
 *   Node CommonJS: require('./header.js')
 *   Browser global: window.ZevVeraCryptHeader / globalThis.ZevVeraCryptHeader
 */

(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && typeof module.exports === 'object') {
        let nodeRandomBytes = null;
        try {
            const nodeCrypto = require('crypto');
            if (nodeCrypto && typeof nodeCrypto.randomBytes === 'function') {
                nodeRandomBytes = function (arr) {
                    const buf = nodeCrypto.randomBytes(arr.byteLength);
                    arr.set(buf);
                    buf.fill(0);
                    return arr;
                };
            }
        } catch (_err) {
            nodeRandomBytes = null;
        }
        module.exports = factory(
            require('./xts.js'),
            require('./keyfiles.js'),
            require('./pbkdf2.js'),
            nodeRandomBytes
        );
    } else {
        const g = typeof globalThis !== 'undefined' ? globalThis : root;
        const xts = root.ZevVeraCryptXTS || g.ZevVeraCryptXTS;
        const keyfiles = root.ZevVeraCryptKeyfiles || g.ZevVeraCryptKeyfiles;
        const pbkdf2 = root.ZevVeraCryptPBKDF2 || g.ZevVeraCryptPBKDF2;
        if (!xts || !keyfiles || !pbkdf2) {
            throw new Error('ZevVeraCryptHeader requires ZevVeraCryptXTS, ZevVeraCryptKeyfiles, and ZevVeraCryptPBKDF2.');
        }
        const api = factory(xts, keyfiles, pbkdf2, null);
        root.ZevVeraCryptHeader = api;
        if (typeof globalThis !== 'undefined') {
            globalThis.ZevVeraCryptHeader = api;
        }
    }
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this, function (XTS, Keyfiles, PBKDF2, nodeRandomFill) {
    'use strict';

    const HEADER_SIZE = 512;
    const SALT_SIZE = 64;
    const HEADER_REGION_SIZE = 65536;     // 64 KiB
    const DATA_OFFSET_DEFAULT = 131072;   // 128 KiB
    const BACKUP_REGION_SIZE = 131072;    // 128 KiB

    const HEADER_VERSION = 5;
    const MIN_PROGRAM_VERSION = 0x010b;
    const EXPECTED_SECTOR_SIZE = 512;
    const MAGIC = [0x56, 0x45, 0x52, 0x41]; // 'VERA'

    const OFF_MAGIC = 64;
    const OFF_VERSION = 68;
    const OFF_MIN_VERSION = 70;
    const OFF_KEY_AREA_CRC = 72;
    const OFF_VOL_CREATE_TIME = 76;
    const OFF_HDR_CREATE_TIME = 84;
    const OFF_HIDDEN_SIZE = 92;
    const OFF_VOLUME_SIZE = 100;
    const OFF_DATA_OFFSET = 108;
    const OFF_DATA_LENGTH = 116;
    const OFF_FLAGS = 124;
    const OFF_SECTOR_SIZE = 128;
    const OFF_HEADER_CRC = 252;
    const OFF_MASTER_KEY_AREA = 256;
    const MASTER_KEY_AREA_SIZE = 256;

    /**
     * Standard IEEE 802.3 CRC-32 (initial 0xFFFFFFFF, final XOR 0xFFFFFFFF).
     * Distinct from VeraCrypt's keyfile running CRC-32 (which omits final XOR).
     */
    function ieeeCrc32(bytes) {
        return (Keyfiles.crc32Running(0xFFFFFFFF, bytes) ^ 0xFFFFFFFF) >>> 0;
    }

    function fillRandom(target) {
        if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
            globalThis.crypto.getRandomValues(target);
            return target;
        }
        if (nodeRandomFill) {
            return nodeRandomFill(target);
        }
        throw new Error('CSPRNG is unavailable in this environment.');
    }

    function readU16BE(buf, off) {
        return ((buf[off] << 8) | buf[off + 1]) >>> 0;
    }

    function writeU16BE(buf, off, val) {
        buf[off] = (val >>> 8) & 0xFF;
        buf[off + 1] = val & 0xFF;
    }

    function readU32BE(buf, off) {
        return (
            ((buf[off] << 24) |
             (buf[off + 1] << 16) |
             (buf[off + 2] << 8) |
             buf[off + 3]) >>> 0
        );
    }

    function writeU32BE(buf, off, val) {
        buf[off] = (val >>> 24) & 0xFF;
        buf[off + 1] = (val >>> 16) & 0xFF;
        buf[off + 2] = (val >>> 8) & 0xFF;
        buf[off + 3] = val & 0xFF;
    }

    function readU64BE(buf, off) {
        const hi = BigInt(readU32BE(buf, off));
        const lo = BigInt(readU32BE(buf, off + 4));
        return (hi << 32n) | lo;
    }

    function u64ToSafeNumber(val, label) {
        if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new RangeError(label + ' exceeds JavaScript safe integer range.');
        }
        return Number(val);
    }

    function writeU64BE(buf, off, val) {
        let big;
        if (typeof val === 'bigint') {
            if (val < 0n || val > 0xFFFFFFFFFFFFFFFFn) {
                throw new RangeError('uint64 header field out of range.');
            }
            big = val;
        } else {
            if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isSafeInteger(val) || val < 0) {
                throw new RangeError('Header integer field must be a non-negative safe integer.');
            }
            big = BigInt(val);
        }
        writeU32BE(buf, off, Number((big >> 32n) & 0xFFFFFFFFn));
        writeU32BE(buf, off + 4, Number(big & 0xFFFFFFFFn));
    }

    /**
     * Encrypt a 512-byte plaintext VeraCrypt header using 64-byte header keys.
     * Bytes 0..63 are copied verbatim (salt); bytes 64..511 (448 bytes) are
     * encrypted with AES-256-XTS at data-unit index 0.
     */
    function encryptHeader(plaintext512, salt64, headerKeys64) {
        if (!(plaintext512 instanceof Uint8Array) || plaintext512.byteLength !== HEADER_SIZE) {
            throw new RangeError('plaintext512 must be a 512-byte Uint8Array.');
        }
        if (!(salt64 instanceof Uint8Array) || salt64.byteLength !== SALT_SIZE) {
            throw new RangeError('salt64 must be a 64-byte Uint8Array.');
        }
        if (!(headerKeys64 instanceof Uint8Array) || headerKeys64.byteLength !== 64) {
            throw new RangeError('headerKeys64 must be a 64-byte Uint8Array.');
        }

        const out = new Uint8Array(HEADER_SIZE);
        let encryptedBody = null;
        try {
            out.set(salt64, 0);
            encryptedBody = XTS.encryptSectors(headerKeys64, plaintext512.subarray(SALT_SIZE, HEADER_SIZE), 0);
            out.set(encryptedBody, SALT_SIZE);
            return out;
        } catch (err) {
            out.fill(0);
            throw err;
        } finally {
            if (encryptedBody) encryptedBody.fill(0);
        }
    }

    /**
     * Build a 512-byte VeraCrypt v5 header.
     *
     * opts: {
     *   salt64: Uint8Array(64),
     *   masterKeyArea256?: Uint8Array(256),
     *   masterKey64?: Uint8Array(64),
     *   volumeSize?: number,
     *   dataOffset?: number (default 131072),
     *   dataLength?: number,
     *   headerKeys64?: Uint8Array(64) (optional; if supplied, `encrypted` is populated)
     * }
     *
     * Returns: {
     *   plaintext: Uint8Array(512),
     *   encrypted: Uint8Array(512) | null,
     *   salt: Uint8Array(64)
     * }
     */
    function buildHeader(opts) {
        if (!opts || typeof opts !== 'object') {
            throw new TypeError('buildHeader options object is required.');
        }
        const salt64 = opts.salt64;
        if (!(salt64 instanceof Uint8Array) || salt64.byteLength !== SALT_SIZE) {
            throw new RangeError('opts.salt64 must be a 64-byte Uint8Array.');
        }

        const dataOffset = opts.dataOffset === undefined ? DATA_OFFSET_DEFAULT : opts.dataOffset;
        const dataLength = opts.dataLength === undefined ? opts.volumeSize : opts.dataLength;
        const volumeSize = opts.volumeSize === undefined ? opts.dataLength : opts.volumeSize;

        if (volumeSize === undefined || dataLength === undefined) {
            throw new RangeError('opts.volumeSize (or opts.dataLength) is required.');
        }

        const plaintext = new Uint8Array(HEADER_SIZE);
        const saltCopy = new Uint8Array(SALT_SIZE);
        let encrypted = null;

        try {
            saltCopy.set(salt64);
            plaintext.set(saltCopy, 0);

            // 'VERA' magic
            plaintext[OFF_MAGIC] = MAGIC[0];
            plaintext[OFF_MAGIC + 1] = MAGIC[1];
            plaintext[OFF_MAGIC + 2] = MAGIC[2];
            plaintext[OFF_MAGIC + 3] = MAGIC[3];

            writeU16BE(plaintext, OFF_VERSION, HEADER_VERSION);
            writeU16BE(plaintext, OFF_MIN_VERSION, MIN_PROGRAM_VERSION);

            // Master key area (256..511)
            if (opts.masterKeyArea256 !== undefined && opts.masterKeyArea256 !== null) {
                if (!(opts.masterKeyArea256 instanceof Uint8Array) || opts.masterKeyArea256.byteLength !== MASTER_KEY_AREA_SIZE) {
                    throw new RangeError('opts.masterKeyArea256 must be a 256-byte Uint8Array.');
                }
                plaintext.set(opts.masterKeyArea256, OFF_MASTER_KEY_AREA);
            } else if (opts.masterKey64 !== undefined && opts.masterKey64 !== null) {
                if (!(opts.masterKey64 instanceof Uint8Array) || opts.masterKey64.byteLength !== 64) {
                    throw new RangeError('opts.masterKey64 must be a 64-byte Uint8Array.');
                }
                plaintext.set(opts.masterKey64, OFF_MASTER_KEY_AREA);
                fillRandom(plaintext.subarray(OFF_MASTER_KEY_AREA + 64, HEADER_SIZE));
            } else {
                throw new RangeError('Either opts.masterKeyArea256 or opts.masterKey64 must be provided.');
            }

            // Key-area CRC-32 (over bytes 256..511)
            const keyAreaCrc = ieeeCrc32(plaintext.subarray(OFF_MASTER_KEY_AREA, HEADER_SIZE));
            writeU32BE(plaintext, OFF_KEY_AREA_CRC, keyAreaCrc);

            writeU64BE(plaintext, OFF_VOL_CREATE_TIME, 0);
            writeU64BE(plaintext, OFF_HDR_CREATE_TIME, 0);
            writeU64BE(plaintext, OFF_HIDDEN_SIZE, 0);
            writeU64BE(plaintext, OFF_VOLUME_SIZE, volumeSize);
            writeU64BE(plaintext, OFF_DATA_OFFSET, dataOffset);
            writeU64BE(plaintext, OFF_DATA_LENGTH, dataLength);
            writeU32BE(plaintext, OFF_FLAGS, 0);
            writeU32BE(plaintext, OFF_SECTOR_SIZE, EXPECTED_SECTOR_SIZE);

            // Header CRC-32 (over bytes 64..251)
            const headerCrc = ieeeCrc32(plaintext.subarray(OFF_MAGIC, OFF_HEADER_CRC));
            writeU32BE(plaintext, OFF_HEADER_CRC, headerCrc);

            if (opts.headerKeys64 !== undefined && opts.headerKeys64 !== null) {
                encrypted = encryptHeader(plaintext, saltCopy, opts.headerKeys64);
            }

            return {
                plaintext: plaintext,
                encrypted: encrypted,
                salt: saltCopy
            };
        } catch (err) {
            plaintext.fill(0);
            saltCopy.fill(0);
            if (encrypted) encrypted.fill(0);
            throw err;
        }
    }

    /**
     * Decrypt and strictly validate a 512-byte VeraCrypt header using derived
     * 64-byte header keys. Throws descriptive Errors on invalid magic,
     * unsupported version, bad CRCs, hidden volumes, flags !== 0, or
     * sectorSize !== 512.
     */
    function parseHeader(headerBytes512, headerKeys64) {
        if (!(headerBytes512 instanceof Uint8Array) || headerBytes512.byteLength !== HEADER_SIZE) {
            throw new RangeError('headerBytes512 must be a 512-byte Uint8Array.');
        }
        if (!(headerKeys64 instanceof Uint8Array) || headerKeys64.byteLength !== 64) {
            throw new RangeError('headerKeys64 must be a 64-byte Uint8Array.');
        }

        const plain = new Uint8Array(HEADER_SIZE);
        let decryptedBody = null;

        try {
            plain.set(headerBytes512.subarray(0, SALT_SIZE), 0);
            decryptedBody = XTS.decryptSectors(headerKeys64, headerBytes512.subarray(SALT_SIZE, HEADER_SIZE), 0);
            plain.set(decryptedBody, SALT_SIZE);

            // 1. Magic 'VERA'
            if (
                plain[OFF_MAGIC] !== MAGIC[0] ||
                plain[OFF_MAGIC + 1] !== MAGIC[1] ||
                plain[OFF_MAGIC + 2] !== MAGIC[2] ||
                plain[OFF_MAGIC + 3] !== MAGIC[3]
            ) {
                throw new Error('Invalid VeraCrypt header signature (wrong password, keyfile, PIM, or unsupported cipher/hash).');
            }

            // 2. Header version
            const version = readU16BE(plain, OFF_VERSION);
            if (version !== HEADER_VERSION) {
                throw new Error('Unsupported VeraCrypt header version: ' + version + ' (only version 5 is supported).');
            }

            // 3. Header CRC-32 (bytes 64..251)
            const storedHeaderCrc = readU32BE(plain, OFF_HEADER_CRC);
            const computedHeaderCrc = ieeeCrc32(plain.subarray(OFF_MAGIC, OFF_HEADER_CRC));
            if (storedHeaderCrc !== computedHeaderCrc) {
                throw new Error('Header CRC-32 mismatch (corrupted header or wrong credentials).');
            }

            // 4. Master key area CRC-32 (bytes 256..511)
            const storedKeyAreaCrc = readU32BE(plain, OFF_KEY_AREA_CRC);
            const computedKeyAreaCrc = ieeeCrc32(plain.subarray(OFF_MASTER_KEY_AREA, HEADER_SIZE));
            if (storedKeyAreaCrc !== computedKeyAreaCrc) {
                throw new Error('Master key area CRC-32 mismatch (corrupted header).');
            }

            // 5. Reject hidden volumes
            const hiddenVolumeSizeBig = readU64BE(plain, OFF_HIDDEN_SIZE);
            if (hiddenVolumeSizeBig !== 0n) {
                throw new Error('Hidden VeraCrypt volumes are not supported.');
            }

            // 6. Reject non-zero flags (system/boot/special volumes)
            const flags = readU32BE(plain, OFF_FLAGS);
            if (flags !== 0) {
                throw new Error(
                    'Unsupported VeraCrypt volume flags: 0x' + flags.toString(16) +
                    ' (only standard non-system volumes with flags=0 are supported).'
                );
            }

            // 7. Reject non-512-byte sector sizes
            const sectorSize = readU32BE(plain, OFF_SECTOR_SIZE);
            if (sectorSize !== EXPECTED_SECTOR_SIZE) {
                throw new Error(
                    'Unsupported VeraCrypt sector size: ' + sectorSize +
                    ' bytes (only 512-byte sectors are supported).'
                );
            }

            const minProgramVersion = readU16BE(plain, OFF_MIN_VERSION);
            const volumeCreationTime = u64ToSafeNumber(readU64BE(plain, OFF_VOL_CREATE_TIME), 'volumeCreationTime');
            const headerCreationTime = u64ToSafeNumber(readU64BE(plain, OFF_HDR_CREATE_TIME), 'headerCreationTime');
            const volumeSize = u64ToSafeNumber(readU64BE(plain, OFF_VOLUME_SIZE), 'volumeSize');
            const dataOffset = u64ToSafeNumber(readU64BE(plain, OFF_DATA_OFFSET), 'dataOffset');
            const dataLength = u64ToSafeNumber(readU64BE(plain, OFF_DATA_LENGTH), 'dataLength');

            const salt = new Uint8Array(SALT_SIZE);
            salt.set(plain.subarray(0, SALT_SIZE));

            const masterKeyArea = new Uint8Array(MASTER_KEY_AREA_SIZE);
            masterKeyArea.set(plain.subarray(OFF_MASTER_KEY_AREA, HEADER_SIZE));

            const masterKey = new Uint8Array(64);
            masterKey.set(plain.subarray(OFF_MASTER_KEY_AREA, OFF_MASTER_KEY_AREA + 64));

            return {
                magic: 'VERA',
                version: version,
                minProgramVersion: minProgramVersion,
                volumeCreationTime: volumeCreationTime,
                headerCreationTime: headerCreationTime,
                hiddenVolumeSize: 0,
                volumeSize: volumeSize,
                dataOffset: dataOffset,
                dataLength: dataLength,
                flags: 0,
                sectorSize: sectorSize,
                headerCrc32: storedHeaderCrc,
                keyAreaCrc32: storedKeyAreaCrc,
                salt: salt,
                masterKey: masterKey,
                masterKeyArea: masterKeyArea
            };
        } finally {
            plain.fill(0);
            if (decryptedBody) decryptedBody.fill(0);
        }
    }

    /**
     * Derive header keys from passwordBytes (UTF-8, already keyfile-mixed if
     * keyfiles are used) + optional PIM + salt at headerBytes512[0..63], then
     * decrypt and validate the header.
     */
    async function verifyAndDecryptHeader(headerBytes512, passwordBytes, pim) {
        if (!(headerBytes512 instanceof Uint8Array) || headerBytes512.byteLength !== HEADER_SIZE) {
            throw new RangeError('headerBytes512 must be a 512-byte Uint8Array.');
        }
        const salt64 = new Uint8Array(SALT_SIZE);
        let headerKeys64 = null;
        try {
            salt64.set(headerBytes512.subarray(0, SALT_SIZE));
            headerKeys64 = await PBKDF2.deriveHeaderKeys(passwordBytes, salt64, pim);
            return parseHeader(headerBytes512, headerKeys64);
        } finally {
            salt64.fill(0);
            if (headerKeys64) headerKeys64.fill(0);
        }
    }

    return {
        HEADER_SIZE: HEADER_SIZE,
        SALT_SIZE: SALT_SIZE,
        HEADER_REGION_SIZE: HEADER_REGION_SIZE,
        DATA_OFFSET_DEFAULT: DATA_OFFSET_DEFAULT,
        BACKUP_REGION_SIZE: BACKUP_REGION_SIZE,
        buildHeader: buildHeader,
        parseHeader: parseHeader,
        encryptHeader: encryptHeader,
        verifyAndDecryptHeader: verifyAndDecryptHeader
    };
}));
