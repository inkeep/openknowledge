---
'@inkeep/openknowledge': patch
---

`openknowledge stop` now ends a server left by an earlier run that has stopped responding, unless the background process had taken it over before it hung. A server that is still shutting down is left to finish.
