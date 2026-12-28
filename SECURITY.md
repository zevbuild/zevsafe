# Security Policy

ZevSafe is a 100% client-side, zero-knowledge file and folder encryption suite ([`zevsafe.pages.dev`](https://zevsafe.pages.dev)). This document defines supported versions, how to report vulnerabilities privately, and ZevSafe's threat model and explicit limitations.

---

## Supported Versions

ZevSafe uses sequential, date-based release tags (`vYYYY.MM.DD.N`) on the `main` branch. Fixes ship **forward-only** as new release tags; old tags are not patched in place.

| Product / Surface | Status | Security Updates | Notes |
| --- | --- | --- | --- |
| **ZevSafe Web PWA (`main` / `https://zevsafe.pages.dev`)** | Active | Latest `vYYYY.MM.DD.N` release only | Check the deployed release via [`https://zevsafe.pages.dev/version.json`](https://zevsafe.pages.dev/version.json) or `.\scripts\history.cmd -CheckLive`. |
| **Vault Formats (`.zsafe` / `.zevsafe` / `.zev`)** | Active | Latest `vYYYY.MM.DD.N` release only | Primary write format: `ZV3\0` STREAM AEAD (with optional `V3_FLAG_PQC` / `PQ1\0` ML-KEM-1024 mode). Read-only backward compatibility for `ZV2\0` (v2) and legacy v1 vaults. |
| **VeraCrypt Container Tool (`/veracrypt/`)** | Active | Latest `vYYYY.MM.DD.N` release only | Standard VeraCrypt v5 `.hc` containers only (AES-256-XTS, PBKDF2-HMAC-SHA-512 with optional PIM & 64-byte CRC-32 keyfile mixing; FAT12/16/32/exFAT read/write via vendored `fatfs-wasm`, read-only NTFS). |
| **Desktop CLI Scripts (`tools/`)** | Active | Latest `vYYYY.MM.DD.N` release only | Windows PowerShell/Batch scripts (`tools/encrypt.ps1`, `tools/decrypt.ps1`, `*.bat`). Note: these scripts implement a standalone streaming ZIP format (PBKDF2-HMAC-SHA256, 100,000 rounds + AES-256-CBC + HMAC-SHA256) rather than `ZV3\0` — see [Known Caveats](#known-documented-caveats). |
| **Prior `vYYYY.MM.DD.N` / `v8.x` tags & forks** | Unsupported | None | Upgrade to the latest `vYYYY.MM.DD.N` release on `main`. |
| **Native Android App (`app-zevsafe`)** | **Deprecated & Archived** | **None** | Archived at [`zevbuild/app-zevsafe`](https://github.com/zevbuild/app-zevsafe). Mobile users should use the Web PWA at [`https://zevsafe.pages.dev`](https://zevsafe.pages.dev). |

---

## Reporting a Vulnerability

**Please report security vulnerabilities privately.** Do **not** open public GitHub issues, pull requests, or discussions for unpatched vulnerabilities.

### Reporting Channels

- **Primary (preferred):** GitHub Private Vulnerability Reporting — [`https://github.com/zevbuild/zevsafe/security/advisories/new`](https://github.com/zevbuild/zevsafe/security/advisories/new)
- **Fallback (email):** `zevbuildstudio@gmail.com`
  - **PGP notice:** No PGP key is published yet. Reports sent via email are not protected by project-level PGP encryption.
  - **Never** attach or send real user files, vault passphrases, keyfiles, or `.zsk` secret keys.

### What to Include

To help reproduce and triage efficiently, please include:

1. **Affected version or route:** Release tag (`vYYYY.MM.DD.N`), commit SHA, or URL/path (e.g., `/`, `/veracrypt/`, `tools/decrypt.ps1`).
2. **Affected component:** Specific file(s) or module(s) (e.g., `js/stream-crypto.js`, `js/pqc-envelope.js`, `sw.js`, `js/veracrypt/ntfs-volume.js`).
3. **Threat scenario & assumptions:** Attacker position, required user interaction, browser/OS version, and any non-default options enabled (e.g., Argon2id, PQC mode, HTML preview JS toggle).
4. **Minimal proof of concept:** Reproduction steps or a minimal script using **synthetic test data only**.
5. **Impact:** What confidentiality, integrity, availability, CSP, or memory property is affected.
6. **Suggested remediation (optional):** Proposed fix or patch approach if you have one.

### Best-Effort Response Targets

ZevSafe is maintained as a volunteer open-source project. The following timelines are **best-effort targets, not an SLA guarantee**:

- **Initial acknowledgment:** within ~72 hours.
- **Triage & severity assessment update:** within ~7 days.
- **Coordinated disclosure:** after a fix release tag (`vYYYY.MM.DD.N`) ships on `main`, typically targeting up to 90 days depending on severity and complexity.

### Scope & Safe Harbor

- **Local / offline testing only:** Reproduce issues against a local clone (e.g., `localhost`) or an offline browser session. Do **not** attack, scan, fuzz, or stress-test `https://zevsafe.pages.dev`, Cloudflare Pages hosting, GitHub infrastructure, or other users.
- **Safe harbor:** Good-faith security research conducted in line with this policy and applicable law is welcomed.
- **No paid bug bounty:** ZevSafe does not operate a paid bug bounty program. Coordinated disclosure is volunteer/open-source, with optional public credit in release notes/advisories upon request.

---

## Security Architecture & Threat Model

All cryptography executes locally in the user's browser or workstation. There is no backend API, database, account system, telemetry, or cloud key management service.

### Protected Assets

- Plaintext files, folders, directory trees, and in-session edited/created notes.
- User passphrases / passwords.
- Optional 2FA physical keyfiles.
- Opt-in ML-KEM-1024 secret keys (armored `.zsk` encrypted with a 54-byte `ZSK1` header + AES-256-GCM; raw 3,168-byte decapsulation key in volatile RAM while unlocked).
- Derived session `CryptoKey` objects, decrypted chunk caches, preview/media `blob:` URLs, and plaintext buffers in volatile RAM.
- VeraCrypt `.hc` container keys, header material, decrypted filesystem contents, and `fatfs-wasm` linear memory while unlocked.

### In-Scope Threats (Mitigated)

| Threat | Mitigation (verified in repository code) |
| --- | --- |
| **Untrusted storage & passive cloud/media compromise** | `ZV3\0` containers encrypt payload and catalog data with **AES-256-GCM** (256-bit key, 128-bit tag) and a 32-byte CSPRNG salt (`crypto.getRandomValues`). Key derivation (`js/stream-crypto.js`, `js/argon2id.js`) supports **PBKDF2-HMAC-SHA512** (`600,000` default, `1,200,000` High, or `2,400,000` Maximum rounds; enforced browser floor `100,000`, ceiling `MAX_PBKDF2_ITERATIONS = 10,000,000`) or **Argon2id (RFC 9106)** (`m = 65536 KiB` / 64 MiB, `t = 3`, `p = 4` default; bounded `p ∈ [1, 16]`, `m ∈ [8p, 524288 KiB]`, `t ∈ [1, 20]`). VeraCrypt (`/veracrypt/`) uses **AES-256-XTS** over 512-byte sectors with **PBKDF2-HMAC-SHA-512** (`500,000` default, or `15,000 + PIM × 1,000` with `MAX_PIM = 100,000`). |
| **Ciphertext tampering, bit-flipping, truncation & chunk reordering** | Each `ZV3\0` chunk uses a deterministic 12-byte IV (`BaseIVPrefix(7B) ‖ Uint32BE(chunkIndex)(4B) ‖ isLast(1B)`), a 42-byte AAD block (`'ZV3\0'(4B) ‖ Version(1B) ‖ Salt(32B) ‖ Uint32BE(chunkIndex)(4B) ‖ isLast(1B)`), and a 16-byte AES-GCM tag. `createChunkDecryptorStream` holds one chunk to confirm `isLast` before emitting final plaintext, failing with `OperationError` on tampering, reordering, or truncation. (See [`SEC-HIGH-08`](#known-documented-caveats) for the tail manifest trailer caveat.) `tools/decrypt.ps1` verifies HMAC-SHA256 using a constant-time comparison loop prior to decrypting. |
| **Offline brute-force guessing** | Configurable KDF work factors (PBKDF2-HMAC-SHA512 `600k–2.4M` rounds or Argon2id 64 MiB) raise per-guess cost. Optional 2FA keyfiles mix `SHA-256(keyfileBytes)` via XOR in classical `ZV3\0` mode, `SHA-512(keyfileBytes)` inside `HKDF-SHA512` in PQC mode, or the 64-byte CRC-32 pool (first 1 MiB per file) in VeraCrypt. Armored `.zsk` secret keys are protected with AES-256-GCM (AAD = 54-byte `ZSK1` header) using Argon2id (`m ∈ [65536, 262144] KiB`, fixed `t = 3, p = 4`) or PBKDF2-HMAC-SHA512 (`[100000, 10000000]`, default `600,000`). |
| **Harvest-now-decrypt-later quantum attacks (opt-in only)** | Mitigated **only** when the user explicitly enables `V3_FLAG_PQC (0x08)` **ML-KEM-1024 (FIPS 203)** mode (`js/ml-kem.js`, `js/pqc-envelope.js`), which attaches a 1,586-byte `PQ1\0` envelope (Pure `suiteId=0x01, kdfMode=0x00` or Hybrid `suiteId=0x02` with PBKDF2-SHA512 `kdfMode=0x01` or Argon2id `kdfMode=0x02`) combined via `HKDF-SHA512`. **Default** password-only `ZV3\0`, legacy `v1`/`v2`, VeraCrypt `.hc`, and CLI vaults are classical cryptography only and do **not** defend against future quantum adversaries. |
| **Network exfiltration, XSS, clickjacking & CDN drift** | Zero external runtime calls, analytics, or font CDNs. Cloudflare Pages edge headers (`_headers`) enforce strict root `/*` CSP (`default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self' blob:; connect-src 'self' blob: data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none';`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, and restrictive `Permissions-Policy` (`camera=(self)` for QR scanning; other hardware permissions disabled). `'wasm-unsafe-eval'` is scoped **strictly** to `/veracrypt/*` (for vendored `fatfs.wasm`). (Note: documentation routes `/blog/*`, `/change-log/*`, `/device-power/*`, `/how-to-use-zevsafe/*`, `/security-audit/*` use `script-src 'self'` with `style-src 'self' 'unsafe-inline'`; `/knowledge/*` still carries `'unsafe-inline'` in `script-src`/`style-src`.) HTML preview in `js/document-viewer.js` injects a zero-network CSP (`default-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none';`) inside an iframe with `sandbox=""` (`script-src 'none'`) and `referrerpolicy="no-referrer"` by default; optional user-enabled `allow-scripts` resets to off when switching files. Toast rendering (`showToast`) uses safe DOM `textContent`, and opening SVG/HTML in new tabs is blocked. |
| **Malicious archives, crafted containers & resource exhaustion** | `StreamPacker.sanitizeZipPath`, `StreamUnpacker.sanitizeEntryPath`, and `app.js` batch downloads strip ASCII control bytes (`\x00-\x1F`, `\x7F`), drive letters, backslashes, `..` segments (stack-based), NTFS colons (`:`), and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`). `tools/decrypt.ps1` enforces canonical `Path.GetFullPath` containment, rejects control chars, `:`, reserved device names, and `FileAttributes.ReparsePoint` symlinks, and caps extraction at `2 GB` per entry / `10 GB` total (`tools/encrypt.ps1` skips reparse points). `parseContainerHeader` rejects unknown magic/version, reserved flags (`flags & ~0x0F`), `chunkSize` outside `[1 KB, 64 MB]`, and `manifestOffset < 77`. `decompressDeflateRaw` enforces a `512 MiB` ceiling (`HARD_MAX_DECOMPRESS_BYTES`). `js/pqc-envelope.js` enforces zero reserved bytes (`PQ1\0[7]`, `ZSK1[5]`), valid `suiteId`/`kdfMode` pairs, FIPS 203 `ekPKE` modulus & `h` hash checks, and canonical Base64/armor parsing. `js/veracrypt/ntfs-volume.js` caps `$ATTRIBUTE_LIST` (`16 MiB`), `readFile` (`512 MiB`), `MAX_INDX_BLOCKS` (`16,384`), `MAX_INDEX_DEPTH` (`64`), `MAX_ATTR_LIST_RECORDS` (`1,024`), and `MAX_DIR_ENTRIES` (`100,000`), and rejects EFS-encrypted/LZNT1-compressed streams; `fatfs.js` checks unsigned bounds and `malloc === 0`. |
| **Browser persistence leakage & Service Worker isolation** | `sw.js` never caches non-GET requests, `blob:` / `data:` URLs, `.zsafe` / `.zevsafe` / `.zev` files (case-insensitive), or `/version.json`. Synthetic `/_stream_download` and `/_stream_media` routes verify `Sec-Fetch-Site` (`same-origin` or `none`, else HTTP `403`) and use CSPRNG tokens. Decryption operates in volatile RAM only (no IndexedDB, Cache Storage, or `localStorage` persistence of plaintext). Precursor buffers (`passwordBytes`, `rawKeyBytes`, `mixedKey`, `keyfileHash`, `ssBytes`, `ikm`, `derivedRaw`) are zeroized with `.fill(0)` in `try...finally` blocks. `lockVaultSession()` / `lockV3VaultSession()` zeroes `keyfileBytes` and cached chunks, clears overlays, revokes tracked `blob:` URLs, closes viewer modals and media stream routes, and scrubs password/keyfile inputs on close, lock, `beforeunload`, and `pagehide`. VeraCrypt `lock()` wipes keys, buffers, and WASM linear memory (`wipeMemory()`). |

### Out-of-Scope Threats & Explicit Limitations (Trust Assumptions)

ZevSafe explicitly assumes a trustworthy client OS, browser binary, and execution environment. The following are **out of scope** or **fundamental limitations**:

- **Compromised OS or endpoint:** Malware, rootkits, keyloggers, spyware, screen recorders, or malicious local users with memory/process access.
- **Malicious browser extensions:** Extensions granted access to the page DOM, clipboard, scripts, or WebCrypto calls can intercept passphrases or decrypted data.
- **Physical RAM forensics & GC retention:** Cold-boot attacks, hibernation/swap files, or crash dumps while a vault is unlocked. Furthermore, JavaScript engines do not guarantee physical scrubbing of immutable JS strings or garbage-collected buffer copies (such as evicted LRU chunk buffers before explicit lock/clear).
- **Weak, reused, or lost credentials:** Brute-forcing low-entropy passwords is always possible offline regardless of KDF tier. Because ZevSafe is zero-knowledge, **lost passwords, keyfiles, or `.zsk` secret keys cannot be recovered** — there is no reset mechanism or backdoor.
- **No hardware constant-time guarantees in JavaScript:** As noted in `js/ml-kem.js`, JavaScript runtimes (V8, SpiderMonkey, JavaScriptCore) cannot guarantee hardware constant-time execution due to JIT compilation and runtime optimizations. `js/ml-kem.js` uses branchless masking for implicit rejection and modular reduction and zeroizes ephemeral secret buffers, but timing/microarchitectural side channels against a co-located attacker cannot be ruled out.
- **Traffic & file metadata:** Initial web app loading exposes standard HTTP connection metadata (IP address, timestamp, user-agent, requested URLs) to Cloudflare Pages and network observers unless ZevSafe is run offline (e.g., via the USB Air-Gap Kit). Vault filenames, file sizes, timestamps, and unencrypted `ZV3\0` header fields (`MAGIC`, `VERSION`, `FLAGS` including keyfile/Argon2id/PQC bits, `CHUNK_SIZE`, `SALT`, `BASE_IV_PREFIX`, `MANIFEST_OFFSET`) are visible to anyone with access to the encrypted file.
- **User-opted external credential paths:** Saving passwords to a browser/extension password manager, copying secrets to the OS clipboard, printing Paper-Safe sheets, or opting to embed a password in a Master Keycard QR code places those copies under the security of those external mediums.
- **VeraCrypt feature boundaries:** `/veracrypt/` does **not** support hidden volumes, system/boot encryption, Serpent/Twofish/Camellia/cascades, Argon2id/SHA-256/Whirlpool/Streebog/BLAKE2s KDFs, or write access to NTFS containers.
- **Native Android deprecation:** `app-zevsafe` is archived and unmaintained; vulnerabilities specific to it will not be patched.

### Known Documented Caveats

1. **`SEC-HIGH-08` — Tail Manifest Trailer Omits AAD (Documented):**
   In `ZV3\0`, individual payload chunks bind a 42-byte AAD, whereas the encrypted tail manifest trailer (`js/stream-packer.js`, `js/stream-unpacker.js`, [`docs/FORMAT.md`](docs/FORMAT.md) §6.1) is encrypted with AES-256-GCM **without** `additionalData` (not cryptographically bound to the header salt or `manifestOffset`). Retained in `ZV3\0` for backward compatibility and noted for mandatory AAD binding in a future `ZV4\0` container revision.
2. **Duress Decoy `C1` Container Format Redesign (Deferred):**
   Tracked in `PROJECT_MEMORY.md` as deferred architectural work. Although `V3_FLAG_DURESS (0x02)` is suppressed in the header, the dual-manifest trailer structure alters container tail layout/size and must not be assumed to provide absolute forensic deniability against an adversary performing structural or byte-length analysis. Pure PQC + Duress is rejected; Hybrid PQC + Duress + 2FA is supported.
3. **Desktop CLI Script Format Divergence (`tools/`):**
   While `docs/FORMAT.md` and `PROJECT_MEMORY.md` historically group desktop CLI tools with `ZV3\0`, actual source code in `tools/encrypt.ps1` and `tools/decrypt.ps1` implements a standalone streaming ZIP container (`[Salt (16B) | HMAC-SHA256 (32B) | AES-256-CBC(ZIP)]`, `PBKDF2-HMAC-SHA256` at `100,000` rounds). Those scripts are hardened against Zip-Slip, ADS, reserved names, symlinks, and zip bombs, and use constant-time MAC verification, but they do **not** read or write browser `ZV3\0` `.zsafe` vaults.
4. **Independent Third-Party Cryptographic Audit Status:**
   No independent, paid third-party cryptographic audit has been completed. The published October 20, 2026 report ([`docs/audit-reports/SECURITY_AUDIT_REPORT.md`](docs/audit-reports/SECURITY_AUDIT_REPORT.md)) is a **dated internal engineering snapshot and remediation assessment** performed before later additions such as `/veracrypt/` and opt-in ML-KEM-1024 PQC. Subsequent modules are covered by automated unit/integration/security regression suites and known-answer tests (including FIPS 203 OpenSSL 3.5.9 interoperability checks for `js/ml-kem.js`), which are **not** a substitute for an independent external audit.
5. **Production `dist/` Exclusion:**
   `SECURITY.md` is intentionally excluded from `dist/` and Cloudflare Pages static deployment (`tools/shared-whitelist.js` excludes root `*.md` files, enforced by `test/pwa/test-dist-completeness.js`). It is published from the Git repository root on GitHub.

---

## References

- [`docs/FORMAT.md`](docs/FORMAT.md) — ZevSafe Binary Container Specification (`ZV3\0`, `PQ1\0`, `ZSK1`, legacy `v1`/`v2`)
- [`docs/audit-reports/SECURITY_AUDIT_REPORT.md`](docs/audit-reports/SECURITY_AUDIT_REPORT.md) — October 20, 2026 internal security audit & hardening snapshot
- [ZevSafe Security Audit Web Summary](https://zevsafe.pages.dev/security-audit/) — Interactive overview of the October 2026 assessment
- [`LICENSE`](LICENSE) — Apache License, Version 2.0
- [`NOTICE`](NOTICE) — Copyright, trademark carve-out, and third-party attributions
