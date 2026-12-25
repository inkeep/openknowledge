---
'@inkeep/openknowledge': patch
---

While folder sync is paused because the folder is on another Git branch, permanently deleting an attachment is refused, as moving it to the Trash already is. It used to remove the file from the branch you had checked out.
