---
'@inkeep/openknowledge': patch
---

Replacing a Markdown page through the document API no longer lets earlier Undo steps insert stray text. Other sessions and the Markdown editor lose earlier steps on a full replacement. The visual editor keeps steps confined to unchanged top-level blocks.
