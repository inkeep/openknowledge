---
'@inkeep/openknowledge': patch
---

Folder sync now skips a Cloud symlink whose path names the synced folder itself or a place outside it, or whose target leads outside it, without clearing the folder at that path first. Switching branches in a worktree kept inside a bare Git repository now pauses folder sync too.
