---
"@cotal-ai/connector-opencode": patch
---

An OpenCode 1.x agent now gets five minutes for its first start instead of two. On a computer where OpenCode has not run before, OpenCode 1.19.6 installs its own plugin package first and answers nothing until that ends, which can take longer than two minutes. Cotal stopped it at two minutes, and the next launch began the install again.
