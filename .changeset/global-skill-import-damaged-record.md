---
'@inkeep/openknowledge': patch
---

Importing a global skill while its `skills-lock.json` is damaged now stops before anything is installed and names the file to repair, instead of installing the skill and ending in a general error.
