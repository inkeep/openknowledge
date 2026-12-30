---
'@inkeep/openknowledge': minor
---

An app that keeps the file list of a Cloud brain can ask the API for only what changed: a complete list now carries a `changeToken`, and sending it back lists the changed entries and names those that are gone.
