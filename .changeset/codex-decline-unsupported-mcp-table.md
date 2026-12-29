---
'@inkeep/openknowledge': patch
---

When Codex defines the OpenKnowledge MCP server as an array of tables, the CLI now reports that it couldn’t update the entry and leaves `config.toml` untouched. To connect, change `[[mcp_servers.openknowledge]]` to `[mcp_servers.openknowledge]`.
