---
'@inkeep/openknowledge': patch
---

When the answer to an `exec` command is lost, the error now asks you to check the current state only if the command changes files, so a failed `ls` or `cat` no longer sends agents to check for a change it could not make.
