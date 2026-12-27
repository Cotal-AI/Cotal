---
"@cotal-ai/connector-core": patch
---

An agent can now answer one direct message with several. After the first `cotal_dm` that named a message in `replyTo`, a second one naming the same message was refused as "not a message from this peer that is waiting for an answer", so progress and the final result could not be filed under the question they belong to. A message that answered the agent's own question can be named too. A DM to another peer, sent from a Hermes session whose question already had an answer, does not carry that question's ids any more.
