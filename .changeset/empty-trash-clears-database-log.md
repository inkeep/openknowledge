---
'@inkeep/openknowledge': patch
---

In a brain on this computer, emptying the Trash or deleting a page for good now also clears its text from the database's write-ahead log. Traces can still remain in unused space inside the database.
