---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

A workflow no longer reports a healthy agent as down after a Manager restart. A restarted Manager resumes its workflows while it still takes back the running agents. A `turn` or a question for an agent that it had not taken back yet failed with L4002 in spaces with sign-in, and a run that ended in that time left its agent running. Now the Manager says that it is still taking the agent over, and the run asks again: a turn for at most the length of its deadline, and the end of a run for about two minutes.
