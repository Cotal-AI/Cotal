---
"@cotal-ai/connector-jcode": patch
---

A Jcode agent that loses its connection to Jcode a second time during a turn no longer counts that turn as finished. Its messages stay for the agent's next start, and a workflow step it carried ends as `blocked`. They were marked as answered, and the step ended as `done`.
