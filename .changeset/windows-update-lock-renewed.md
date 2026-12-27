---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Windows, a second `cotal update --self` waits until the first one has finished. Before, it gave up after ten minutes, also while the first one was still at work.
