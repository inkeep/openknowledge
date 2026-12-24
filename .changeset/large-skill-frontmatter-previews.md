---
'@inkeep/openknowledge': patch
---

Previewing a skill stays fast when its SKILL.md has very large frontmatter. Skills, tags and shell results now treat frontmatter over 64 KiB as unreadable, like invalid YAML: shorten it so agents can load the skill.
