---
"@cotal-ai/auth": patch
---

On a space with sign-in, a workflow run starts a helper only while its starter may start agents. If the starter loses `spawn`, `run` and `admin` during the run, the run's next `spawn` fails and says that its starter "may not start agents now". A starter whose access was withdrawn altogether starts no helper either, as before. A run that does not catch the refusal fails, and a failed run ends the helpers it still holds, except those spawned with `onFork: "adopt"`. One that catches it goes on, and its earlier helpers keep running. A static mesh is unchanged.
