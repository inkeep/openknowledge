---
'@inkeep/openknowledge': patch
---

Editing a paragraph that ends in a backslash keeps the other backslashes in it, so a price such as `\$5\$` no longer turns into a formula. On a page that exists already, this holds once its text is read from the file again.
