---
"@inkeep/openknowledge": patch
---

On Linux, OpenKnowledge's background process starts when another edition of OpenKnowledge ran first. If that edition left `~/.openknowledge` writable by your own group, the next start makes the folder private to you.
