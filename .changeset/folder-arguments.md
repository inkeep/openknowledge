---
'@inkeep/openknowledge': patch
---

When `bind_folder` lacks a brain, or `sync_folder` has both a folder and a brain or neither, the answer now names the missing argument instead of `server-outdated`. The command then exits with 64, as documented, instead of 1.
