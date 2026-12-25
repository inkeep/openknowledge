---
'@inkeep/openknowledge': patch
'@inkeep/open-knowledge-desktop': patch
---

On Windows, text that you or an AI tool pipe into `openknowledge` in PowerShell is now saved. It used to get lost, and the page was saved empty. A piped command that fails now ends with its own exit code instead of 0.
