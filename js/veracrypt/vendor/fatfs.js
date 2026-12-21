/**
 * Offline UMD loader for fatfs-wasm v4.0.0 (FatFS by ChaN compiled to WebAssembly).
 * Uses the unified fatfs.wasm build (FAT12 / FAT16 / FAT32 / exFAT + Unicode LFN).
 * Zero external network calls; works in both browser and Node.js.
 *
 * Adapted from fatfs-wasm (MIT License, parkertomatoes):
 * - Removes Vite preload boilerplate and dynamic import() calls
 * - Supports explicit wasmUrl / wasmBytes options
 * - Falls back from instantiateStreaming to arrayBuffer + instantiate
 * - Fixes get_fattime() / utime() to use getDate() instead of getDay()
 * - Adds wipeMemory() to zeroize WASM linear memory on lock/close
 */
(function (root, factory) {
    if (typeof exports === 'object' && typeof module !== 'undefined') {
        factory(exports);
    } else if (typeof define === 'function' && define.amd) {
        define(['exports'], factory);
    } else {
        var g = typeof globalThis !== 'undefined' ? globalThis : (root || self);
        factory((g['fatfs-wasm'] = {}));
    }
})(this, function (exportsObj) {
    'use strict';

    var DEFAULT_BROWSER_WASM_URL = '';
    if (typeof document !== 'undefined') {
        try {
            var currentSrc =
                document.currentScript &&
                document.currentScript.tagName &&
                document.currentScript.tagName.toUpperCase() === 'SCRIPT' &&
                document.currentScript.src
                    ? document.currentScript.src
                    : document.baseURI;
            DEFAULT_BROWSER_WASM_URL = new URL('fatfs.wasm', currentSrc).href;
        } catch (_) {
            DEFAULT_BROWSER_WASM_URL = './fatfs.wasm';
        }
    } else if (typeof location !== 'undefined' && location.href) {
        try {
            DEFAULT_BROWSER_WASM_URL = new URL('fatfs.wasm', location.href).href;
        } catch (_) {
            DEFAULT_BROWSER_WASM_URL = './fatfs.wasm';
        }
    }

    var FatFsIoctl = {
        CTRL_SYNC: 0,
        GET_SECTOR_COUNT: 1,
        GET_SECTOR_SIZE: 2,
        GET_BLOCK_SIZE: 3,
        CTRL_TRIM: 4
    };

    var FatFsFormat = {
        FAT: 1,
        FAT32: 2,
        EXFAT: 4,
        ANY: 7,
        SFD: 8
    };

    var FatFsResult = {
        OK: 0,
        DISK_ERR: 1,
        INT_ERR: 2,
        NOT_READY: 3,
        NO_FILE: 4,
        NO_PATH: 5,
        INVALID_NAME: 6,
        DENIED: 7,
        EXIST: 8,
        INVALID_OBJECT: 9,
        WRITE_PROTECTED: 10,
        INVALID_DRIVE: 11,
        NOT_ENABLED: 12,
        NO_FILESYSTEM: 13,
        MKFS_ABORTED: 14,
        TIMEOUT: 15,
        LOCKED: 16,
        NOT_ENOUGH_CORE: 17,
        TOO_MANY_OPEN_FILES: 18,
        INVALID_PARAMETER: 19
    };

    var RESULT_NAMES = {};
    for (var rk in FatFsResult) {
        if (Object.prototype.hasOwnProperty.call(FatFsResult, rk)) {
            RESULT_NAMES[FatFsResult[rk]] = rk;
        }
    }

    var FatFsAttrib = {
        RDO: 1,
        HID: 2,
        SYS: 4,
        DIR: 16,
        ARC: 32
    };

    var FatFsMode = {
        READ: 1,
        WRITE: 2,
        OPEN_EXISTING: 0,
        CREATE_NEW: 4,
        CREATE_ALWAYS: 8,
        OPEN_ALWAYS: 16,
        OPEN_APPEND: 48
    };

    var DEFAULT_SECTOR_SIZE = 512;
    var LBA_SIZE_UNIFIED = 8; // Matches fatfs.wasm compiled with FF_FS_EXFAT=1
    var UINT32_SIZE = 4294967296;

    function isNodeRuntime() {
        return (
            typeof process !== 'undefined' &&
            process.versions &&
            typeof process.versions.node === 'string' &&
            typeof window === 'undefined'
        );
    }

    async function instantiateWasm(importObject, options) {
        if (options && options.wasmBytes) {
            var raw = options.wasmBytes;
            var buf = raw instanceof ArrayBuffer ? raw : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
            return WebAssembly.instantiate(buf, importObject);
        }

        var wasmUrl = (options && options.wasmUrl) ? String(options.wasmUrl) : '';

        if (!isNodeRuntime()) {
            var url = wasmUrl || DEFAULT_BROWSER_WASM_URL || './fatfs.wasm';
            var response = await fetch(url);
            if (!response.ok) {
                throw new Error('Failed to load FatFS WebAssembly module (' + response.status + '): ' + url);
            }
            if (typeof WebAssembly.instantiateStreaming === 'function') {
                try {
                    return await WebAssembly.instantiateStreaming(response.clone(), importObject);
                } catch (_) {
                    // Fallback when server omits application/wasm MIME header
                }
            }
            var bytes = await response.arrayBuffer();
            return WebAssembly.instantiate(bytes, importObject);
        }

        // Node.js path: read local fatfs.wasm via fs
        var fs = require('fs');
        var path = require('path');
        var nodeUrl = require('url');
        var filePath;
        if (wasmUrl) {
            if (wasmUrl.indexOf('file:') === 0) {
                filePath = nodeUrl.fileURLToPath(wasmUrl);
            } else {
                filePath = path.resolve(wasmUrl);
            }
        } else {
            filePath = path.join(__dirname, 'fatfs.wasm');
        }
        var wasmBuffer = await fs.promises.readFile(filePath);
        return WebAssembly.instantiate(wasmBuffer, importObject);
    }

    function splitUint64(value) {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new RangeError('Expected a non-negative safe integer');
        }
        return [value >>> 0, Math.floor(value / UINT32_SIZE)];
    }

    function getUint64Number(view, offset) {
        var low = view.getUint32(offset, true);
        var high = view.getUint32(offset + 4, true);
        var value = low + high * UINT32_SIZE;
        if (!Number.isSafeInteger(value)) {
            throw new RangeError('64-bit value exceeds Number.MAX_SAFE_INTEGER');
        }
        return value;
    }

    function setUint64Number(view, offset, value) {
        var pair = splitUint64(value);
        view.setUint32(offset, pair[0], true);
        view.setUint32(offset + 4, pair[1], true);
    }

    function FatFsError(action, errorCode) {
        var name = RESULT_NAMES[errorCode] || 'UNKNOWN';
        var err = new Error('Error ' + action + ': ' + name + ' (' + errorCode + ')');
        err.name = 'FatFsError';
        err.result = errorCode;
        return err;
    }

    function throwIfError(action, fn, onError) {
        var res = fn();
        if (res !== FatFsResult.OK) {
            if (typeof onError === 'function') {
                onError();
            }
            throw FatFsError(action, res);
        }
    }

    function createImportObject(memory, diskHolder, sectorSize, lbaSize) {
        var ss = (sectorSize || DEFAULT_SECTOR_SIZE) | 0;
        var sectorCount = Math.floor(diskHolder.bytes.byteLength / ss);

        function isValidDrive(pdrv) {
            return pdrv === 0;
        }

        function toSectorNumber(low, high) {
            return (low >>> 0) + (high >>> 0) * UINT32_SIZE;
        }

        return {
            env: {
                memory: memory,
                disk_initialize: function (pdrv) {
                    return isValidDrive(pdrv) && diskHolder.bytes ? 0 : 1;
                },
                disk_status: function (pdrv) {
                    return isValidDrive(pdrv) && diskHolder.bytes ? 0 : 1;
                },
                ffw_disk_read: function (pdrv, buff, sectorLow, sectorHigh, count) {
                    if (!isValidDrive(pdrv) || !diskHolder.bytes) return 4;
                    buff = buff >>> 0;
                    count = count >>> 0;
                    var sec = toSectorNumber(sectorLow, sectorHigh);
                    var start = sec * ss;
                    var length = count * ss;
                    var end = start + length;
                    if (
                        !Number.isSafeInteger(start) ||
                        !Number.isSafeInteger(end) ||
                        start < 0 ||
                        end < start ||
                        end > diskHolder.bytes.byteLength
                    ) {
                        return 1;
                    }
                    var heap = new Uint8Array(memory.buffer);
                    if (buff + length > heap.byteLength) {
                        return 1;
                    }
                    var src = diskHolder.bytes.subarray(start, end);
                    heap.set(src, buff);
                    return 0;
                },
                ffw_disk_write: function (pdrv, buff, sectorLow, sectorHigh, count) {
                    if (!isValidDrive(pdrv) || !diskHolder.bytes) return 4;
                    buff = buff >>> 0;
                    count = count >>> 0;
                    var sec = toSectorNumber(sectorLow, sectorHigh);
                    var start = sec * ss;
                    var length = count * ss;
                    var end = start + length;
                    if (
                        !Number.isSafeInteger(start) ||
                        !Number.isSafeInteger(end) ||
                        start < 0 ||
                        end < start ||
                        end > diskHolder.bytes.byteLength
                    ) {
                        return 1;
                    }
                    var heap = new Uint8Array(memory.buffer);
                    if (buff + length > heap.byteLength) {
                        return 1;
                    }
                    var src = heap.subarray(buff, buff + length);
                    diskHolder.bytes.set(src, start);
                    return 0;
                },
                disk_ioctl: function (pdrv, cmd, buff) {
                    if (!isValidDrive(pdrv)) return 4;
                    buff = buff >>> 0;
                    var view = new DataView(memory.buffer);
                    if (cmd === FatFsIoctl.GET_SECTOR_SIZE) {
                        if (buff + 2 > view.byteLength) return 1;
                        view.setUint16(buff, ss, true);
                    } else if (cmd === FatFsIoctl.GET_SECTOR_COUNT) {
                        var need = lbaSize === 8 ? 8 : 4;
                        if (buff + need > view.byteLength) return 1;
                        if (lbaSize === 8) {
                            setUint64Number(view, buff, sectorCount);
                        } else {
                            view.setUint32(buff, sectorCount, true);
                        }
                    } else if (cmd === FatFsIoctl.GET_BLOCK_SIZE) {
                        if (buff + 4 > view.byteLength) return 1;
                        view.setUint32(buff, 1, true);
                    }
                    return 0;
                },
                get_fattime: function () {
                    var d = new Date();
                    var year = (d.getFullYear() - 1980) & 127;
                    var month = d.getMonth() + 1;
                    var day = d.getDate();
                    var hour = d.getHours();
                    var minute = d.getMinutes();
                    var second = d.getSeconds() >> 1;
                    return (
                        (year << 25) |
                        (month << 21) |
                        (day << 16) |
                        (hour << 11) |
                        (minute << 5) |
                        second
                    ) >>> 0;
                }
            }
        };
    }

    function FatFsMemoryContext(memory, wasmExports, layout) {
        this._memory = memory;
        this._exports = wasmExports;
        this.layout = layout;
        this._encoder = new TextEncoder();
        this._decoder = new TextDecoder();
    }

    Object.defineProperty(FatFsMemoryContext.prototype, 'heap', {
        get: function () {
            return new Uint8Array(this._memory.buffer);
        }
    });

    Object.defineProperty(FatFsMemoryContext.prototype, 'view', {
        get: function () {
            return new DataView(this._memory.buffer);
        }
    });

    FatFsMemoryContext.prototype.alloc = function (size) {
        var bytes = size >>> 0;
        var ptr = this._exports.malloc(bytes) >>> 0;
        if (ptr === 0 && bytes > 0) {
            throw new Error('FatFS WebAssembly out of memory allocating ' + bytes + ' bytes.');
        }
        return ptr;
    };

    FatFsMemoryContext.prototype.free = function (ptr) {
        if (ptr) {
            this._exports.free(ptr);
        }
    };

    FatFsMemoryContext.prototype.allocString = function (text) {
        if (text === null || text === undefined) return 0;
        var encoded = this._encoder.encode(String(text));
        var ptr = this.alloc(encoded.length + 1);
        var slice = this.heap.subarray(ptr, ptr + encoded.length + 1);
        slice.set(encoded);
        slice[encoded.length] = 0;
        return ptr;
    };

    FatFsMemoryContext.prototype.decodeString = function (ptr, maxSize) {
        var bytes = this.heap.subarray(ptr, ptr + maxSize);
        var nul = bytes.indexOf(0);
        return this._decoder.decode(nul >= 0 ? bytes.subarray(0, nul) : bytes);
    };

    FatFsMemoryContext.prototype.enterScope = function (fn) {
        var allocs = [];
        var self = this;
        var scope = {
            alloc: function (size) {
                var p = self.alloc(size);
                allocs.push(p);
                return p;
            },
            allocString: function (str) {
                var p = self.allocString(str);
                if (p) allocs.push(p);
                return p;
            }
        };
        try {
            return fn(scope);
        } finally {
            for (var i = allocs.length - 1; i >= 0; i--) {
                self.free(allocs[i]);
            }
        }
    };

    FatFsMemoryContext.prototype.wipe = function () {
        if (this._memory && this._memory.buffer) {
            new Uint8Array(this._memory.buffer).fill(0);
        }
    };

    function FatFsObject(ptr, context) {
        this._ptr = ptr;
        this._context = context;
    }

    Object.defineProperty(FatFsObject.prototype, 'ptr', {
        get: function () { return this._ptr; }
    });

    Object.defineProperty(FatFsObject.prototype, 'cSize', {
        get: function () {
            return this._context.view.getUint16(this._ptr + this._context.layout.offsetFatfsCsize, true);
        }
    });

    function FatFsFileInfo(size, date, attrib, name) {
        this.size = size;
        this.date = date;
        this.attrib = attrib;
        this.name = name;
    }

    FatFsFileInfo.fromFilInfo = function (data, layout) {
        var view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        var size = layout.lbaSize === 8 ? getUint64Number(view, 0) : view.getUint32(0, true);
        var fdate = view.getUint16(layout.lbaSize, true);
        var year = 1980 + ((fdate & 0xfe00) >> 9);
        var month = ((fdate & 0x01e0) >> 5) - 1;
        var day = fdate & 0x001f;
        var ftime = view.getUint16(layout.lbaSize + 2, true);
        var hour = (ftime & 0xf800) >> 11;
        var min = (ftime & 0x07e0) >> 5;
        var sec = (ftime & 0x001f) * 2;
        var date = new Date(year, Math.max(0, month), Math.max(1, day), hour, min, sec);
        var attrib = data[layout.offsetFilinfoFattrib];
        var nameBytes = data.subarray(layout.offsetFilinfoFname, layout.sizeFilinfo);
        var nul = nameBytes.indexOf(0);
        var name = new TextDecoder().decode(nul >= 0 ? nameBytes.subarray(0, nul) : nameBytes);
        return new FatFsFileInfo(size, date, attrib, name);
    };

    Object.defineProperty(FatFsFileInfo.prototype, 'isReadOnly', {
        get: function () { return !!(this.attrib & FatFsAttrib.RDO); }
    });
    Object.defineProperty(FatFsFileInfo.prototype, 'isDirectory', {
        get: function () { return !!(this.attrib & FatFsAttrib.DIR); }
    });
    Object.defineProperty(FatFsFileInfo.prototype, 'isHidden', {
        get: function () { return !!(this.attrib & FatFsAttrib.HID); }
    });
    Object.defineProperty(FatFsFileInfo.prototype, 'isArchive', {
        get: function () { return !!(this.attrib & FatFsAttrib.ARC); }
    });
    Object.defineProperty(FatFsFileInfo.prototype, 'isSystem', {
        get: function () { return !!(this.attrib & FatFsAttrib.SYS); }
    });

    function FatFsFile(fp, wasmExports, context) {
        this._fp = fp;
        this._exports = wasmExports;
        this._context = context;
    }

    Object.defineProperty(FatFsFile.prototype, 'fp', {
        get: function () { return this._fp; }
    });

    FatFsFile.prototype.read = function (buff, btr) {
        var self = this;
        var count = btr === undefined ? buff.length : btr;
        return this._context.enterScope(function (scope) {
            var dataPtr = scope.alloc(count);
            var readPtr = scope.alloc(4);
            throwIfError('reading file', function () {
                return self._exports.f_read(self._fp, dataPtr, count, readPtr);
            });
            var bytesRead = self._context.view.getUint32(readPtr, true);
            buff.set(self._context.heap.subarray(dataPtr, dataPtr + bytesRead));
            return bytesRead;
        });
    };

    FatFsFile.prototype.write = function (buff, btw) {
        var self = this;
        var count = btw === undefined ? buff.length : btw;
        return this._context.enterScope(function (scope) {
            var dataPtr = scope.alloc(count);
            var writtenPtr = scope.alloc(4);
            var slice = buff.subarray ? buff.subarray(0, count) : buff;
            self._context.heap.subarray(dataPtr, dataPtr + count).set(slice);
            throwIfError('writing file', function () {
                return self._exports.f_write(self._fp, dataPtr, count, writtenPtr);
            });
            return self._context.view.getUint32(writtenPtr, true);
        });
    };

    FatFsFile.prototype.close = function () {
        var self = this;
        try {
            throwIfError('closing file', function () {
                return self._exports.f_close(self._fp);
            });
        } finally {
            self._exports.free(self._fp);
        }
    };

    FatFsFile.prototype.sync = function () {
        var self = this;
        throwIfError('syncing file', function () {
            return self._exports.f_sync(self._fp);
        });
    };

    FatFsFile.prototype.lseek = function (ofs) {
        var self = this;
        var pair = splitUint64(ofs);
        throwIfError('seeking', function () {
            return self._exports.ffw_f_lseek(self._fp, pair[0], pair[1]);
        });
    };

    FatFsFile.prototype.rewind = function () {
        this.lseek(0);
    };

    FatFsFile.prototype.truncate = function () {
        var self = this;
        throwIfError('truncating file', function () {
            return self._exports.f_truncate(self._fp);
        });
    };

    FatFsFile.prototype.expand = function (fsz, opt) {
        var self = this;
        var pair = splitUint64(fsz);
        throwIfError('expanding file', function () {
            return self._exports.ffw_f_expand(self._fp, pair[0], pair[1], opt);
        });
    };

    FatFsFile.prototype.tell = function () {
        return this._exports.ffw_f_tell_low(this._fp) + this._exports.ffw_f_tell_high(this._fp) * UINT32_SIZE;
    };

    FatFsFile.prototype.eof = function () {
        return this.tell() >= this.size() ? 1 : 0;
    };

    FatFsFile.prototype.size = function () {
        return this._exports.ffw_f_size_low(this._fp) + this._exports.ffw_f_size_high(this._fp) * UINT32_SIZE;
    };

    FatFsFile.prototype.error = function () {
        return 0;
    };

    function FatFsDir(dp, wasmExports, context) {
        this._dp = dp;
        this._exports = wasmExports;
        this._context = context;
    }

    Object.defineProperty(FatFsDir.prototype, 'dp', {
        get: function () { return this._dp; }
    });

    FatFsDir.prototype.close = function () {
        var self = this;
        try {
            throwIfError('closing directory', function () {
                return self._exports.f_closedir(self._dp);
            });
        } finally {
            self._context.free(self._dp);
        }
    };

    FatFsDir.prototype.read = function () {
        var self = this;
        return this._context.enterScope(function (scope) {
            var fno = scope.alloc(self._context.layout.sizeFilinfo);
            throwIfError('reading directory', function () {
                return self._exports.f_readdir(self._dp, fno);
            });
            var data = self._context.heap.subarray(fno, fno + self._context.layout.sizeFilinfo);
            return FatFsFileInfo.fromFilInfo(data, self._context.layout);
        });
    };

    FatFsDir.prototype.rewind = function () {
        var self = this;
        throwIfError('rewinding directory', function () {
            return self._exports.f_readdir(self._dp, 0);
        });
    };

    FatFsDir.prototype.findNext = function () {
        var self = this;
        return this._context.enterScope(function (scope) {
            var fno = scope.alloc(self._context.layout.sizeFilinfo);
            throwIfError('searching directory for next match', function () {
                return self._exports.f_findnext(self._dp, fno);
            });
            var data = self._context.heap.subarray(fno, fno + self._context.layout.sizeFilinfo);
            return FatFsFileInfo.fromFilInfo(data, self._context.layout);
        });
    };

    FatFsDir.prototype[Symbol.iterator] = function () {
        var self = this;
        this.rewind();
        return {
            next: function () {
                var entry = self.read();
                if (!entry || entry.name === '') {
                    return { value: undefined, done: true };
                }
                return { value: entry, done: false };
            }
        };
    };

    function FatFsDisk(context, wasmExports, diskHolder) {
        this._context = context;
        this._exports = wasmExports;
        this._diskHolder = diskHolder;
        this._mountedPtrs = [];
    }

    FatFsDisk.create = async function (disk, options) {
        var opts = options || {};
        var sectorSize = opts.sectorSize || DEFAULT_SECTOR_SIZE;
        var memory = new WebAssembly.Memory({ initial: 8 });
        var diskHolder = { bytes: disk };
        var result = await instantiateWasm(
            createImportObject(memory, diskHolder, sectorSize, LBA_SIZE_UNIFIED),
            opts
        );
        var wasmExports = result.instance.exports;
        var layout = {
            sizeFatfs: wasmExports.sizeof_FATFS(),
            sizeFil: wasmExports.sizeof_FIL(),
            sizeDir: wasmExports.sizeof_DIR(),
            sizeFilinfo: wasmExports.sizeof_FILINFO(),
            offsetFatfsCsize: wasmExports.offset_FATFS_csize(),
            offsetFilinfoFattrib: wasmExports.offset_FILINFO_fattrib(),
            offsetFilinfoAltname: wasmExports.offset_FILINFO_altname(),
            offsetFilinfoFname: wasmExports.offset_FILINFO_fname(),
            tcharSize: wasmExports.sizeof_TCHAR(),
            lbaSize: LBA_SIZE_UNIFIED
        };
        wasmExports.ffw_reset_vol_to_part();
        var ctx = new FatFsMemoryContext(memory, wasmExports, layout);
        return new FatFsDisk(ctx, wasmExports, diskHolder);
    };

    FatFsDisk.prototype.mkfs = function (options) {
        var self = this;
        var opts = options || null;
        this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(opts && opts.path ? opts.path : '');
            var optPtr = 0;
            if (opts !== null) {
                optPtr = scope.alloc(16);
                var view = self._context.view;
                view.setUint8(optPtr, opts.fmt !== undefined ? opts.fmt : FatFsFormat.ANY);
                view.setUint8(optPtr + 1, opts.nFat !== undefined ? opts.nFat : 0);
                view.setUint32(optPtr + 4, opts.align !== undefined ? opts.align : 0, true);
                view.setUint32(optPtr + 8, opts.nRoot !== undefined ? opts.nRoot : 0, true);
                view.setUint32(optPtr + 12, opts.auSize !== undefined ? opts.auSize : 0, true);
            }
            var workPtr = scope.alloc(4096);
            var res = self._exports.f_mkfs(pathPtr, optPtr, workPtr, 4096);
            if (res !== FatFsResult.OK) {
                throw FatFsError('formatting disk', res);
            }
        });
    };

    FatFsDisk.prototype.mount = function (drivePath, opt) {
        var self = this;
        return this._context.enterScope(function (scope) {
            var fsPtr = self._context.alloc(self._context.layout.sizeFatfs);
            self._context.heap.fill(0, fsPtr, fsPtr + self._context.layout.sizeFatfs);
            var pathPtr = scope.allocString(drivePath || '');
            throwIfError(
                'mounting workspace',
                function () {
                    return self._exports.f_mount(fsPtr, pathPtr, opt || 0);
                },
                function () {
                    self._context.free(fsPtr);
                }
            );
            self._mountedPtrs.push(fsPtr);
            return new FatFsObject(fsPtr, self._context);
        });
    };

    FatFsDisk.prototype.unmount = function (drivePath) {
        var self = this;
        this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(drivePath || '');
            throwIfError('unmounting workspace', function () {
                return self._exports.f_mount(0, pathPtr, 0);
            });
        });
        for (var i = 0; i < this._mountedPtrs.length; i++) {
            this._context.free(this._mountedPtrs[i]);
        }
        this._mountedPtrs = [];
    };

    FatFsDisk.prototype.open = function (filePath, mode) {
        var self = this;
        return this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(filePath);
            var fp = self._context.alloc(self._context.layout.sizeFil);
            throwIfError(
                'opening file',
                function () {
                    return self._exports.f_open(fp, pathPtr, mode);
                },
                function () {
                    self._context.free(fp);
                }
            );
            return new FatFsFile(fp, self._exports, self._context);
        });
    };

    FatFsDisk.prototype.session = function (action, drivePath) {
        var p = drivePath || '';
        this.mount(p, 1);
        try {
            return action();
        } finally {
            this.unmount(p);
        }
    };

    FatFsDisk.prototype.readFile = function (filePath, maxFileSize) {
        var info = this.stat(filePath);
        var diskLimit = this._diskHolder && this._diskHolder.bytes ? this._diskHolder.bytes.byteLength : 0;
        var maxAllowed = maxFileSize !== undefined ? maxFileSize : diskLimit;
        if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > maxAllowed) {
            throw new Error(
                'Refusing to read "' + filePath + '": reported size (' + info.size +
                ' bytes) exceeds safe limit (' + maxAllowed + ' bytes).'
            );
        }
        var buf = new Uint8Array(info.size);
        var file = null;
        var succeeded = false;
        try {
            file = this.open(filePath, FatFsMode.READ);
            var offset = 0;
            while (offset < info.size) {
                var chunk = Math.min(info.size - offset, 262144);
                var read = file.read(buf.subarray(offset, offset + chunk), chunk);
                if (read === 0) break;
                offset += read;
            }
            if (offset === info.size) {
                succeeded = true;
                return buf;
            }
            var partial = buf.slice(0, offset);
            buf.fill(0);
            succeeded = true;
            return partial;
        } finally {
            if (file) {
                try { file.close(); } catch (_) {}
            }
            if (!succeeded) {
                buf.fill(0);
            }
        }
    };

    FatFsDisk.prototype.writeFile = function (filePath, contents) {
        var data = contents instanceof Uint8Array ? contents : new Uint8Array(contents);
        var file = this.open(filePath, FatFsMode.WRITE | FatFsMode.CREATE_ALWAYS);
        try {
            var offset = 0;
            while (offset < data.byteLength) {
                var chunk = Math.min(data.byteLength - offset, 262144);
                var written = file.write(data.subarray(offset, offset + chunk), chunk);
                if (written <= 0) {
                    throw new Error('Short write to FAT volume at offset ' + offset);
                }
                offset += written;
            }
        } finally {
            file.close();
        }
    };

    FatFsDisk.prototype.openDir = function (dirPath) {
        var self = this;
        return this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(dirPath);
            var dp = self._context.alloc(self._context.layout.sizeDir);
            throwIfError(
                'opening directory',
                function () {
                    return self._exports.f_opendir(dp, pathPtr);
                },
                function () {
                    self._context.free(dp);
                }
            );
            return new FatFsDir(dp, self._exports, self._context);
        });
    };

    FatFsDisk.prototype.findFirst = function (dirPath, pattern) {
        var self = this;
        return this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(dirPath);
            var patPtr = scope.allocString(pattern);
            var fno = scope.alloc(self._context.layout.sizeFilinfo);
            var dp = self._context.alloc(self._context.layout.sizeDir);
            throwIfError(
                'searching directory',
                function () {
                    return self._exports.f_findfirst(dp, fno, pathPtr, patPtr);
                },
                function () {
                    self._context.free(dp);
                }
            );
            var data = self._context.heap.subarray(fno, fno + self._context.layout.sizeFilinfo);
            return [new FatFsDir(dp, self._exports, self._context), FatFsFileInfo.fromFilInfo(data, self._context.layout)];
        });
    };

    FatFsDisk.prototype.stat = function (filePath) {
        var self = this;
        return this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(filePath);
            var fno = scope.alloc(self._context.layout.sizeFilinfo);
            throwIfError('getting file information', function () {
                return self._exports.f_stat(pathPtr, fno);
            });
            var data = self._context.heap.subarray(fno, fno + self._context.layout.sizeFilinfo);
            return FatFsFileInfo.fromFilInfo(data, self._context.layout);
        });
    };

    FatFsDisk.prototype.unlink = function (targetPath) {
        var self = this;
        this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(targetPath);
            throwIfError('deleting file or directory', function () {
                return self._exports.f_unlink(pathPtr);
            });
        });
    };

    FatFsDisk.prototype.rename = function (oldName, newName) {
        var self = this;
        this._context.enterScope(function (scope) {
            var oldPtr = scope.allocString(oldName);
            var newPtr = scope.allocString(newName);
            throwIfError('renaming file or directory', function () {
                return self._exports.f_rename(oldPtr, newPtr);
            });
        });
    };

    FatFsDisk.prototype.chmod = function (targetPath, attr, mask) {
        var self = this;
        this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(targetPath);
            throwIfError('changing file or directory permissions', function () {
                return self._exports.f_chmod(pathPtr, attr, mask);
            });
        });
    };

    FatFsDisk.prototype.utime = function (targetPath, time) {
        var self = this;
        this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(targetPath);
            var fno = scope.alloc(self._context.layout.sizeFilinfo);
            var fdate = (((time.getFullYear() - 1980) & 127) << 9) | ((time.getMonth() + 1) << 5) | time.getDate();
            var ftime = (time.getHours() << 11) | (time.getMinutes() << 5) | (time.getSeconds() >>> 1);
            self._context.view.setUint16(fno + self._context.layout.lbaSize, fdate, true);
            self._context.view.setUint16(fno + self._context.layout.lbaSize + 2, ftime, true);
            throwIfError('changing timestamp of file or directory', function () {
                return self._exports.f_utime(pathPtr, fno);
            });
        });
    };

    FatFsDisk.prototype.mkdir = function (dirPath) {
        var self = this;
        this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(dirPath);
            throwIfError('creating directory', function () {
                return self._exports.f_mkdir(pathPtr);
            });
        });
    };

    FatFsDisk.prototype.chdir = function (dirPath) {
        var self = this;
        this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(dirPath);
            throwIfError('changing current directory', function () {
                return self._exports.f_chdir(pathPtr);
            });
        });
    };

    FatFsDisk.prototype.chdrive = function (drivePath) {
        var self = this;
        this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(drivePath);
            throwIfError('changing current drive', function () {
                return self._exports.f_chdrive(pathPtr);
            });
        });
    };

    FatFsDisk.prototype.getcwd = function () {
        var self = this;
        return this._context.enterScope(function (scope) {
            var bufPtr = scope.alloc(260);
            throwIfError('getting current directory', function () {
                return self._exports.f_getcwd(bufPtr, 260);
            });
            return self._context.decodeString(bufPtr, 260);
        });
    };

    FatFsDisk.prototype.getFree = function (drivePath) {
        var self = this;
        return this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(drivePath || '');
            var clstPtr = scope.alloc(4);
            var fsPtrPtr = scope.alloc(4);
            throwIfError('getting free space on drive', function () {
                return self._exports.f_getfree(pathPtr, clstPtr, fsPtrPtr);
            });
            return [
                self._context.view.getUint32(clstPtr, true),
                new FatFsObject(self._context.view.getUint32(fsPtrPtr, true), self._context)
            ];
        });
    };

    FatFsDisk.prototype.getLabel = function (drivePath) {
        var self = this;
        return this._context.enterScope(function (scope) {
            var pathPtr = scope.allocString(drivePath || '');
            var bufLen = 64;
            var labelPtr = scope.alloc(bufLen);
            self._context.heap.fill(0, labelPtr, labelPtr + bufLen);
            var vsnPtr = scope.alloc(4);
            throwIfError('getting volume label', function () {
                return self._exports.f_getlabel(pathPtr, labelPtr, vsnPtr);
            });
            return [
                self._context.decodeString(labelPtr, bufLen),
                self._context.view.getUint32(vsnPtr, true)
            ];
        });
    };

    FatFsDisk.prototype.setLabel = function (label) {
        var self = this;
        this._context.enterScope(function (scope) {
            var labelPtr = scope.allocString(label);
            throwIfError('setting volume label', function () {
                return self._exports.f_setlabel(labelPtr);
            });
        });
    };

    FatFsDisk.prototype.fdisk = function (ptbl) {
        var self = this;
        this._context.enterScope(function (scope) {
            var workPtr = scope.alloc(DEFAULT_SECTOR_SIZE);
            var count = Math.min(ptbl.length, 4);
            var lowPtr = scope.alloc(20);
            var highPtr = scope.alloc(20);
            var view = self._context.view;
            for (var i = 0; i < 5; i++) {
                view.setUint32(lowPtr + i * 4, 0, true);
                view.setUint32(highPtr + i * 4, 0, true);
            }
            for (var j = 0; j < count; j++) {
                var pair = splitUint64(ptbl[j]);
                view.setUint32(lowPtr + j * 4, pair[0], true);
                view.setUint32(highPtr + j * 4, pair[1], true);
            }
            throwIfError('partitioning disk', function () {
                return self._exports.ffw_f_fdisk(0, lowPtr, highPtr, workPtr);
            });
            for (var k = 0; k < 4; k++) {
                if (k < count && ptbl[k] > 0) {
                    self._exports.ffw_set_vol_to_part(k, 0, k + 1);
                } else {
                    self._exports.ffw_set_vol_to_part(k, 1, 0);
                }
            }
        });
    };

    FatFsDisk.prototype.wipeMemory = function () {
        this._diskHolder.bytes = null;
        this._mountedPtrs = [];
        this._context.wipe();
    };

    exportsObj.FatFsAttrib = FatFsAttrib;
    exportsObj.FatFsDir = FatFsDir;
    exportsObj.FatFsDisk = FatFsDisk;
    exportsObj.FatFsError = FatFsError;
    exportsObj.FatFsFile = FatFsFile;
    exportsObj.FatFsFileInfo = FatFsFileInfo;
    exportsObj.FatFsFormat = FatFsFormat;
    exportsObj.FatFsIoctl = FatFsIoctl;
    exportsObj.FatFsMode = FatFsMode;
    exportsObj.FatFsResult = FatFsResult;
});
