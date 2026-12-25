---
'@inkeep/openknowledge': patch
---

When another process holds a folder and doesn't finish opening it, `openknowledge brains create_local` now says that it can be retried. On a Mac it mentions the Files & Folders permission where that may be the cause.
