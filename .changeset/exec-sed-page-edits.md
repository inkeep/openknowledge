---
'@inkeep/openknowledge': patch
---

`sed` in `exec` now inserts text without a stray backslash, replaces a range of lines once, and prints the whole selected section. It rejects `-i.bak` and unknown substitution flags before editing.
