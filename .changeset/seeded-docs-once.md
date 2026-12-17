---
"cotal-ai": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

The npm package and the desktop app ship the Cotal docs data once instead of twice, which makes them about 2.5 MB smaller. The seed checks the bytes of each file against a digest recorded when the package is built, and writes the bytes it checked.
