---
'@inkeep/openknowledge': patch
---

The uv that OpenKnowledge downloads for Python agents is now 0.14.0, with current root certificates. If you set `SSL_CERT_FILE` or `SSL_CERT_DIR`, make sure at least one leads to a valid certificate or unset them, because agent installs now fail otherwise.
