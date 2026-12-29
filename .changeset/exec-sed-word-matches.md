---
'@inkeep/openknowledge': patch
---

In `exec`, `sed` can now replace whole words with `\<` and `\>` and remove repeats such as `go go` with `\(go\) \1`. If the match is uncertain, the command stops with an error.
