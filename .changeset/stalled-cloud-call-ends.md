---
'@inkeep/openknowledge': patch
---

Agent tool calls and `openknowledge upload` now end at their time limit or when cancelled, instead of sometimes waiting forever, if a brain stops partway through its answer.
