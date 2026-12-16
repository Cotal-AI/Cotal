# Connected Claude Code prompts

## Transport invariants

- T1: The hook selects one ready route and writes one reply with the existing stdout receipt (`extensions/connector-claude-code/src/native-binding.ts:143`, `extensions/connector-core/src/relay.ts:237`).
- T2: Private routes supply a distinct key per host process; the shared control exchange proves both sides without sending the key (`extensions/connector-claude-code/src/personal-hook-routes.ts:34`, `packages/core/src/control-exchange.ts:295`, `packages/core/src/control-exchange.ts:386`).
- T3: Only the authenticated listener calls the prompt adapter; unproven lifecycle is ignored for its bound session (`extensions/connector-core/src/control.ts:425`, `extensions/connector-claude-code/src/app-host.ts:407`, `extensions/connector-claude-code/src/app-host.ts:425`).
- T4: Each evidence event fans out to all private routes for the exact native session and path; a missed acknowledgement never retries a hold (`extensions/connector-claude-code/src/native-binding.ts:120`, `extensions/connector-core/src/relay.ts:301`).
- T5: The batch, held request and turn end carry the same `agent_id` to the prompt adapter (`extensions/connector-claude-code/src/native-binding.ts:124`, `extensions/connector-claude-code/src/native-binding.ts:150`, `extensions/connector-claude-code/src/prompts.ts:294`).
- T6: The held projection includes tool input; batches carry bounded digests, and ordinary lifecycle retains its bounded metadata (`extensions/connector-claude-code/src/native-binding.ts:89`, `extensions/connector-claude-code/src/prompt-hook-evidence.ts:10`).
- T7: Each listener owns its route and session announcements. Hook choice is per invocation, with no cross-host file claim (`extensions/connector-claude-code/src/personal-hook-routes.ts:86`, `extensions/connector-claude-code/src/native-binding.ts:155`).
- T8: The lifecycle consumer receives the existing projection once, and the same app-host code handles context, turn handoff and wake (`extensions/connector-claude-code/src/personal-hook-server.ts:64`, `extensions/connector-claude-code/src/app-host.ts:435`, `extensions/connector-claude-code/src/mcp.ts:137`). Mixed builds can use the legacy metadata path before proven binding; once a session uses proven binding it needs the new monitor and command hook for lifecycle.

## Findings

- 1. Bounded acknowledgements gather independently of the one printed output's receipt (`extensions/connector-claude-code/src/native-binding.ts:82`, `extensions/connector-core/src/control.ts:350`).
- 2. Existing context is dispatched through the bound native reader; only a hook that flushes stdout earns a native permission receipt (`extensions/connector-claude-code/src/app-host.ts:435`, `extensions/connector-core/src/relay.ts:109`).
- 3. Lifecycle keeps its original fields including `StopFailure.error`, without the prompt evidence projection (`extensions/connector-claude-code/src/native-binding.ts:87`, `extensions/connector-claude-code/src/personal-hook-server.ts:78`).
- 4. The personal listener never sends scoped events to the main lifecycle consumer; scoped evidence reaches the prompt adapter (`extensions/connector-claude-code/src/personal-hook-server.ts:63`).
- 5. Proven lifecycle closes a proven session; binding registration uses the projected command-hook record across the authenticated exchange, while the initial lifecycle replay cannot settle a prompt (`extensions/connector-claude-code/src/native-binding.ts:63`, `extensions/connector-claude-code/src/personal-hook-server.ts:26`, `extensions/connector-claude-code/src/app-host.ts:425`).
- 6. Linux reads check a non-symlink descriptor, owner and mode, as well as both private directories; the path runs only on Linux (`extensions/connector-claude-code/src/personal-hook-routes.ts:34`, `extensions/connector-claude-code/src/personal-hook-routes.ts:61`).
- 7. Selection runs bounded probes in parallel; the chosen exchange has its own two-second dial and proof budget (`extensions/connector-claude-code/src/native-binding.ts:82`, `extensions/connector-claude-code/src/native-binding.ts:155`, `extensions/connector-core/src/relay.ts:257`).
- 8. Windows is gated before route creation or discovery; its earlier hook behavior remains (`extensions/connector-claude-code/src/personal-hook-server.ts:16`, `extensions/connector-claude-code/src/hook.ts:26`).
- 9. Discovery keys off exact native session and path and scans independent announcements across host processes and Cotal homes (`extensions/connector-claude-code/src/personal-hook-routes.ts:61`, `extensions/connector-claude-code/src/native-binding.ts:141`).
- 10. The shared relay lifts its timer once the held request is sent. The connected smoke waits three minutes (`extensions/connector-core/src/relay.ts:313`, `implementations/auth/smoke/_claude-connected-prompts.ts:136`).

## Presence and acceptance

The serving endpoint advertises `prompts: {open: 0, seq}` when it has no prompts, including a host that cannot offer them. That is the existing §6 signal (`packages/core/src/endpoint-principal-serve.ts:98`). The field is absent if the agent endpoint is unavailable. Distinguishing an empty desk from an unsupported local hook path in presence would require a separate protocol decision.

The connected smoke drives the built `hook.cjs` through an explicitly bound fixture and answers through the real broker and owner endpoint. It covers the local handoff and receipt. The real Claude dialog race and owner-session UI still need acceptance. The adapter reports a receipt as `delivered`; socket close, scope end and matching batch evidence retain their existing weaker meanings (`extensions/connector-claude-code/src/prompts.ts:177`).
