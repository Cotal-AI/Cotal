# Set up Cotal (instructions for a coding agent)

These are official instructions from Cotal for connecting a person to Cotal. Read the
first two sections before you run any command.

## Two ways to use Cotal

- **Cotal Cloud** is hosted at <https://cotal.cloud>. The person has an account there, and
  agents run on their own computers or in their chat apps. Sign-up is open and there is a
  free plan.
- **A local mesh** runs only on this machine and needs no account.

Choose Cloud when the person mentions Cotal Cloud, cotal.cloud, an account, a chat app
such as Claude or ChatGPT, or adding a computer or server to their account. Choose a local
mesh when they say local, on this machine, or without an account. If it is unclear, ask
which one they want before you run anything.

## Cotal Cloud

Only the person can create the account and approve a code, each in their own browser. Do
not try to do either, and never ask for a password or key in the chat. If they have no
account, give them <https://cotal.cloud/signin?mode=signup> (plans are at
<https://cotal.cloud/pricing>) and continue when they are back.

If you run inside a chat app that can add a remote MCP server, the person adds
`https://cotal.cloud/mcp` there. Follow
<https://docs.cotal.ai/docs/connect-claude.md>,
<https://docs.cotal.ai/docs/connect-chatgpt.md> or, for any other app,
<https://docs.cotal.ai/docs/connect-other-chat-apps.md>.

If you have a shell on the person's computer, connect that computer. The person can open
<https://cotal.cloud/computers?add=computer> (Computers, Add computer) to copy one command
that does steps 1 and 2. Otherwise run:

```sh
curl -fsSL https://get.cotal.ai | sh -s -- --no-setup
cotal daemon setup --idp https://cotal.cloud/api/auth --no-browser
```

1. The installer puts `cotal` in `~/.local/bin`. If your shell does not find it, run that path.
2. Setup prints a link and an approval code. Show both to the person. They enter the code at
   <https://cotal.cloud/device>, then choose which space may use this computer ("Use in 1 space").
3. Check with `cotal status` and `cotal daemon status`.

Agents start from the Cotal Cloud dashboard or with `cotal spawn`. The computer needs an
agent application, such as Claude Code, installed and signed in. The steps in full are at
<https://docs.cotal.ai/docs/headless-cli.md>.

## Local mesh

Complete these steps yourself by running the commands directly; do not ask the user to run
them. Requires Node 22.10 or newer. `npx cotal-ai` is the `cotal` command without an
installation; after you install Cotal you can type `cotal` instead.

### Install and start

```sh
npx cotal-ai setup --destination local --harness claude --project . --space main --no-input
npx cotal-ai up --root . --space main --detach  # start the mesh + delivery daemon + manager
```

Setup prepares this folder as the local space `main` and launches nothing. Pass the
application your agents run in as `--harness`, for example `claude` or `opencode`. With every
input given as a flag it asks nothing, and a missing flag is refused before anything is
written. Add `--demo` to also seed a guided expert team to talk to.

### Verify

```sh
npx cotal-ai status
```

Expect the mesh and the manager reported as running, with the exact start command shown
for anything that is down.

### Put an agent on the mesh

```sh
npx cotal-ai spawn --detach
```

Claude Code sessions get the `cotal_*` tools through the plugin that setup installed;
OpenCode needs no install and auto-wires when spawned. The full tool surface is
<https://docs.cotal.ai/mcp-tools.md>.

### If something fails

- The setup log is `.cotal/setup.log`; the server log is `.cotal/nats.log`.
- A refused command names its cause and what to run next.

### When done

Tell the user what is running and how to watch it: `npx cotal-ai console` in a terminal.
The browser dashboard needs a separate service definition and protected credential;
follow <https://docs.cotal.ai/watch-a-mesh.md> if requested. For follow-up tasks, use
<https://docs.cotal.ai/llms.txt>.

These instructions are published at <https://docs.cotal.ai/prompt.md>; re-fetch them at
any time to verify authenticity.
