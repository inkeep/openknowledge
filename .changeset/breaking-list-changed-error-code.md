---
'@inkeep/openknowledge': minor
---

When a list changes and your cursor stops working, the API now answers `412` `LISTING_CHANGED` instead of `CURSOR_STALE`, `CONCURRENT_OPERATION` or `PRECONDITION_FAILED`: start again from the first page. If an older app can't load a sharing or member list, load it again or update the app.
