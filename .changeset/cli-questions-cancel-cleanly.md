---
'@inkeep/openknowledge': patch
---

Pressing Ctrl+C or Ctrl+D when `openknowledge` asks before an uninstall, a folder upload or a switch of the synced branch now cancels with exit code 130 instead of printing an error. Nothing is removed, uploaded or switched.
