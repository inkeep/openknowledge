---
'@inkeep/openknowledge': patch
---

On Linux and Windows, the app's `openknowledge` command now follows `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` for its own connections, as on macOS. Behind a proxy, importing a skill from a website needs that site in `NO_PROXY`, or `NODE_USE_ENV_PROXY=0` to connect directly.
