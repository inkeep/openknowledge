---
'@inkeep/openknowledge': patch
---

In `exec`, `grep -r` without a path searches the current folder, and `grep` takes grouped options, `-H`, `-I` and `-s`, follows symbolic links with `-R`, and names a folder that doesn't exist. `ls -la` shows the folder's own date.
