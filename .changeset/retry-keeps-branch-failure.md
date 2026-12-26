---
"cotal-ai": patch
"@cotal-ai/lang": patch
---

A workflow run that stops just after a branch of a `parallel` or `fanOut` failed now gives the program that failure when it goes on. Before, the run could end as cancelled, and a `catch` around the scope never saw the failure.
