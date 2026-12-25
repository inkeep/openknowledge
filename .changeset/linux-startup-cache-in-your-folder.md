---
'@inkeep/openknowledge': patch
---

On Linux, and on macOS when `TMPDIR` is unset or shared, OpenKnowledge now keeps its startup cache in your own cache folder instead of `/tmp`, so other accounts can't change it.
