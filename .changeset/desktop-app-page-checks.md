---
'@inkeep/openknowledge': patch
'@inkeep/open-knowledge-desktop': patch
---

OpenKnowledge Desktop now verifies page origin on window-scoped actions, rejects built-in file paths containing a colon, and excludes local `.env` and `.dev.vars` files from packaged internal dependencies.
