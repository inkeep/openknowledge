---
'@inkeep/openknowledge': patch
---

The local server now refuses skill registry lookups from pages on other sites even without an `Origin` header, as it does for other local requests.
