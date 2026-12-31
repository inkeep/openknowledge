---
"@inkeep/openknowledge": patch
---

Renames now update single-line Markdown links whose URL starts immediately after `](` when the title contains escaped delimiters or whitespace precedes the closing `)`. Notion imports keep database pages containing just a titled link to their own CSV, along with that file.
