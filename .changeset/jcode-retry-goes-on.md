---
"@cotal-ai/connector-jcode": patch
---

A failed turn does not give a Jcode agent its messages again. When the model provider refused or failed a turn, every new try sent the whole message once more, so an agent could hold six copies within half a minute and start the same work again. Now the next try tells the agent to go on, and a message of a failed turn is sent again only when Jcode does not have it. A message could also go to Jcode twice at the same moment, once in the prompt and once beside it. That is closed too.
