---
'@inkeep/openknowledge': patch
---

Moving or deleting a synced folder no longer deletes the cloud copies of files that its own ignore rules already excluded. Those copies can download again to the old path.
