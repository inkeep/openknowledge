---
'@inkeep/openknowledge': patch
---

When `exec` refuses a save, pages the command had read no longer count as seen, so the tool's next save can't overwrite words it was never shown.
