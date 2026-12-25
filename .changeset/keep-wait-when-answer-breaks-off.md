---
'@inkeep/openknowledge': patch
---

When the connection drops while OpenKnowledge Cloud is answering that it is busy, folder sync and the app's file list now wait as long as Cloud asked before trying again, and commands that call the Cloud API say how long to wait.
