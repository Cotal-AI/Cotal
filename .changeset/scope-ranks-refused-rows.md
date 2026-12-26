---
"@cotal-ai/lang": patch
"cotal-ai": patch
---

When the journal can record neither a finished step nor another branch's step that never started, `parallel` and `fanOut` now end the run with the finished one, as `race` does. Before, they named whichever failed first, and the finished step was mentioned nowhere.
