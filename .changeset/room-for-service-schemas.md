---
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
---

Service endpoints registered through the sign-in service's API can submit more command schemas in one cluster. The sign-in service checks that the broker credential for the submitted artifacts fits before it compiles the contract or asks for approval. A sign-in service from an earlier release still refuses such a registration, so update the service first.
