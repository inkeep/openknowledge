---
'@inkeep/openknowledge': patch
---

In long settings text pasted under a heading, a blank line after `body: |` or `body: >` no longer causes the message to lose its indentation, unless the text also has other Markdown, such as bold words.
