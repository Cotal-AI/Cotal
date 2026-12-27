---
"@cotal-ai/runtime": patch
---

A step of a hosted workflow run outlasts a broker that goes away under it. A `turn`, an `ask`, a `spawn` or a `sleep` whose request or read was under way when the broker stopped failed the whole run with "server shutdown", "timeout" or L4026. The run now waits until the broker answers and enters the step again in the same attempt. A turn or spawn without an answer, or refused because the Manager could not reach the broker itself, is submitted again under its own goal id, so an agent still gets it once. A question or checkpoint that is cancelled during the outage ends as cancelled, and the agent that was asked is told. A pause whose creation the outage cut in half ends when it is due.
