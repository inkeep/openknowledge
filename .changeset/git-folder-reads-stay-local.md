---
'@inkeep/openknowledge': patch
---

OpenKnowledge no longer runs programs that a folder's Git settings name. On Windows, it no longer follows those settings or `.git` files to network shares: cloud folder sync pauses until you remove the network path or sync a local clone. Add files only the share's rules excluded to `.gitignore`.
