---
'@inkeep/openknowledge': patch
---

Installing OpenKnowledge from source no longer compiles native modules for Electron, so `pnpm install` works without a C++ compiler. Building the desktop app still needs one.
