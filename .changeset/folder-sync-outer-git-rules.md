---
'@inkeep/openknowledge': patch
---

Folders inside a larger Git repository now follow its ignore rules, including `.gitignore` files above them. Before updating, add rules for private files that repository doesn't ignore, because files held back by mistake will upload. Remove private copies already in the cloud.
