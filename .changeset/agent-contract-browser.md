---
"@cotal-ai/core": patch
---

A web page can now read an agent's own endpoint with no Node code: `@cotal-ai/core/agent-contract` carries its command names, bounds, types, closed schemas, the AG-UI frame kind and the event channel helpers, and `agentPromptDigestAsync` recomputes a prompt digest with Web Crypto, equal to `agentPromptDigest`. `agentBrowserContractSource()` gives a host's build the agent cluster for `generateBrowserContracts`, as `managerBrowserContractSource()` does for the Manager. A principal-route call whose request is larger than the connection's `max_payload` now throws `resource-exhausted`, `not-executed`, before anything is sent, with an `ai.cotal.ep.request-size` detail giving the request's bytes and the limit; before, the NATS client threw a plain error after the reply read was open. The agent cluster's schemas and digests are unchanged.
