---
'@inkeep/openknowledge': patch
---

Removing the `openknowledge` terminal command in Settings now deletes shell files that adding it created, as `openknowledge uninstall` does. Both keep an empty file of your own, unless an earlier version added the command to it.
