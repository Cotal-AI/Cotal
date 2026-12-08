# @cotal-ai/connector-codex

The OpenAI Codex adapter: a host-mode peer that drives `codex app-server`, with Codex's own TUI
attached and the `cotal_*` tools served over a loopback MCP endpoint, and the Cotal plugin that
`cotal setup` installs into Codex so your own conversations can connect after you approve them
(`dist/personal.js`). A thin client over [`@cotal-ai/connector-core`](../connector-core).

**Tier:** `extensions/`. Peer-depends [`@cotal-ai/core`](../../packages/core); self-registers on
import.

See [docs/connect-codex.mdx](../../docs/connect-codex.mdx) for the integration guide, and the
[root AGENTS.md](../../AGENTS.md) for the tier rules.

The host, dist, installed-path and events-lifecycle smokes are POSIX-only. On Windows they emit
`skipSuite`'s canonical skip sentinel, so the shard records a skip with no passing cells and
continues to its next suite; this is not Windows connector coverage.

A managed seat can reopen its recorded thread in its private `CODEX_HOME`. If the app-server
crashes after opening a thread, the replacement resumes that thread even if the seat was not yet
ready. If Codex cannot reopen the thread, the seat fails without starting another conversation.
Operator `resume`, which requires a fork, is still unsupported. The Manager reads a private,
per-lifecycle checkpoint and verifies the thread ID through the authenticated control socket.

Quiesce refuses while a turn, approval, command, or workflow delivery is active. For an idle
seat with a TUI, the host waits for that child to exit and forces it closed if it ignores the
graceful stop. The host still refuses to pause unless it observes the exit and confirms the thread
is idle. Unquiesce restores delivery, presence, and the TUI. The connector does not control
separately launched clients that have access to the private app-server token.

Run the continuation smoke with `pnpm smoke:quiesce-continuation` from this
package. Set `SMOKE_NATIVE_CODEX_BIN` to an absolute path to Codex to run the credential-free
native reopen and continuation cells. On Linux, also set `SMOKE_NATIVE_CODEX_TUI=1` to
exercise the real TUI in a pseudo-terminal using util-linux `script`. These cells do not start
a model turn.

### Check a reopened personal conversation

Run `node smoke/personal-native-reopen.mjs <absolute-native-codex-path> <absolute-personal.js-path>` from this package. The second path can be `dist/personal.js` from a build or an installed connector package. Use the actual `codex` executable (`codex.exe` on Windows), not its npm launcher. The check was exercised with Codex CLI 0.172.0.

The check uses an empty temporary Codex home. It saves a thread, reopens it in a new Codex process, and calls the personal connector through Codex. The identity command records one approval-required request for that thread, then refuses. It does not call a model, read your chats or connect to a mesh.
