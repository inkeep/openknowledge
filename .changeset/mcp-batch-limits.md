---
'@inkeep/openknowledge': patch
---

An MCP batch sent to Cloud can hold up to 32 messages, each counting toward your account's limit of 32 concurrent MCP requests, and its answers share one 16 MiB limit. Split a batch that goes over either limit.
