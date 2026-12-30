---
"@cotal-ai/auth": patch
---

For hosts that enroll agents through the `commit` input of the enrollment door: an agent whose start got no answer starts when you start it again the same way. The repeated start gets the agent that is already enrolled, with the rights it has now. Until now the door refused it with `replay unresolved`, and the name could not be used on that Manager. A repeat on a connection that takes access changes live is still refused.
