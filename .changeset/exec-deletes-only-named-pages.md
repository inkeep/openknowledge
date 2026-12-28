---
'@inkeep/openknowledge': patch
---

In `exec`, `rm -rf ""` no longer deletes the current folder, `find -exec grep -q word {} \; -delete` deletes only pages containing the word, and `-prune` without `-depth` protects folders from `-delete`.
