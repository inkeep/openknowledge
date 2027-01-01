---
'@inkeep/openknowledge': patch
---

Refuse removing brain settings sections that depend on shared YAML aliases so shared values stay intact, and refuse creating a new saved theme when the themes folder is already full so existing themes remain readable.
