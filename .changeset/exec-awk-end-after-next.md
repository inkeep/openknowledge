---
'@inkeep/openknowledge': patch
---

An AI tool's `awk` command now runs all of its `END` block when the last line was skipped with `next` or `nextfile`. It used to stop after the block's first statement, so it could print too little or nothing.
