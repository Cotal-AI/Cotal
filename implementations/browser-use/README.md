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
never goes into a reply, a log line or the mesh. `serve` checks the key with Browser Use before it
registers, so a key Browser Use refuses never becomes an endpoint. Registration follows
`cotal linear serve`: a static-auth mesh registers with the root's own space authority, and a
user-auth space asks the owner to approve the service. The approval names both capabilities as the
caller ceiling.

`serve` runs until Ctrl-C or SIGTERM, then stops every browser it opened and removes its service record.

## Commands

| Command | Capability | Input | Reply |
| - | - | - | - |
| `run` | `browser-use.drive` | `task`, optional `sessionId`, `outputSchema`, `allowedDomains` | `sessionId`, `runId`, at once |
| `status` | `browser-use.drive` | `runId` | `status`, `result`, `output`, `error`, `costUsd` |
| `stop-run` | `browser-use.drive` | `runId` | `runId`, `status` |
| `close` | `browser-use.drive` | `sessionId` | `sessionId`, `stoppedBrowsers` |
| `watch` | `browser-use.watch` | none | each open session's `sessionId`, `caller`, `task`, `startedAt`, `liveUrl` |

`run` without `sessionId` opens a new session. With it, `run` continues a session the caller opened.
Only the caller that opened a session can run, read, stop or close it. Other callers are refused
with `permission-denied`. `allowedDomains` applies when a session opens: the browser can reach
only those domains and their subdomains.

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
- `--max-run-cost` (default 1): the model and search budget in USD that Browser Use enforces on each run.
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

## Tests

`pnpm --filter @cotal-ai/browser-use test` runs the sessions against a loopback stand-in for Browser
Use. `pnpm smoke:browser-use-mesh` runs the real CLI on a local broker. `pnpm smoke:browser-use-hosted`
runs the user-auth path with owner approval and caller grants on a real authority and broker.
`pnpm smoke:browser-use:live --key-file <path>` uses the real API and spends well under a cent.
