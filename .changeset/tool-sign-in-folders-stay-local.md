---
'@inkeep/openknowledge': patch
---

OpenKnowledge now keeps more developer-tool sign-in files out of brains, even from tool folders you already sync, and refuses folders such as `~/.m2` and `~/.codex` (not `~/.codex/skills`). If a sign-in file already reached a cloud brain, delete it there and replace that sign-in.
