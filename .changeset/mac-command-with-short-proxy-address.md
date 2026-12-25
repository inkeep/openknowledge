---
'@inkeep/openknowledge': patch
---

On a Mac, the app's `openknowledge` command now starts when `HTTPS_PROXY` or `HTTP_PROXY` has no scheme, as in `proxy.example.com:8080`. It says that it can't use that address and connects directly.
