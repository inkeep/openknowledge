---
'@inkeep/openknowledge': patch
---

OpenKnowledge Cloud pages in the app and folder sync's live connections now go through `HTTPS_PROXY` or `HTTP_PROXY` when [environment proxy mode](https://openknowledge.ai/docs/reference/configuration#environment-proxies) is on, except to hosts in `NO_PROXY`.
