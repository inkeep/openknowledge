---
'@inkeep/openknowledge': patch
---

Folder sync and local brains now respect nested repositories' own Git exclusions and keep using your global ignore file when a repository setting breaks. Files already in the cloud stay there, and Move to cloud stops if it can't check a nested repository's rules.
