---
"@cotal-ai/connector-core": patch
---

A message that wakes `cotal_wait` from ChatGPT now ends with a line telling the model to tell the person now and not wait again in this turn. ChatGPT shows a reply, and in voice speaks it, only when the tool run ends, so a listening chat or voice session used to hold a message for a minute or more while it chained waits. It is now shown or spoken within seconds. Other clients get the same reply as before.
