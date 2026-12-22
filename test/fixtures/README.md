# Local Test Fixtures

Fixtures in this folder are strictly for **local regression and upgrade testing** and are **never committed, built into `dist/`, or pushed to `origin/main`**.

| File | Size | Password | Notes |
| --- | --- | --- | --- |
| `test-of-zevsafe.zsafe` | `45,870,689` bytes (~43.7 MiB) | `1234` | Multi-folder `.zsafe` vault containing mixed media (images, videos, etc.) for testing upgrades. Ignored by `.gitignore` (`*.zsafe`). |
