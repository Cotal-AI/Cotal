---
"cotal-ai": patch
---

`cotal daemon setup --no-input` and `cotal daemon login --no-input` refuse when a person must approve the sign-in, instead of waiting for the approval. When the service is signed out, `cotal daemon setup` names `--cloud` as well as `--idp <url>`.
