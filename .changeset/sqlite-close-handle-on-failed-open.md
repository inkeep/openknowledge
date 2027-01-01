---
'@inkeep/openknowledge': patch
---

When a local brain can't open because its database is damaged or locked, OpenKnowledge no longer keeps the database file open, which on Windows could stop you from moving or replacing it.
