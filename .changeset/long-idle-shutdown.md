---
'@inkeep/openknowledge': patch
---

`openknowledge start --idle-shutdown` now waits out durations of 25 days or more, such as `600h`, instead of stopping the server right after it starts.
