---
'@inkeep/openknowledge': patch
---

When a brain's folder is opened through a symlink, the question before a Claude Code chat now checks the parent folders of the brain's real folder for hooks and settings, the ones Claude Code loads. Before, it checked the folders above the link instead.
