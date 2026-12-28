# 📚 ZevSafe Documentation Index

Welcome to the internal engineering, architecture, and verification documentation for ZevSafe.

---

## 📑 Documents Overview

| Document | Purpose | Description |
|---|---|---|
| [**`FORMAT.md`**](./FORMAT.md) | Binary Format Spec | Authoritative ZevSafe container specification (`ZV3\0`, `PQ1\0`, `ZSK1`, legacy `v1`/`v2`). |
| [**`ARCHITECTURE.md`**](./ARCHITECTURE.md) | System Architecture | Complete 5 GB streaming architecture specification (`ZV3\0` STREAM AEAD container layout, ZIP64 chunking, backpressure flow control, Web Worker threading). |
| [**`WEB_APP_DESIGN.md`**](./WEB_APP_DESIGN.md) | Web App Design | Comprehensive technical design, UI/UX system, and cryptographic baseline. |
| [**`TEST_INFRA.md`**](./TEST_INFRA.md) | Test Infrastructure | Opaque-box test suite architecture, synthetic multi-gigabyte stream generation, and 4-tier storage testing matrix. |
| [**`TEST_READY.md`**](./TEST_READY.md) | Test Readiness Report | Complete test execution summary and verification logs. |
| [**`ORIGINAL_REQUEST.md`**](./ORIGINAL_REQUEST.md) | Milestone Requirements | Original core requirements, memory guardrails (< 150 MB), and acceptance criteria. |
| [**`task.md`**](./task.md) | Task Tracking | Detailed checklist of completed features and active tasks. |
| [**`archive/PROJECT.md`**](./archive/PROJECT.md) | Archived Milestone Plan | Historical v6.7 multi-worker parallel crypto & session key milestone spec. |

---

## 🔗 External & Cross-Repository References
- **Root Project Memory:** [`../PROJECT_MEMORY.md`](../PROJECT_MEMORY.md)
- **User Guide:** [`../how-to-use-zevsafe/index.html`](../how-to-use-zevsafe/index.html)
- **Release Changelog:** [`../CHANGELOG.md`](../CHANGELOG.md) & [`../change-log/index.html`](../change-log/index.html)
- **Android Companion App:** [`../../app-zevsafe/`](../../app-zevsafe/) & [`../../app-zevsafe/PROJECT_MEMORY.md`](../../app-zevsafe/PROJECT_MEMORY.md)
