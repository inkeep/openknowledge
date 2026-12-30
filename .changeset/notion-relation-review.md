---
"@inkeep/openknowledge": patch
---

Rerunning `migrate notion --remove-csv` now keeps the CSV for review when a relation points to a different page with the same title. If `--strip-ids` already removed the IDs that tell those pages apart, compare the relations yourself first.
