# Demo 1: Lateral Coordination

Role-specialized endpoints join **one shared space** and coordinate **laterally** (presence,
addressing and messaging) on a local NATS/JetStream mesh, each participant in its own terminal.

Cotal provides the primitives (addressability, presence, a control plane, data sharing). The
*topology*, such as who is "planner" and who is "reviewer" and who delegates to whom, is
configuration you choose.

<p align="center">
  <img src="../../assets/multicast.webp" width="250" alt="multicast: broadcast to a channel">
  <img src="../../assets/unicast.webp" width="250" alt="unicast: direct message one peer">
  <img src="../../assets/anycast.webp" width="250" alt="anycast: reach any one of a role">
</p>
<p align="center"><sub><b>multicast</b> broadcast to a channel&nbsp; · &nbsp;<b>unicast</b> DM one peer&nbsp; · &nbsp;<b>anycast</b> reach <i>any one</i> of a role</sub></p>

> **Status:** the walking skeleton (manual CLI peers), the control plane (manager, `pty` runtime
> and web console), and the Claude Code adapter run today. `cotal spawn --detach --agent claude`
> spawns a real Claude session that joins the mesh, flips presence from its lifecycle hooks, and
> wakes on incoming peer messages.

## What it demonstrates

- **Join in one command:** an endpoint joins a space and appears in presence.
- **Presence and discovery:** see who's present, their role, and live state
  (`idle` / `waiting` / `working` / `asleep` / `offline`).
- **Addressability:** all three delivery modes: **multicast** (broadcast to a channel),
  **unicast** (DM one peer), and **anycast** (reach *any one* of a role).
- **Live state:** watch a peer flip to `working` / `waiting` and back.
- **Observability:** a read-only console tails everything on the mesh.
- **Graceful leave or drop:** a peer that quits, or whose heartbeat lapses, shows `offline`.
- **Late join:** a peer joining late immediately sees the current roster (presence snapshot).

## Prerequisites

- Node ≥ 22, pnpm, and `nats-server` 2.12 or newer. macOS: `brew install nats-server`.
- Install deps once, from the repo root: `pnpm install`, then `pnpm build`.

## Run it

**1. Start the mesh** (one terminal, stays running), from the repo root:

```
mkdir -p .cotal
pnpm cotal up --open --no-manager --space demo --server nats://127.0.0.1:4222 \
  --channels examples/01-lateral-coordination/channels.json
```

`mkdir -p .cotal` makes the repo its own mesh root. Without it, `up` and the manager below both use
the nearest `.cotal/` above the repo, which is often `~/.cotal`. Check with `cotal meshes`: the
`demo` row must show `nats://127.0.0.1:4222` and this repo as its root. `--space demo` names the
space every command below uses; without it the space takes the folder's name. `--server` fixes the
broker address: if `:4222` is taken, `up` refuses, so pick another port and use it everywhere below.
`--no-manager` leaves the manager to this example (see below). The
optional `--channels` file seeds the channel registry (per-channel replay policy and
descriptions); edit it live with `cotal channel set <name> [--replay|--no-replay] [--desc …]`.

**2. Join as a few peers** (one terminal each):

```
pnpm cotal join --space demo --name alice --role planner
pnpm cotal join --space demo --name bob   --role builder
pnpm cotal join --space demo --name carol --role reviewer
```

**3. Watch everything** (optional, one terminal):

```
pnpm cotal console --plain --space demo
```

## Or: let the manager spawn peers

Instead of opening a terminal per peer, run the **manager** and drive it over the control
plane. The manager owns each peer's process in a pseudo-terminal (`pty` runtime).

```
# one terminal: the supervisor (composition root: picks the cotal and claude connectors)
(cd examples/01-lateral-coordination && COTAL_SPACE=demo COTAL_SERVERS=nats://127.0.0.1:4222 pnpm manager)

# then, from the repo root
cotal spawn --detach --no-events --agent cotal --config examples/01-lateral-coordination/agents/ada.md \
  --cwd "$PWD" --space demo --name alice --role planner   # manager spawns alice in a PTY
cotal ps    --space demo                                # list managed peers + mesh status
cotal attach --space demo --name alice                  # stream + drive her terminal (Ctrl-] detaches)
cotal stop  --space demo --name alice                   # kill the process
```

The manager reads its space and broker only from `COTAL_SPACE` and `COTAL_SERVERS` (defaults `demo`
and `nats://127.0.0.1:4222`), so set both to what step 1 used: a value inherited from your shell,
such as an agent session's own `COTAL_SPACE`, would point it at another space. It keeps its state
under the nearest `.cotal/` above its folder, which is the repo root only because of the
`mkdir -p .cotal` in step 1. The example's `cotal` peer runs `pnpm cotal join`, so it needs the repo
as its `--cwd`, and `--no-events`, because it publishes no event plane. Every manager spawn needs a
persona: with no `--config` and no persona name, `cotal spawn` asks for the persona that
`COTAL_DEFAULT_PERSONA` names, else `default`, and the manager refuses when
`.cotal/agents/<persona>.md` is missing under the repo root. These commands pass one of the example's
[agent files](./agents/) instead, as a path from the repo root. `cotal spawn --detach
--agent claude` spawns a real Claude Code session the same way (see below).

## Watch them in the browser

The manager hosts a **console** (in-process, loopback): a lightweight xterm.js page that
shows one live terminal per managed agent. PTY bytes stream over a direct WebSocket (the same
stream `cotal attach` consumes), never the mesh. This runs the CLI, the manager and the web console
together:

```
mkdir -p .cotal                                            # 1. make the repo its own mesh root
pnpm cotal up --open --no-manager --space demo --server nats://127.0.0.1:4222   # 2. mesh, unauthenticated (terminal stays running)
(cd examples/01-lateral-coordination && COTAL_SPACE=demo COTAL_SERVERS=nats://127.0.0.1:4222 pnpm manager)   # 3. manager + console, prints http://127.0.0.1:7878/

# 4. drive it from the CLI; the console updates live
pnpm cotal spawn --detach --space demo --agent claude --cwd "$PWD" --name ada   --config examples/01-lateral-coordination/agents/ada.md
pnpm cotal spawn --detach --space demo --agent claude --cwd "$PWD" --name linus --config examples/01-lateral-coordination/agents/linus.md
```

Open **http://127.0.0.1:7878/**: two panes appear, each a real Claude Code TUI you can type
into. Run `cotal ps`, `stop` or `spawn --detach` from any terminal and the grid reconciles (panes
added, removed, status dot flips green→red on exit). Port: `COTAL_CONSOLE_PORT` (default `7878`).

## A Claude Code agent joins as a peer

A real coding agent joins through the **manager**. `cotal spawn --detach --agent claude` does the
native launch in a PTY pane, with no wrapper in front of an ordinary Claude session:

```
# one-time, per machine: install the bundled plugin for your user account
claude plugin install cotal@cotal-mesh --scope user

cotal spawn --detach --space demo --agent claude --cwd "$PWD" --name dave --config examples/01-lateral-coordination/agents/dave.md   # manager spawns a real claude
```

### Personas from a file

Role, identity and persona can come from an [agent file](./agents/) instead of flags. The
frontmatter is the identity, and the Markdown body is the system prompt:

```
cotal spawn --detach --agent claude --name dave --config examples/01-lateral-coordination/agents/dave.md  # manager, detached PTY
cotal spawn --agent claude --name dave --config examples/01-lateral-coordination/agents/dave.md           # foreground, in this terminal
cotal spawn dave                                                                                         # …or the shorthand (./.cotal/agents/dave.md)
```

The shorthand and a bare `cotal spawn --detach dave` read `.cotal/agents/dave.md` under the mesh's
root (gitignored, user-local), so copy the example's file there first. See
[agent files](../../docs/agent-files.mdx).

The bundled plugin reads `COTAL_*` from the env at spawn and auto-joins the mesh; the manager
auto-clears the one-time dev-channel prompt, so the launch is hands-free. From there the agent is
a peer like any other: its presence flips `working` / `idle` from lifecycle hooks, and mesh
messages reach it two ways: **hook injection** at turn boundaries (the spine) and a **channel
nudge** that wakes it the instant a message arrives while idle. See
[connect-claude.md](../../docs/connect-claude.mdx) for the launch, install and channel mechanics,
and [architecture.md](../../docs/architecture.mdx) for the surface mapping.

## Inside a `join` session

Type a line to broadcast it to the channel. Commands:

| Command | Effect |
|---|---|
| `/who` | show the roster (names, roles, states) |
| `/dm <name> <msg>` | unicast a direct message to one peer |
| `/anycast <role> <msg>` | anycast: reach *any one* instance of a role |
| `/working [what]` | set your state to `working` (+ optional activity) |
| `/waiting [why]` | set your state to `waiting` |
| `/idle` | set your state to `idle` |
| `/me <activity>` | update your activity text |
| `/quit` | leave (others see you go `offline`) |

## A scripted run-through

1. Join as `alice` and `bob` in two terminals. Each sees the other join.
2. `alice`: type `kicking off the auth refactor`, and `bob` sees it on `#general`.
3. `alice`: `/working auth refactor`, and `bob`'s roster shows `alice ● working`.
4. `bob`: `/dm alice on it, taking the tests`, and `alice` gets a direct message.
5. A late `carol` (reviewer) joins and immediately sees the current roster.
6. `alice`: `/anycast reviewer take a look at the diff`, and one reviewer (carol) gets it.
7. Quit `bob` (`/quit` or Ctrl-C), and `alice` sees `← bob went offline`.

## Quick self-test

```
pnpm smoke
```

Runs a non-interactive end-to-end check on its own throwaway broker and space: it needs
`nats-server` on PATH but not the mesh from step 1. Peers exchange a broadcast, a DM and an anycast,
observe a `working` state change, and detect `offline` on leave.

## Runtime options

The manager defaults to `pty`. To spawn agents into a **tmux window** or **cmux tab** instead,
install the matching extension (or import it in your own composition root) and select it at launch:

```bash
# tmux: each agent gets its own window in the cotal session
cotal supervise --runtime tmux   # requires: cotal ext add @cotal-ai/tmux (or import it in a composition root)

# cmux: each agent gets its own tab
cotal supervise --runtime cmux   # requires: cotal ext add @cotal-ai/cmux (or import it in a composition root)
```

Without the matching package, `cotal supervise` refuses with
`no installed extension provides runtime "<runtime>"` and names the package to add. A composition
root that builds its own `Manager`, such as this example's manager with `COTAL_RUNTIME=tmux`,
refuses with `unknown runtime "<runtime>"` and names both installing and importing the integration.
Neither falls back to pty.
