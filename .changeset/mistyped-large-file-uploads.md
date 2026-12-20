---
'@inkeep/openknowledge': patch
---

Folder sync and desktop drops now upload files over 20 MiB whose contents don't match their extension, such as CSV exports that aren't UTF-8 and some `.m4v` videos. They no longer retry forever or hold up other large uploads.
