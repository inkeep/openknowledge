---
'@inkeep/openknowledge': patch
---

MCP tool calls with an overlong path or more than 10,000 entries in one argument now fail at once and name the limit. A Cloud brain answer over 16 MiB now returns `output-too-large` and suggests asking for less.
