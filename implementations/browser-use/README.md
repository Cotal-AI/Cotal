# @cotal-ai/browser-use

Lets agents in a Cotal space drive hosted [Browser Use](https://browser-use.com) browsers through a
registered endpoint, while a person watches the live view. Install it into the published CLI with
`cotal ext add @cotal-ai/browser-use`.

**Tier:** `implementations/`. Peer-depends [`@cotal-ai/core`](../../packages/core) and
[`@cotal-ai/workspace`](../../packages/workspace); self-registers on import.

## Serving

```bash
cotal browser-use serve --key-file <path> --endpoint <reverse-dns-name> [--lease <s>] [--max-sessions <n>] [--max-run-cost <usd>] [--model <id>] [--release-start <id>] [--space <s>] [--server <url>]
```

`serve` reads the Browser Use API key from `--key-file`, which must be a regular file you own with no
group or other access, such as mode 0600. The key is sent only to `https://api.browser-use.com`, and
never goes into a reply, a log line or the mesh. When Browser Use refuses a request, the caller is
told only its status, method and path. Browser Use's own text, which can quote the key, goes only to
the server's log with the key replaced. `serve` checks the key with Browser Use before it
registers, so a key Browser Use refuses never becomes an endpoint. Registration follows
`cotal linear serve`: a static-auth mesh registers with the root's own space authority, and a
user-auth space asks the owner to approve the service. The approval names both capabilities as the
caller ceiling.

`serve` runs until Ctrl-C or SIGTERM, then stops every browser it opened and removes its service record.

## Commands

| Command | Capability | Input | Reply |
| - | - | - | - |
| `run` | `browser-use.drive` | `task`, optional `sessionId`, `outputSchema`, `allowedDomains`, `keepSession` | `sessionId`, `runId`, at once |
| `status` | `browser-use.drive` | `runId` | `status`, `result`, `output`, `error`, `costUsd` |
| `stop-run` | `browser-use.drive` | `runId` | `runId`, `status` |
| `close` | `browser-use.drive` | `sessionId` | `sessionId`, `stoppedBrowsers` |
| `watch` | `browser-use.watch` | none | each open session's `sessionId`, `caller`, `task`, `startedAt`, `liveUrl` |

`run` without `sessionId` opens a new session. With it, `run` continues a session the caller opened.
Only the caller that opened a session can run, read, stop or close it. Other callers are refused
with `permission-denied`. `allowedDomains` applies when a session opens: the browser can reach
only those domains and their subdomains.

A session closes when its run ends. As soon as a `status` or `stop-run` answer shows the run
completed, failed or was cancelled, the server stops its browser. A run that sets `keepSession`
keeps its session open for a follow-up `run` with its `sessionId`, until `close`, the lease, or the
end of a later run without `keepSession` closes it. A follow-up to a session whose latest run did
not set `keepSession` is refused with `failed-precondition`. For one lease period after a session
closed this way, its caller can still read the run with `status`, `close` answers with
`stoppedBrowsers` 0, and a follow-up is refused with `failed-precondition` and a detail of kind
`ai.cotal.browser-use.session-closed` with `reason` `run-ended`.

A `liveUrl` gives full control of its browser to whoever opens it. Grant `browser-use.watch` to the
person's own app, never to an agent.

## Limits

- `--lease` (default 180 seconds): a session whose caller makes no call for this long is closed. Its
  run is cancelled and its browser stopped. A caller whose grant is removed can no longer call, so
  its sessions close this way. An agent must call `status` at least once per lease period while a run
  is going. A stop that fails is tried again until the browser stops.
- `--max-sessions` (default 2): sessions this server holds at once. One more is refused with
  `resource-exhausted`. A closing session counts until Browser Use reports its runs ended and its
  browser stopped.
- `--max-run-cost` (default 1): the model and search budget in USD sent with every run. Browser Use
  applies it to the whole session, so the runs of a kept session share it.
- `--model`: the Browser Use model for every run. Without it, the project's default is used.

## Custody across restarts

Every run start is recorded in a custody file, in the space's protected state folder, before Browser
Use is asked. The server holds a lock on that file while it runs. The lock coordinates only servers
that use the same local custody file, not a server on another computer or with another state folder
that uses the same key. A start leaves the file only when
Browser Use refuses it, or reports every run of its session ended and its browser stopped. An answer
that names another run or session than the one asked about proves nothing. After a
crash, the next server stops each recorded session before it counts the slot as free.

A start that got no clear answer (a timeout or a 5xx) keeps its slot and its domain policy across
restarts: Browser Use offers no way to find what it started. The server logs its id. Release it only
on positive confirmation in Browser Use that every run from it ended and every browser of its
session stopped, or proof that Browser Use never accepted the start. A run that ended can leave its
browser running, and an empty listing proves nothing. Then restart the server with
`--release-start <id>`.

## Embedding

An embedder, such as a hosted control plane, serves the same contract from its own process.

- **One pool per key.** A `BrowserUseSessions` pool starts every browser with one key.
  `browserUseCommandDefs(sessionsFor)` serves all pools from one endpoint: `sessionsFor(caller)`
  returns the caller's pool, or `undefined` when no key serves the caller, who is then refused with
  `failed-precondition` ("no Browser Use key serves this caller"). An error it throws is the
  caller's answer. `watch` lists the sessions of the watcher's own pool. An embedder can read
  `pool.watch()` in process instead of granting `browser-use.watch` on the mesh.
- **Stop on the host's behalf.** `pool.stop(sessionId)` stops any open session, whoever opened it,
  and resolves to `{ stoppedBrowsers }`. It is not a mesh command. For one lease period afterwards
  the session's caller is refused every call on it with `failed-precondition` and a detail of kind
  `ai.cotal.browser-use.session-closed` with `reason` `stopped`.
- **Change events.** `onChange` is told `{ kind: "opened", sessionId, caller }` once a session's
  browser opens and `{ kind: "closed", sessionId, caller }` once Browser Use confirms it stopped,
  whatever closed it: `close`, `stop`, the run's end, the lease or shutdown. Each session reports
  each kind once. A session recorded by an earlier process reports only `closed`.
- **Custody.** `store` takes any `CustodyStore`. Its `save` may return a promise: the pool waits for
  it before it asks Browser Use to start a run and before it answers the caller, and never runs two
  saves at once. Each entry records its caller and, when the pool has a `keyRef`, that key's name.
  After a restart, build each key's pool from the entries recorded under its `keyRef`; the first
  sweep stops every browser they hold. A pool refuses a store with an entry recorded under another
  key.
- **Upstream errors.** `new BrowserUseApi(key, log)` sends Browser Use's text from each error answer
  to `log`, stderr by default, with the key replaced. The error a caller gets carries only the
  status, method and path.
- **Limits.** `maxSessions` and `maxRunCostUsd` are optional. Without `maxSessions` there is no cap.
  Without `maxRunCostUsd` no budget is sent, and Browser Use's own session budget applies.
- **Serving.** `runBrowserUseEndpoint` and `serveBrowserUseUserAuth` take the same `sessionsFor`,
  install no process signal handler, and never stop a session. Stop serving with the handle or the
  `signal`, then shut each pool down with `pool.shutdown()`.

## Tests

`pnpm --filter @cotal-ai/browser-use test` runs the sessions against a loopback stand-in for Browser
Use. `pnpm smoke:browser-use-mesh` runs the real CLI on a local broker. `pnpm smoke:browser-use-hosted`
runs the user-auth path with owner approval and caller grants on a real authority and broker.
`pnpm smoke:browser-use:live --key-file <path>` uses the real API and spends well under a cent.
