---
'@inkeep/openknowledge': patch
---

An AI tool's `awk` command no longer leaves lines out of a page when a loop's last pass ends in `continue`. It used to skip the statements after the loop and still report success.
