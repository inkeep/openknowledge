---
'@inkeep/openknowledge': patch
---

In `exec`, `xargs -I`, `while read`, `mapfile`, `for name; do`, `find -exec` and `tr '\n' '\0'` now keep page names with spaces, accents or emoji whole, instead of missing pages or changing others.
