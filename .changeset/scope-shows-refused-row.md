---
"cotal-ai": patch
"@cotal-ai/lang": patch
---

A workflow stops where its journal and its program disagree, even when another branch of the same `parallel` or `fanOut` failed or was released first. Before, such a run could go on although a finished step was missing from its journal, and a run started again with a changed program could finish as if nothing had changed. A `race` already stopped there.
