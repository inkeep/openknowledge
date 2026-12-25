---
'@inkeep/openknowledge': patch
---

When a proxy or firewall in front of OpenKnowledge Cloud limits requests, agent tools and their commands now report `rate-limited`, with the time to wait when one is given, instead of saying that the brain is unavailable. A command that is safe to repeat then exits with 75, not 69.
