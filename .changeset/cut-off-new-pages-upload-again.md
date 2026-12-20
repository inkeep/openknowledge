---
'@inkeep/openknowledge': patch
---

New pages whose upload to Cloud was cut off by a crash or lost connection now upload again on their own when sync can confirm that Cloud never created them. A page that has used its six tries still needs attention, but one that could not reach Cloud keeps retrying.
