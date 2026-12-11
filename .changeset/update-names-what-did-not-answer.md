---
"@cotal-ai/auth": patch
"cotal-ai": patch
---

`cotal update` no longer fails with a false "did not answer the continuity exchange" message when the check of hosted Managers, or a stop-agents prompt, takes more than two minutes. Each credential exchange now gets its own two-minute retry budget, so time spent reading other Managers or answering a prompt no longer counts against it. When the sign-in service does not hand out its login proof in time, the update now names the sign-in service instead of blaming the exchange host, which never received a request. The update also prints how many hosted Managers it is checking and each agent it stops.
