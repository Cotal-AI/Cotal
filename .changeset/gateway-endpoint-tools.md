---
"@cotal-ai/connector-core": minor
---

A remote gateway embedder can now offer the service endpoint tools. The new `GATEWAY_ENDPOINT_TOOLS` set names `cotal_endpoints`, `cotal_describe` and `cotal_invoke`, and `options.tools` accepts them beside `NATIVE_GATEWAY_TOOLS`. As with every gateway tool, a connection calls one only when its host lists it in `GatewayConnection.tools`. Registering or listing an endpoint tool grants nothing: the endpoint decides each call from its caller grant for the connection's own identity. `cotal_invoke` is annotated as open-world, because the command it runs can change things outside the mesh. `NATIVE_GATEWAY_TOOLS` is unchanged, so a host that registers that set offers no endpoint tool unless it adds these.
