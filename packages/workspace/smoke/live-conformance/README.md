# Live conformance suite

One driver runs every harness through one checklist, against a real seat: a real harness binary,
launched by a real Manager on a private mesh, called through the owner's own client (the path the
ACP bridge and Cloud use). It runs on a machine that has the harnesses, never in CI.

```sh
packages/workspace/smoke/live-conformance/run.sh
```

The runner builds the tree, then writes `results.json` and `results.md` (one table per harness) to
`$COTAL_LIVE_OUT`, by default `./live-conformance-results`. With the scripted provider it also
writes `provider-requests.jsonl`, one line per request the provider received.

| Variable | Effect |
| --- | --- |
| `COTAL_LIVE_INSTALL=1` | First install the pinned harnesses into `$COTAL_LIVE_PREFIX` (default `~/.cache/cotal-live`), only the picked ones when any are. Nothing is installed system-wide. A failed install exits 1 and names the harness. Jcode and uv come from their release assets, checked against the SHA-256 in `checksums.sha256`; a mismatch fails the install. |
| `COTAL_LIVE_CHECKSUMS`, `COTAL_LIVE_ASSET_ROOT` | Test-only. A checksum file to use instead of `checksums.sha256`, and a local directory laid out as its keys that replaces the download URL. `pnpm smoke:live-conformance-install-guard` sets them to show, with no network, that a tampered asset, an asset with no entry, an unfetchable asset and a failing install command each exit 1, name the harness or asset and install nothing. |
| `pnpm smoke:live-conformance:live claude 1 2 16` | Cell numbers as plain arguments, for a runner that refuses `=` and `,`. They add to `--cells=`. |
| `pnpm smoke:live-conformance:harness opencode` | `run.sh` with install on and the build skipped, for a runner that builds first and cannot set env vars. Its arguments are the harness names and cell numbers. After the suite, `run.sh` prints each harness heading, its tally and every cell row of `results.md`, each prefixed `INFO `, and exits with the suite's status. |
| `COTAL_LIVE_PROVIDER=real` | Use the operator's own logins and routes. The default, `mock`, is the suite's scripted provider and needs no credentials. |
| `COTAL_LIVE_MODEL_<HARNESS>`, `..._2` | On the real route, the model each harness runs, and a second one for `set-model`. |
| `COTAL_LIVE_CODEX_BASE_URL` | On the real route, the OpenAI-compatible base URL Codex's seat uses (`openai_base_url`). Needed when your Codex reaches a proxy through `~/.codex/config.toml`, which a seat's own `CODEX_HOME` does not read. The key stays in your `auth.json`. |
| `PI_CODING_AGENT_DIR` | On the real route, pi's agent folder, forwarded to pi's seat. Use it to give pi a clean folder (links to your `auth.json`, `models.json` and the extension that registers your provider) when your own folder holds extensions that fail to load, which makes pi exit. |
| `COTAL_LIVE_REASONING=1` | On the real route, the models return reasoning, so cell 11 is graded. |
| `COTAL_LIVE_VARIANT_<HARNESS>` | On the real route, the variant (reasoning effort) cell 11's seat launches with, as `cotal spawn --variant` takes it. Some models return reasoning only at a higher effort, and a seat launched without one runs the model's default. The cell's detail names the variant. |
| `COTAL_LIVE_HARNESSES=codex,pi` | Pick harnesses: `codex`, `opencode`, `pi`, `hermes`, `claude`, `jcode` or the opt-in `claude-structured`. |
| `COTAL_LIVE_CELLS=1,3,15` | Pick cells. |
| `pnpm smoke:live-conformance:live codex pi --cells=1,3,15` | The same two choices as arguments, for a runner that cannot set env vars. An argument wins over its variable, and an unknown harness name exits 1. |
| `COTAL_LIVE_OPEN_MESH=1` | Use an open mesh instead of the default static-auth mesh to verify native control refusals. |
| `COTAL_LIVE_SKIP_BUILD=1` | Use the tree as built. |
| `COTAL_LIVE_STATIC_AUTH=1` | Use a sandbox-local static-auth mesh and check native owner admission against a restricted observer. |
| `COTAL_LIVE_USER_AUTH=1` | Use a sandbox-local user-auth mesh with a disposable signed-in user: the suite starts `implementations/auth/smoke/_live-user-auth-fixture.ts` as its own process (a local identity provider, no external sign-in), runs `cotal up --user-auth`, signs the user in and grants its `cli` actor. The Manager is a local user-mode Manager with no remote authority. A cell reads the signed-in owner from `ctx.userAuth` and returns no evidence on any other mesh. Setting it with `COTAL_LIVE_STATIC_AUTH` or `COTAL_LIVE_OPEN_MESH` exits 1. Start the suite through `run.sh`, which preloads the auth package into the suite's own process only (`implementations/auth/smoke/_register-auth-provider.ts`); started directly, the suite exits 1 and says so. |
| `COTAL_LIVE_KEEP=1` | Keep the sandbox (`$TMPDIR/cotal-live-*`) for its logs. |

Each run is a sandbox: HOME, `XDG_CONFIG_HOME`, `COTAL_HOME` and `TMPDIR` all sit under one scratch
directory. On the mock route each harness's provider configuration is written there, as its operator
would write it in their own home (for example `~/.jcode/config.toml` or `~/.pi/agent/models.json`).
On the real route HOME is the operator's own, and nothing is written to it. `XDG_CONFIG_HOME` still sits in the
sandbox, because Cotal's own config and extensions live under it. So OpenCode and Jcode, which keep their
providers and credentials in `$XDG_CONFIG_HOME/opencode` and `$XDG_CONFIG_HOME/jcode`, find them through a
symlink the suite makes in the sandbox to your own folder. Nothing is copied. The harness runs in that folder as it
does when you run it, so it may write its own state there. The suite stops if your folder is not there.

## Cells

A cell answers pass, fail, not served (the seat's own refusal, quoted), or no evidence (the route
cannot show it, with the reason).

1. The seat joins, and presence shows what it serves.
2. `commands` lists commands, and one reaches the harness.
3. A turn's reply carries a token, and an attached image is named.
4. A long reply streams: several content frames over at least half a second.
5. `usage` reports numbers.
6. A second turn sent while one runs reads `queued`.
7. `interrupt` stops the running turn, then the queued turn runs.
8. `set-model` answers the new model, and the next turn replies on it.
9. History replay returns the first turn's reply.
10. With `askPermissions`, a tool call opens a prompt: approve runs the tool, deny does not.
11. With `reasoningEvents`, reasoning is published.
12. Tool arguments and results arrive on the payload rail.
13. A second owner connection reads `sent` and `sent-item` from the same runtime (revision 8). It checks the turn receipt from cell 3 and the list entry for any command submitted in cell 2.
14. `steer` joins the running turn, and stale and idle steers are refused (revision 9). When a seat answers `unavailable` with a pending `steer-state` detail, the cell watches `sent` and `sent-item` without sending a second steer and reports `no-evidence` with `NOT REACHED` if it does not settle in time.
15. `options` lists the settings, and `set-option` changes one with an observed effect (revision 10).
16. pi's native catalog matches on two owner connections. Structured Claude Code lists MCP status, applied settings, selected effective preferences, configured and launch permission effects, and hook events. The owner sees no raw configuration, matchers or handlers. A second owner connection confirms the MCP server; stale runtimes, native rate limits, and MCP writes are refused. Context stays on `usage`. After two turns, the owner reads two private conversation points and the matching session history. The reads start no model turn. Interactive Claude Code lists MCP servers, plugins, its own session, conversation points, settings with the permission mode, rules and hooks through its command mod (Claude Code 2.1.333 or later), with the same private values hidden; tasks and every write except checkpoint preview and restore and session rename are refused, and a second owner connection sees the same catalog.
17. A restricted static observer cannot read pi's native controls. The catalog contains no private rows.
18. Stock pi refuses native MCP reads.
19. pi lists the loaded skill fixture without a package or reload offer. Structured Claude Code reloads active plugins with no model request, refuses `--force`, and keeps its Cotal tool connection. The old inventory is withdrawn until the next turn reports the changed skill. A guarded reload that would add an MCP server leaves the existing inventory in place.
20. pi pages the launched session's transcript and refuses an unrelated history handle.
21. pi adds a conversation point as its native branch grows, without describing it as a file snapshot, and serves typed Compact without arguments. Structured Claude Code distinguishes an empty Compact from one with a manual boundary. Interactive Claude Code lists `/compact`, starts it on its command lane, and the next turn replies. The fixture delays a provider reply past the ordinary replay deadline. The owner still reads the confirmed result, the native view changes, and a later normal turn works.
22. Interactive Claude Code lists the models and efforts its login offers, with a search, on two owner connections. pi reports the configured automatic compaction and retry flags without offering edits or starting a turn. An older embedded API without the getter refuses the read. The separate `ask-before-tools` option stays locked.
23. Stock pi refuses native task reads. A structured Claude Code owner sees two numbered background commands with opaque IDs and Stop offers. The selected run stops and its same-key read-back confirms it. The sibling remains live, and a stale stop is refused. No command text appears in the view.
24. Interactive Claude Code renames its own session with Claude Code's `/rename`, applied once the transcript shows the title, and refuses a command title. pi refuses a native read pinned to another runtime, refuses a command-shaped rename without writing the journal, applies one racing `session-rename` to the active session journal, reads the title back on a second owner connection, and refuses the earlier revision.
25. Structured Claude Code receives a native image and uses its Cotal tools. Owner text stays private, and terminal and steer requests are refused.
29. Replaying a `steer` with the same key returns the same id and current state with no second delivery.
30. After an image turn, a text turn's reply does not claim an image, and the provider's request shows a text-only last message over a history that still holds the image. Scripted provider only; a seat that does not send its history back reports no evidence.
31. Interactive Claude Code restores a conversation point on its own seat. After two fixture turns the owner previews the point before the second prompt. An unknown preview key, a restore while a turn runs, and the spent preview after the restore are refused. The restore applies, and the next request the scripted provider receives lacks the second prompt and its reply and still carries the first. If Claude Code does not rewind, the cell fails and says so.

OpenCode uses the same native cell numbers:

16. The native catalog lists the qualified kinds, each returns closed rows, and a second owner connection agrees. MCP and Sessions are writable on qualified builds; Tasks is writable on 2.4.3. An open mesh or an unqualified binary refuses discovery.
17. The owner reads one current session row with a single-line native title of up to 120 code points. A restricted observer is denied without seeing the title. Run `pnpm smoke:native-controls:auth` for the two-owner broker and legacy grant matrix.
18. OpenCode reads the connection state of connected and failed MCP servers. The owner disconnects the failed fixture and reads back its disabled state.
19. OpenCode pages its plugins and skills with stable, distinct row IDs.
20. Two OpenCode seats each read just their own current session. After a fixture turn the owner pages the assistant and user text without another turn, and the other seat's row is refused. The owner renames the disposable seat and a write on the old revision is refused.
21. On 2.4.3 the owner can run Compact with no arguments. The empty session reports no change, the seeded session confirms the delayed native summary in `sent-item`, and the next turn replies. The stock 2.0.20 command list omits Compact.
22. OpenCode reads its settings, session permission rules and an empty native credential inventory without offering edits.
23. OpenCode 2.4.3 offers Stop for a real background command. The action confirms the exact process exit on its original key, retires the offer, and refuses a stale stop. A direct subagent stays read-only and settles or disappears. The goal keeps its ID when paused and advances the owner counter when cleared. Tasks returns no command text, prompts or output. OpenCode 2.0.20 refuses Tasks.
24. OpenCode refuses a stale runtime, an unsupported write, and a state read for an unseen key.
26. On 2.4.3, a disposable MCP peer closes without starting a turn. The owner counter advances, the new read reports the closed connection, and the earlier page cursor is refused.
27. On 2.4.3, a fresh checkpoint view is empty. Two fixture turns then yield two paged conversation points without prompt text, actions, or another model request. OpenCode 2.0.20 refuses the view.
28. The signed owner searches the running model inventory on 2.0.20 and 2.4.3. The reply contains the selected model and its explicit effort, matches on a second owner connection, and carries no provider configuration or path. The reads start no run.
29. On 2.4.3 the owner creates one session-only stdio MCP server, calls its real echo tool, removes it, and sees the same forced call refused as unknown or removed without a second server call. The cell does not relaunch the seat or claim saved persistence.

Run the OpenCode native cases with `@opencode/cli@2.0.20` or `@opencode/cli@2.4.3` on `PATH`:

```sh
COTAL_LIVE_STATIC_AUTH=1 COTAL_LIVE_HARNESSES=opencode COTAL_LIVE_CELLS=16,17,18,19,20,21,22,23,24,26,27,29 packages/workspace/smoke/live-conformance/run.sh
```

The scripted provider route creates the MCP, skill and settings fixtures in a private sandbox. It needs no provider credential.

Codex runs its own cells 16 to 24 against its real app-server, from `codex-native-cells.ts`:

16. Codex's catalog lists `mcp`, `extensions`, `sessions`, `history`, `tasks`, `accounts`, `limits`, `hooks` and `settings`. Codex 0.172.0 and 0.173.0 also list `checkpoints`. Only `sessions` is writable, and a second owner connection reads the same.
17. A restricted static observer cannot read Codex's native controls.
18. The seat's own Cotal MCP server reads connected over HTTP with its tools, and no URL or token.
19. The skills Codex lists match the skills `commands` runs, with no path, action or catalog plugin. On scripted Codex 0.172.0, Extensions pages share a revision until a disposable profile edit changes the inventory without a native notification. A fresh read has a new revision and the old cursor is refused, without a model request.
20. The seat's own thread is the one current session, and its history pages back from the reply to the user's words. An unlisted session is `not-found`.
21. Codex 0.172.0 and 0.173.0 both start with no conversation points, then list two private points over two pages after two turns. Reads make no model request and offer no actions. Other builds refuse the view.
22. The account carries no identity, limits are a percent or refused without a login, hooks and the selected configured settings are read-only, `rules` is refused, and a locked option still refuses a wider value. Reading the settings starts no turn.
23. The thread's tasks offer no Stop. On scripted Codex 0.172.0 and 0.173.0 with Goals disabled, an active direct subagent appears without its name or prompt. Another seat does not see it. When the native turn ends, the owning seat's presence counter advances before a new read, which then drops the row. Two private background processes page under one revision; after one exits, the old cursor is refused. The reads do not start a model request.
24. A read pinned to another runtime is refused, a second owner connection reads the same view, and a finished turn makes the earlier view's revision and cursor stale, so a rename on it is refused. Only the seat's own session offers `session-rename`. A slash command or a URL as a title is refused with nothing written. Two owner connections racing one rename write exactly one line to that seat's `session_index.jsonl`, and the second connection reads the new title back.

Jcode runs its own cells 16 to 24 against its real binary, from `jcode-native-cells.ts`:

16. The catalog lists `mcp`, `extensions`, `sessions` (writable), `history`, `tasks` and `settings`. Jcode 0.99.0 and 1.3.2 also list `checkpoints`. A second owner connection reads the same catalog, and presence shows both native flags. With the scripted provider, both owners see live bare model IDs without inferred effort levels, browsing starts no inference, and the next explicit turn reaches a model chosen from the list.
17. A restricted static observer cannot read Jcode's native controls, and session rows carry no native session id or seat path.
18. The seat's own Cotal MCP server reads connected over stdio with its tools, no path or relay token, and MCP writes are refused.
19. Jcode lists the project skill fixture as a project skill, with no path and no install or reload offer.
20. The current session's history pages one row at a time under one revision through the owner's prompt and the assistant's token. After a bash tool turn, history holds the reply and not the tool's output. No archive or fork action is served.
21. On a qualified Jcode release, the managed seat can have a point from its readiness turn. Two fixture turns add two paged points and preserve earlier ids. The view carries no text, file data or actions, and the reads start no inference. Other releases refuse the view.
22. Jcode reports memory, automatic review, and automatic judging as read-only status, without starting a turn. Native rules, hooks, accounts and limits reads are refused.
23. A fresh Jcode session reports no Overnight run and the status read starts no model request.
24. A read pinned to another runtime, a title that reads as a command, a link or two lines, and a rename during a turn are refused, and the saved title stays the same. Two owners race one rename key: one applies, the other is refused, and a second owner reads Jcode's new title back.

Run the Jcode native cases with Jcode v0.99.0 on `PATH`:

```sh
COTAL_LIVE_STATIC_AUTH=1 COTAL_LIVE_HARNESSES=jcode packages/workspace/smoke/live-conformance/run.sh
```

Hermes uses the same native cell numbers, on a managed profile:

16. The native catalog lists `mcp`, `extensions`, `sessions` (writable), `history` and `settings`. Managed Hermes 0.19.0 also lists read-only `checkpoints` and `tasks`. The listed reads answer, the remaining kinds are refused, and a second owner connection agrees.
17. The restricted static observer cannot call the read, and no session id, path, server command or key appears in a reply.
18. The launch profile reads as an empty MCP list. After a fixture is added to the profile, a server the gateway has not started reads `unknown` and a disabled one `disabled`, without a command or an offered write.
19. The Cotal plugin reads as an installed, enabled plugin, and skills are never reported as plugins. No install or reload is offered.
20. Two sessions are listed, and the current one's saved history pages one row at a time under one revision to the assistant's token. An unknown session is refused.
21. Managed Hermes 0.19.0 adds two read-only conversation points after two fixture turns. The points page under one revision, belong to the current session, and contain no text, file data or actions. Reads do not start a model request. Other versions refuse Checkpoints, and `commands` never lists `/yolo`.
22. A seat launched with `askPermissions` reads its approval mode as `manual` and read-only. `/yolo`, `/YOLO@cotal`, `/approve always` and `/memory approval off` turns are refused, the mode is unchanged, and the next dangerous command still asks. Managed Hermes 0.19.0 reports automatic context compression after the first fixture turn and reflects a disabled setting only after the next turn applies it. Neither settings read starts a turn.
23. Managed Hermes 0.19.0 reads an empty Tasks view without a model request. The scripted provider starts a real background delegation. The owner sees its running and completed state under the same opaque id, without its goal or actions. Other versions refuse Tasks.
24. A stale runtime is refused. Archiving the current session is locked, and a slash title is refused. Two owner connections send one rename with one key: one applies, the other is refused, and the second owner reads the title back. The profile's `state.db`, read with sqlite, shows exactly that session renamed. Archive and unarchive land on that session alone.
28. Managed Hermes 0.19.0 on Linux answers live model search from its custom endpoint. The signed result matches the gateway's model and effort list, and a second owner agrees. The observer is refused and browsing starts no inference.

```sh
COTAL_LIVE_STATIC_AUTH=1 COTAL_LIVE_HARNESSES=hermes COTAL_LIVE_CELLS=16,17,18,19,20,21,22,23,24,28 packages/workspace/smoke/live-conformance/run.sh
```

## The scripted provider

`mock-provider.ts` speaks OpenAI Responses, OpenAI Chat Completions and Anthropic Messages. Its reply
is decided by directives in the turn's own text: `ECHO:<token>`, `SLOW:<n>`, `HOLD`,
`TOOL:<name>:<json>` and `THINK`. It also does what a model does with a harness's own readiness
instruction ("Call the cotal_orientation tool"), and reads an image the harness hands it as a file.
An image-only turn replaces the previous prompt. A Read result supplies an image for the current
turn without counting as an attachment to the next prompt. `pnpm smoke:live-conformance-images` checks the
image counts and replies on all three APIs, including a text turn after an image.
A cell that needs a real model's judgement says no evidence on this route.
