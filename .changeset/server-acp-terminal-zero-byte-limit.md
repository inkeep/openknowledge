---
'@inkeep/openknowledge': patch
---

ACP terminal requests specifying a zero output byte limit now retain zero bytes and report truncation when output is emitted, instead of falling back to the 1 MiB default.
