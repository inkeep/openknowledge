---
'@inkeep/openknowledge': patch
---

`openknowledge stop` and `openknowledge ps` now name the background process's record and exit with an error when its owner or permissions are wrong. `stop` also does so when it can't read the record, after stopping what it could.
