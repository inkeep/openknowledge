---
'@inkeep/openknowledge': patch
---

Renaming a skill no longer corrupts files that aren't valid UTF-8 or follows a `references` link out of a skill, and skills named `references` keep their graph links and backlinks. If a skill's own `SKILL.md` isn't UTF-8, save it as UTF-8 before renaming.
