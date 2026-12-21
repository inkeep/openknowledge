---
'@inkeep/openknowledge': patch
---

Move to Cloud now works when the app and Cloud use the same transfer format but have different database updates. If an update makes an upload fail, check for app updates and start the move again, or try later if the app is current.
