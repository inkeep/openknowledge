---
'@inkeep/openknowledge': patch
---

An agent can now remove repeated phrases with `sed -E 's/(.+), \1/\1/'` without stopping at a line like `tea, milk, coffee`. A match error on a later page can still leave earlier in-place edits saved.
