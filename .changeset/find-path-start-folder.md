---
'@inkeep/openknowledge': patch
---

In `exec`, `find notes -type f ! -path 'notes/archive/*' -delete` now spares the archive, as in other shells. Patterns with a backslash, such as `'notes/my\ plans/*'`, match too.
