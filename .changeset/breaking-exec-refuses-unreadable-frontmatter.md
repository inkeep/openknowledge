---
'@inkeep/openknowledge': minor
---

The `exec` tool now refuses, and saves nothing from, a command that would give a page frontmatter the Properties panel cannot read, such as an unquoted value containing `: `. Frontmatter that was already unreadable is still saved when a command carries it unchanged.
