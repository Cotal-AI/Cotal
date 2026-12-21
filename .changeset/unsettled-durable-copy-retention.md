---
"@cotal-ai/core": patch
---

An agent that receives a durable message and neither accepts nor declines it no longer grows in
memory while the broker keeps redelivering it. The endpoint kept one record per delivery, and each
record held the message's own bytes, so a copy left unanswered for a few redelivery rounds was held
several times over: measured on a receiver holding 400 unanswered 64 KiB messages, the process held
about 200 MiB and released none of it until the endpoint stopped, and renewing the connection in
place released none either. The endpoint now keeps one record per message waiting on it, holding
where to answer it and not the message, and a redelivery takes that record over. Accepting a message
through any of its delivery handles drops its record, including a handle the agent held while the
broker redelivered the message, because an acceptance addresses the message rather than one delivery
of it. Declining through such a held handle keeps the later delivery's record, because a declined
message is still waiting and that record is what a handoff stop answers. Accepting, declining and
reporting progress behave as before for the agent, including across a connection renewal, and a
handoff stop still declines whatever is still waiting so the next reader gets it at once.
