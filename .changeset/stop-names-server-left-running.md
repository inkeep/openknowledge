---
'@inkeep/openknowledge': patch
---

`openknowledge stop <brain>` no longer reports only "Stopped" when another server with that name may still be running. It names each server it couldn't confirm stopped, and now exits with an error.
