# @cotal-ai/owner-session

One reader of an agent's session for its owner, at agent cluster revision 11. It runs in a browser
or in Node and depends on [`@cotal-ai/core/agent-contract`](../core) only.

`openSession(transport)` takes a transport the host implements for one seat: calls to the agent's
own endpoint, its presence, its frames live and retained, and optionally its reconnects. It gives
one state a UI subscribes to, with `turn`, `steer`, `interrupt`, `prompt`, `answer`, `commands`,
`run`, `cancel`, `follow`, `setModel`, `options`, `setOption`, `sentDetail`, `usage`,
`readNativeControls`, `runNativeAction` and `readNativeActionState`. What the agent serves comes
from its presence, and a control it does not serve rejects with `NotServed` before anything is
sent.

The parts are exported too: `decodeFrame` and `FrameLog` decode, order, deduplicate and pair the
frames of one seat's event channel and payload rail; `PromptList` and `promptRefusal` apply the
prompt reader rules of SPEC 13.22; `SentTracker` and `SentList` follow what the owner sent, and a
refusal the read-back list ended carries `detail` (`pending`, `loaded`, `conflict` or `unavailable`)
while the session reads the agent's own reason once;
`OptionList` keeps the agent's settings; `toolViews` reads each tool call's view, keyed per call by
`toolCallKey` (thread, run and call id) and looked up with `toolViewFor`.

On a local machine, `@cotal-ai/workspace/owner-session` reads a space over NATS for the ACP bridge
and the CLI console. See [Owner session reader](../../docs/embedding-remote-clients.mdx#owner-session-reader).

**Tier:** `packages/`. Depends on core's node-free `agent-contract` subpath; workspace and the
implementations depend on it.

See the [root AGENTS.md](../../AGENTS.md) for the tier rules.
