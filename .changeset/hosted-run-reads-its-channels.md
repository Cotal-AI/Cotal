---
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
"@cotal-ai/manager": minor
"@cotal-ai/runtime": minor
---

A workflow run can wait on a channel in a space where people sign in. Until now every such wait was refused. The auth service reads the channel for the run and checks before each answer that whoever started the run may still read it. When that right is taken away, no more messages reach the run and the step says why. This needs an auth service that reads channels for runs, so update the auth service first, then the Manager. A space in Cotal Cloud gets it when Cotal Cloud runs this version.
