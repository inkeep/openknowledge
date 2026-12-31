---
'@inkeep/openknowledge': patch
---

Asset downloads that ask for several byte ranges, or for part of a file whose size changes just before the download starts, no longer return the wrong bytes or refuse a range the file contains.
