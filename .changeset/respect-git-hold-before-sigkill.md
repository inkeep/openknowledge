---
'@inkeep/openknowledge': patch
---

`openknowledge stop` no longer force-quits a brain's server when a Git operation starts in its folder while it is shutting down. The server keeps running, so run the command again once Git finishes.
