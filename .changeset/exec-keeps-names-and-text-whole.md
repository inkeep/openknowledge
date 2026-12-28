---
'@inkeep/openknowledge': patch
---

In `exec`, `cat … 2>/dev/null` keeps accents, `grep` reads pages with `[` in their name, `sort` no longer joins the last line of one page to the next, and `grep -lZ`, `sort -z` and `tr ' /' '-_'` work.
