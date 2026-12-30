---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

A Manager finishes an acceptance that the broker went away under. A turn or a spawn is recorded in several writes. When the answer to one of them was lost, the Manager refused the submission and could leave its goal half recorded. The same submission sent again was then refused for good ("bound but no relay of it is pending"), or a spawn was answered with an agent that never started. The Manager now makes each of these requests again once the broker answers, recognises a write of its own that had landed, and gives a submission that is sent again meanwhile the same acceptance. Endings and withdrawals of a goal are finished in the same way.
