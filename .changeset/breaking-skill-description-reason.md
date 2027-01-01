---
'@inkeep/openknowledge': minor
---

The skills API, MCP `skills` tool and `openknowledge skills` commands now return square brackets in descriptions with XML tags, and no longer report `description_xml_tags` in `unservableReason`. Sending a bracketed description back keeps the original in `SKILL.md`.
