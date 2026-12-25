---
'@inkeep/openknowledge': patch
---

In the `exec` command and tool, `bash` and `sh` take their usual options, such as `bash -lc '…'`, `bash -e` and `bash -euo pipefail`, instead of looking for a file with that name.
