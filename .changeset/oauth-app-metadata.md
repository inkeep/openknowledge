---
'@inkeep/openknowledge': patch
---

When an app registers with OAuth, OpenKnowledge ignores a malformed or reserved name, and website, logo, policy or terms links that aren't HTTPS. An app without a name is “This app” at consent and “Unnamed app” in Sessions, which labels unverified apps “Unverified”.
