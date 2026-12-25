---
'@inkeep/openknowledge': patch
---

`openknowledge stop <brain>` no longer says a brain isn't running when it couldn't read a process record or the brain's server lock. It names the file it couldn't read, and exits with an error.
