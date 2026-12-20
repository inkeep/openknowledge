---
'@inkeep/openknowledge': patch
'@inkeep/openknowledge-server': patch
---

On macOS and Linux, `uninstall` now discovers only your account’s servers in the process list. If cleanup stops, check that the selected folder still points to the same location and confirm no server is using it before removing a stale lock.
