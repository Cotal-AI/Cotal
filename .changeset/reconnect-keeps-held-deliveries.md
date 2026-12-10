---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

A manual reconnect does not make the acknowledgement of a message an agent holds fail. The acknowledgement, decline or in-progress signal of a durable copy goes out on the endpoint's current connection once that connection has finished its bind and found the same consumer that delivered the copy, judged by the consumer's creation time as the rebind read it. It throws, as before, when that time changed or while the endpoint is alive and no connection has finished binding, and the copy then stays unacknowledged and is eligible for redelivery under the broker's policy. After the endpoint stopped, an answer is dropped without an error, as before. A consumer replaced after the rebind read its creation time, or restored with the same creation time, is not detected. Before, the answer went out on the connection that delivered the copy, which a manual reconnect fences, so every one of them failed, and that failure is what delivered the message a second time. Delivery is still at-least-once: a copy whose ack wait runs out for another reason is delivered again.

The announcement of held role requests that a rebuild triggers now waits for the rebind to finish, instead of firing when the transport comes back, so a host that reads the moment the transport returns keeps its held request. Other wakes are unchanged: the take retry timer can still announce a held request before the bind has finished. A transport blip that the client redials without a rebuild announces held requests as before.

The chat session's acknowledgement of a message it showed treats a refused acknowledgement as not acknowledged and does not throw, so a connection that is down at that moment does not end the session. An empty message id is not recognised when the copy is delivered again.

`cotal join` treats a refused acknowledgement the same way: the copy is delivered again and acknowledged without a second print, and an empty message id is printed again.
