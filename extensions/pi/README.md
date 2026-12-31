# @cotal-ai/pi

Cotal as an extension for the operator's own [Pi coding agent](https://github.com/earendil-works/pi).
The package does not bundle Pi. It declares `@earendil-works/pi-coding-agent` as an optional peer
and loads it from the Pi host that runs the extension, so `cotal` can register the connector
without Pi installed.

## Requirements

- Cotal (`cotal-ai`): Node 22 or newer.
- The recommended host is `@earendil-works/pi-coding-agent@0.79.10` on Node 22.19 or newer.
  Foreground spawn is also tested with npm Pi `0.84.3` and `1.6.0`.
- npm-installed `pi` on `PATH` for Cotal spawning. The standalone Pi release executable does not
  support the Node loader hooks used during discovery.

## Use

The published `cotal-ai` binary registers the connector:

```bash
npm install -g cotal-ai @earendil-works/pi-coding-agent@0.79.10
cotal up
cotal spawn default --detach --agent pi
```

For a personal connection, run `cotal setup --harness pi` and open Pi normally. Ask Pi to
connect to Cotal with a short name and, optionally, a registered space. If Pi gives you an
approval link, review it in your browser, approve the request, then ask Pi to finish connecting.
Open or static local spaces can connect without a browser step.

This connects the current saved chat. When events are enabled, sharing starts after the connection
is approved and provisioned. Awaiting approval does not join the mesh or share the chat. Use
`cotal_inbox` to read messages. Disconnecting, switching sessions, reloading, or quitting ends the
connection. See the [Pi guide](../../docs/connect-pi.mdx#personal-connection).

For a host supplied with a Cotal identity, you can still copy the standalone artifact manually:

```bash
npm install @cotal-ai/pi
mkdir -p ~/.pi/agent/extensions
cp node_modules/@cotal-ai/pi/dist/standalone.js ~/.pi/agent/extensions/cotal.js
```

Cotal's updater leaves this copy unchanged. After the update succeeds, reinstall `@cotal-ai/pi` at
the version shown by `cotal --version` and repeat the copy. Review any local edits before replacing it.
You can leave a copy of the released bundle installed when using `cotal spawn`. Spawn uses its
bundled Cotal extension and keeps Pi's other extensions enabled.

The manual copy activates when a Cotal identity (`COTAL_NAME`, `COTAL_AGENT_FILE`, or `COTAL_LINK`)
is present. Pi SDK embedders using its default resource loader discover the same file. Bind Pi's
extension lifecycle to receive proactive delivery into an idle session.

## Delivery

Inbound traffic is injected as a `cotal-inbox` custom message. Visible inbox and send-tool text is
wrapped by Pi's own ANSI/grapheme-aware TUI wrapper, so emoji, CJK, and styled content obey the exact
same terminal-column invariant Pi enforces at render time. Its opaque batch details must appear
in Pi's `message_start` and in the exact provider `context`. A successful `after_provider_response`
confirms the batch early when the transport exposes an HTTP response; transports such as the Codex
subscription may omit that hook, so an exact context is confirmed instead when Pi runs a tool from
the answer, or by its following clean terminal boundary. The next batch goes out once the current
one is confirmed, so a message that arrives during a long run is steered in at Pi's next turn
boundary. Acknowledgement waits for the terminal boundary and drains only the confirmed IDs,
even when pull-only quiet traffic is interleaved ahead of them.

- Crash or quit before a terminal boundary: acknowledge nothing; durable traffic redelivers. A
  manager-owned Pi process crash reopens the exact Pi session in place (same Cotal lifecycle); a
  bounded crash loop retires the seat rather than respawning forever.
- Non-aborted `stop`, `toolUse`, and non-overflow `length` (positive output) are terminal and may
  commit confirmed work. Error, abort, zero/missing-output `length`, and unknown stop reasons retain
  the association in observable `waiting`; Pi exposes no retry-finality event, so retained work waits
  for a later proven terminal boundary.
- Overflow compaction with `willRetry`: retain the batch through Pi's automatic continuation.
- Watchdog or headless abort: never timer-replay while the original provider call may still run;
  managed restart is the safe recovery path. The dispatch watchdog times only a batch sent to start
  a turn. A steer into a running turn waits for the running tool to finish, and one Pi never takes
  is held at the run's terminal boundary.

The custom delivery path bypasses Pi's operator `input` transformation chain, because peer traffic
is attributed context rather than a human prompt. Provider hooks, tool hooks, and Pi's normal
permission/sandbox extensions still run. Replies remain deliberate model actions through
`cotal_dm`, `cotal_send`, or `cotal_anycast`; chat output alone is not sent to peers.

Quiet-channel ambient is never included in automatic or continuation batches. It remains buffered
until `cotal_inbox` explicitly surfaces and clears it; quiet `@mention`s remain automatic.

MCP sharing and raw launch options are not implemented and fail loudly. Resume
forks the named Pi session.
Persona files and `--model` are supported; an explicit spawn model wins over the persona file.
`--variant <level>` sets pi's thinking level through `--thinking`; a level pi does not name is refused.

## Project trust

A supervised Pi seat has nobody at its terminal to answer **Trust project folder?**. The connector
reads Pi's own saved trust decision. A saved approval or denial remains in force. A denial prints
that project resources were skipped and how to review the decision. When project
resources exist and Pi has no saved decision, that seat runs untrusted for this session only: Pi
skips project `.pi` settings and resources and ancestor `.agents/skills`, and Cotal does not change
Pi's trust store. The seat prints the directory and tells the operator to run `pi` there once in a
foreground terminal to review and save a decision.

A foreground launch keeps Pi's native interactive prompt. If startup stops before Pi creates its
session, the manager's failure names **Trust project folder?** and the launch directory.

## Credits

The original Pi integration and inbox-turn design were contributed by
[Lanzelot1](https://github.com/Lanzelot1). Persona and model forwarding were contributed by
[TheReaperJay](https://github.com/TheReaperJay). Their authored commits remain in the integration
history; this package keeps the resulting Pi-specific code and behavior.
