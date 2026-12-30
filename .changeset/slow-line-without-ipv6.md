---
'@inkeep/openknowledge': patch
---

The desktop app and the `openknowledge` command now reach Cloud over slow lines without IPv6, such as satellite internet, instead of failing after half a second. This holds while Cloud takes less than a second to accept a connection.
