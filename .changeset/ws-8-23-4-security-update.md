---
'@inkeep/openknowledge': patch
---

Updated the WebSocket library (`ws`) to `8.23.4` with upstream denial-of-service fixes. After updating, restart servers and reconnect AI tools that were running before, because they keep the earlier version.
