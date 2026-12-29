---
"@cotal-ai/connector-jcode": patch
---

A Jcode agent no longer loses or repeats a message at the edge of a turn. A message handed into a terminal turn that failed while the agent's next prompt was being prepared stays owed. The queue's own timer hands nothing over once its turn has ended. A role request is taken only while the session is free, and one that arrives in that moment is shown at once.
