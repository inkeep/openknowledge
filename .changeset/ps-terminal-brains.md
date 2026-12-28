---
'@inkeep/openknowledge': patch
---

`openknowledge ps` now lists brains started with `openknowledge start` until they have ended, even when the background process is off. In `--json`, their `localBrains` entries have `managed: false`.
