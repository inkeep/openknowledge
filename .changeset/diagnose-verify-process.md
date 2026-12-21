---
'@inkeep/openknowledge': patch
---

`diagnose process` and `diagnose bundle --pid` now verify the OpenKnowledge process before starting the debugger, so a mistyped or reused process ID won’t stop an unrelated program.
