---
'@inkeep/openknowledge': patch
---

When `exec` is refused before it reaches a brain, for example because Cloud is unreachable, the error now carries `appliedNothing: true`, so scripts and agents can retry without reading the file first. It is still missing when the background process could not be started or reached.
