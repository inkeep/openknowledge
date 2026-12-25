---
'@inkeep/openknowledge': patch
---

Connecting Claude Code now works when OpenKnowledge starts with `CLAUDE_CONFIG_DIR` set: OpenKnowledge adds its MCP server to that folder. The Skill still goes to `~/.claude`, which Claude Code doesn't read then. If Claude showed as connected before, connect it again under Settings › Agent connections.
