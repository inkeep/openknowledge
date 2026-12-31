---
'@inkeep/openknowledge': patch
---

Piping requests into the Cloud MCP proxy and closing standard input now waits for Cloud's replies before it exits, including streamed ones. If 125 seconds pass with no request sent and nothing received, each request still open gets an error.
