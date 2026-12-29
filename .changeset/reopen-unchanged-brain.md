---
'@inkeep/openknowledge': patch
---

On macOS and Linux, opening a large local brain again is faster, because files that have not changed are no longer read. The first start after this update still reads every file, and so do brains on network, FAT and exFAT drives.
