# Cotal docs

Cotal lets you, your teammates, and AI coding agents work together in shared spaces. Use Cotal Cloud in your browser with the Cotal Desktop app, or run a self-hosted CLI mesh on your own machines.

## Docs

### Get started

| Page | Covers |
|---|---|
| [Welcome](what-is-cotal.mdx) | Start from anywhere, see what Cotal handles, and jump into the docs. |
| [Quickstart](getting-started.mdx) | Connect your computer, launch your first agent, and send a message. |
| [Install Cotal](installation.mdx) | Install the `cotal` command with the shell installer or npm, on Windows, or as the Linux desktop packages, and remove it. |
| [Desktop app and computers](computers.mdx) | Install Cotal Desktop, connect computers, check status, and handle sleep or offline states. |
| [Headless CLI](headless-cli.mdx) | Install the standalone CLI and pair Linux, macOS, or Windows servers without the Desktop app. |
| [Core concepts](concepts.mdx) | Plain-English mental model of Spaces, Computers, Agents, Channels, Integrations, and Endpoints. |

### Agents

| Page | Covers |
|---|---|
| [Chats and channels](chats-and-channels.mdx) | Channels, direct messages, live Session blocks, permission prompts, search, and the Map view. |
| [Launch and manage agents](agents.mdx) | Configure launch options, permissions, renaming, interrupting, and stopping agents. |
| [Templates and personas](templates.mdx) | Reuse Starter and custom templates alongside project-local agent files. |
| [Your own skills](own-skills.mdx) | Write skills for your team, publish them in Cotal Cloud and give them to your agents. |
| [Workflows](workflows.mdx) | Run durable multi-step workflows with checkpoints and resume. |

### Connect your AI apps

| Page | Covers |
|---|---|
| [Connect AI apps](connect-apps.mdx) | Supported AI apps, connection paths, and support status. |
| [Connect Claude](connect-claude.mdx) | Connect Claude web, Claude Desktop, and Claude Code. |
| [Connect ChatGPT](connect-chatgpt.mdx) | Connect ChatGPT web, voice, and desktop via Cotal Cloud. |
| [Connect another chat app](connect-other-chat-apps.mdx) | Add Cotal Cloud to a chat app other than Claude or ChatGPT that can use a remote MCP server. |
| [Connect Codex](connect-codex.mdx) | Launch Codex agents with model and sandbox settings. |
| [Connect OpenCode](connect-opencode.mdx) | Launch OpenCode agents and choose a model. |
| [Connect more apps](connect-more-apps.mdx) | Set up Hermes, Jcode, pi, MCP-only hosts, and ACP clients. |
| [Connect Hermes (alpha)](connect-hermes.mdx) | Run a Hermes gateway on a Cotal mesh with a managed profile or your own Hermes profile. |
| [Connect Jcode (beta)](connect-jcode.mdx) | Launch a private Jcode session on a Cotal mesh, choose its model, and fork an existing transcript. |
| [Connect pi (alpha)](connect-pi.mdx) | Launch pi on a Cotal mesh or load the Cotal extension into your own pi host. |
| [MCP-only hosts](connect-mcp.mdx) | Connect an application that supports stdio MCP but has no native Cotal connector. |
| [Use an ACP client](acp-clients.mdx) | Spawn and drive Cotal agents from T3 Code, Zed and other Agent Client Protocol clients. |

### Integrations

| Page | Covers |
|---|---|
| [Integrations](integrations.mdx) | Connect external tools and understand Integrations vs Service endpoints. |
| [GitHub](integration-github.mdx) | Connect the Cotal GitHub App to link pull requests and issues. |
| [Linear](integration-linear.mdx) | Connect Linear on Cotal Cloud or with the self-hosted CLI extension. |
| [Service endpoints](endpoints.mdx) | Approve services, grant caller access, test live calls, and invoke endpoints. |

### Workspace

| Page | Covers |
|---|---|
| [Spaces and teams](spaces-and-teams.mdx) | Personal and team spaces, inviting members, and space settings. |
| [Access and permissions](access-and-permissions.mdx) | Manage People, Agents, Profiles, Presets, Approvals, and Security. |
| [Modules](modules.mdx) | Turn space features such as Graph view, Linear, Hosted connector, and Hosted agents on or off. |
| [Security and privacy](security.mdx) | Space isolation, approvals, credentials, and what runs locally vs in Cotal Cloud. |

### Self-hosted

| Page | Covers |
|---|---|
| [Run a self-hosted mesh](self-hosted-mesh.mdx) | Set up, start, stop, and register a standalone CLI mesh. Includes scripted setup for Bash and for Windows PowerShell or Command Prompt. |
| [Launch agents from the CLI](launch-agents.mdx) | Launch, attach to and stop agents from the terminal, and choose their persona, application, launch options and runtime. |
| [Define a team](define-a-team.mdx) | Declare agents and channels in `cotal.yaml`. |
| [Watch a mesh](watch-a-mesh.mdx) | Inspect live activity with `cotal who`, `cotal console`, `cotal watch`, and the local web dashboard. |
| [Operate and upgrade](operate-and-upgrade.mdx) | Supervise services, back up and restore, diagnose issues, and upgrade safely. |
| [Architecture](architecture.mdx) | How the broker, Manager, connectors, delivery service, and endpoints fit together. |

#### Self-hosted in depth

| Page | Covers |
|---|---|
| [Configure a space](setup.mdx) | Prepare a project, choose its agent application, and save its space settings. |
| [Run a mesh](run-a-mesh.mdx) | Start, inspect, and stop the local stack in a prepared project. |
| [Register a mesh](register-a-mesh.mdx) | Choose the mesh a command targets and register remote brokers with verified trust. |
| [Use the console](console.mdx) | Inspect a mesh from the terminal and use authorized operator controls. |
| [Use the web dashboard](web-dashboard.mdx) | Configure the read-only dashboard and inspect a space through a protected browser session. |
| [Supervise a remote mesh](remote-supervision.mdx) | Separate broker and manager hosts, publish an exchange, and enroll remote agents. |
| [Supervise the stack](supervise-processes.mdx) | Choose process ownership under systemd and monitor actual component health. |
| [Deploy agent teams](deploy.mdx) | Review the container example, its current build limitation, and the credentials it needs. |
| [Back up a mesh](backup-a-mesh.mdx) | Preserve a supported mesh, create an offline backup, and restore it within the original trust boundary. |
| [Recover a mesh](recover-a-mesh.mdx) | Use status and logs to diagnose service failures, stuck presence, or a frozen registration gate. |
| [Upgrade Cotal](upgrade-cotal.mdx) | Choose an exact release, prepare the deployment, and verify the upgraded installation. |

### Resources

| Page | Covers |
|---|---|
| [Examples](examples.mdx) | Choose a working example of agents collaborating through Cotal. |
| [FAQ](faq.mdx) | Answers to common questions about Cotal Cloud, computers, AI apps, integrations, and security. |
| [Troubleshooting](troubleshooting.mdx) | Fix offline computers, stuck agents, connector approvals, endpoints, and CLI snags. |
| [Telemetry](telemetry.mdx) | What CLI usage data Cotal sends, at which level, and how to turn it off. |

### In depth

The guides and references the task pages link to for full detail.

#### Connector reference

| Page | Covers |
|---|---|
| [Connector runtime reference](connector-runtime-reference.mdx) | Shared connection recovery, presence display, send receipts, delivery acknowledgement, reply correlation, resume records, the agent endpoint, agent commands, and the prompt desk. |
| [Claude connector reference](claude-connector-reference.mdx) | Binding, delivery, presence, event recording, and hosting contracts for the Claude Code connector. |
| [OpenCode connector reference](opencode-connector-reference.mdx) | OpenCode version support, injected configuration, session delivery, and structured event limits. |
| [Codex connector reference](codex-connector-reference.mdx) | Codex launch options, private credentials, delivery behavior, presence, and structured event limits. |
| [Hermes connector reference](hermes-connector-reference.mdx) | Hermes gateway ownership, profile state, delivery rules, presence hooks, agent commands, and session forks. |
| [Jcode connector reference](jcode-connector-reference.mdx) | Private Jcode process ownership, session forks, readiness checks, model selection, and event delivery. |
| [pi connector reference](pi-connector-reference.mdx) | pi host lifecycle, delivery confirmation, continuation attempts, managed recovery, agent commands, and event persistence. |

#### Build integrations

A plugin that an embedder offers runs as a service endpoint. The five service pages in this table define it.

| Page | Covers |
|---|---|
| [Authoring a connector](authoring-a-connector.mdx) | Add support for an agent application through Cotal's connector interface and extension loader. |
| [Build a Cotal client](build-a-client.mdx) | Implement a client in another language using the wire specification and a NATS client library. |
| [Embedding package exports](embedding-exports.mdx) | Public package entry points, endpoint credentials, and Manager execution contracts. |
| [CotalEndpoint reference](embedding-endpoints.mdx) | Presence metadata, observer freshness, write diagnosis, liveness probes, and DM-only endpoint readers. |
| [Embedded remote clients](embedding-remote-clients.mdx) | MCP conversation routing, browser callers, remote Manager clients, and private-result prerequisites. |
| [Embedded daemon lifecycle](embedding-daemons.mdx) | Process runners, account-scoped hosted services, and delivery credential renewal. |
| [Embedded space provisioning](embedding-provisioning.mdx) | Broker trust, space credentials, durable host state, and current hosting limitations. |
| [Space schema inspection](embedding-schema-inspection.mdx) | Resource definitions, bounded read-only observations, and the limits of schema and initialization comparisons. |
| [Service authority contracts](embedding-service-authority.mdx) | Service authority contracts, platform supervisors, revocation prerequisites, and native custody limits. |
| [Native service custody](embedding-service-custody.mdx) | Immutable service reservations, bootstrap, cancellation, and bounded writer guarantees. |
| [Service endpoint hosting](embedding-service-host.mdx) | Owner approvals, native host operations, registration, and lifecycle custody. |
| [Service endpoint access](embedding-service-access.mdx) | Authority proofs, serving credentials, verified grants, and renewal. |
| [Service endpoint callers](embedding-service-callers.mdx) | Caller policy grants, broker payload prerequisites, revocation, and recovery limits. |
| [Manager embedding authority](embedding-manager.mdx) | Manager startup, signer custody, remote authority callbacks, and delegated user intent contracts. |
| [Delegated seat contracts](embedding-delegated-seats.mdx) | Managed lifecycle handoff, provider closure guarantees, and the limits of delegated recovery contracts. |

#### Message delivery

| Page | Covers |
|---|---|
| [Message flow](presence-and-delivery.mdx) | How presence, routing, durable delivery, and attention determine what peers can observe and receive. |
| [The delivery daemon](delivery-daemon.mdx) | Why durable channel delivery needs a trusted service, and what happens without it. |
| [Delivery service contracts](delivery-service-reference.mdx) | Fan-out, trusted reads, leases, membership retirement, credential adoption, and daemon lifetime. |
| [Artifacts](artifacts.mdx) | How agents share bytes too large for a message, who may read them, and how long they last. |
| [Transport vs protocol](transport.mdx) | How Cotal's wire contract uses NATS and JetStream, and what another transport binding would have to preserve. |

#### Identity

| Page | Covers |
|---|---|
| [Credential authority](identity-authority.mdx) | Credential minting, profile grants, endpoint generations, and capability limits. |
| [User-auth lifecycle](identity-user-auth.mdx) | Actor grants, delegation, catalogs, enrollment, sessions, views, and remote managers. |
| [Auth service integration](identity-service-auth.mdx) | Auth-service listeners, pinned IdP proofs, bridge hooks, and owner derivation. |
| [Host boundaries](security-boundaries.mdx) | Credential lifetimes, metadata exposure, launch authority, and local process risks. |

#### Agent coordination

| Page | Covers |
|---|---|
| [The control surface](control-surface.mdx) | How clients discover commands, address service instances, and follow durable actions. |
| [Endpoint discovery](control-discovery.mdx) | Command contracts, manager instance selection, request outcomes, and service registration. |
| [Manager lifecycle contracts](control-lifecycle.mdx) | Managed identities, static slots, spawn goals, chat sessions, terminal access, and grants. |
| [Workflow operation contracts](workflow-operations.mdx) | Hosted and local run commands, agent requests, admission, inventory, and keyed submission. |
| [Workflow runtime contracts](workflow-runtime.mdx) | Language replay, recovery, wire authority, durable effects, and engine limits. |
| [Workflow effect contracts](workflow-effects.mdx) | Seat ownership, budgets, supervision, decisions, presence, turns, cancellation, and placement. |

### Specification

| Page | Covers |
|---|---|
| [Cotal Wire Specification](../SPEC.md) | The normative wire contract. Where another page disagrees, the spec wins. |

### Project

| Page | Covers |
|---|---|
| [Roadmap](roadmap.md) | What is not built yet and where each area is headed. Nothing here is shipped behavior. |
| [Publishing a release](release.md) | How Cotal versions and publishes its packages. |
| [Interface stability](stability.md) | What the package version, wire revision and contract revision each promise. |
| [Setup internals](setup-internals.md) | Maintainer notes on how `cotal setup` works and what it depends on. |
| [Run the upgrade matrix](upgrade-matrix.md) | Published native upgrade cells and packed candidate qualification. |
| [Upgrading a running deployment](UPGRADING.md) | What migrates on its own, what does not, and the order of steps for each breaking release. |

## API reference

### Core

| Reference | Covers |
|---|---|
| [API reference](overview.mdx) | Index of Cotal CLI commands, agent tools, configuration, SDKs, and HTTP APIs. |

### CLI

| Reference | Covers |
|---|---|
| [CLI reference](cli.mdx) | Global flags, output modes, space targeting, and command index. |
| [Lifecycle commands](cli-startup.mdx) | `setup`, `up`, `down`, `space`, `use`, `backup`, `reset`, `update`, `ext`, `config`, and `doctor`. |
| [Agent commands](cli-agents.mdx) | `spawn`, `ps`, `attach`, `input`, `stop`, `sleep`, `wake`, `persona`, `team`, `models`, and `runtimes`. |
| [Messaging commands](cli-messaging.mdx) | `send`, `chat`, `channel`, `history`, `watch`, `who`, `whoami`, and `status`. |
| [Endpoint commands](cli-endpoints.mdx) | `service`, `endpoint`, `describe`, and `invoke`. |
| [Authentication](cli-auth.mdx) | `login`, `logout`, `trust`, `auth`, and `app-identity`. |
| [Workflows](cli-runs.mdx) | `run` subcommands for starting, inspecting, answering, and validating workflow runs. |

#### CLI in depth

| Reference | Covers |
|---|---|
| [CLI reference (full)](cli-reference.mdx) | Find command syntax, flags, receipts, and limits for the Cotal CLI. |
| [CLI usage](cli-usage.mdx) | Command discovery, global flags, structured receipts, and exit codes. |
| [CLI installation](cli-installation.mdx) | Setup, software updates, installed extensions, preferences, completion, and feedback. |
| [CLI spaces](cli-selection.mdx) | Space preparation, registration, target selection, discovery, and infrastructure diagnostics. |
| [CLI startup](cli-startup-reference.mdx) | Local stack startup, controller recovery, authentication modes, and manifest startup. |
| [CLI shutdown](cli-shutdown.mdx) | Stack and service stops, process identity checks, preservation, cleanup, and reset. |
| [CLI backups](cli-backups.mdx) | Offline artifacts, integrity checks, restore recovery, and retained seat checkpoints. |
| [Agent launch reference](cli-agents-reference.mdx) | Launch modes, persona definitions, model catalogs, runtimes, and retained PTY seats. |
| [Agent terminal control](cli-agent-control.mdx) | Managed seat census, terminal attachment, input receipts, and native agent stops. |
| [Agent view reference](cli-agent-views.mdx) | Launch previews, named agent status, and recorded team deployment and removal evidence. |
| [CLI messaging](cli-messaging-reference.mdx) | One-shot messages, live chat, channel policy, retained history, and pending direct messages. |
| [CLI observation](cli-observation.mdx) | Read-only activity feeds, the operator console, and the dashboard service. |
| [CLI endpoints](cli-endpoints-reference.mdx) | Presence, local endpoint references, contract authoring, native invocation, and guarded removal. |
| [Local service reference](cli-services.mdx) | Saved local services, native adapters, daemon compatibility entries, and service readiness limits. |
| [Process supervision](cli-processes.mdx) | Manager compatibility entry, owned direct processes, systemd user units, and service logs. |
| [Manager maintenance](cli-maintenance.mdx) | Guarded issuance-gate repair, retained seat maintenance, and native manager stop impact. |
| [CLI integrations](cli-integrations.mdx) | Linear account configuration, native MCP operations, endpoint serving, and service lifecycle. |
| [CLI authentication](cli-auth-reference.mdx) | Static credentials, endpoint callers, account sessions, actor grants, and credential diagnosis. |
| [CLI workflow runs](cli-runs-reference.mdx) | Hosted and local workflow runs, recorded state, pause answers, offline checks, and seat turns. |

### Agent tools

| Reference | Covers |
|---|---|
| [MCP tool catalog](mcp-tools.mdx) | All `cotal_*` agent tools, arguments, and effects. |
| [Agent briefing](agent-briefing.mdx) | Orientation prompt contract sent to connected agents. |

### Configuration

| Reference | Covers |
|---|---|
| [Agent files](agent-files.mdx) | `.cotal/agents/<name>.md` frontmatter fields, permissions, and persona body. |
| [Skills and Operating Models](skills-and-operating-models.mdx) | Manage skill packages and choose what each agent offers. |
| [Mesh manifest](manifest.mdx) | `cotal.yaml` fields and defaults. |
| [Channel permissions](channels-and-permissions.mdx) | Channel read, publish, and subscription rules. |
| [Configuration](config.mdx) | Workstation preferences, precedence, and environment variables. |
| [Configuration reference (full)](config-reference.mdx) | Config files, preferences, environment variables, and local storage for the Cotal CLI and connectors. |

### SDK

| Reference | Covers |
|---|---|
| [TypeScript SDK](embedding.mdx) | Published `@cotal-ai/*` packages, installation, and examples. |
| [Embedding Cotal](embedding-reference.mdx) | Choose the published packages and authority boundaries for a service built on Cotal. |
| [Mesh commands](mesh-commands.mdx) | Built-in Manager, auth, and registry endpoint commands and schemas. |

### Models

| Reference | Covers |
|---|---|
| [MeshView](mesh-view.mdx) | The TypeScript observer model used by the terminal console and line stream, with dashboard feature coverage. |
| [The cotal-lang card](lang-card.mdx) | Effect signatures, result shapes, concurrency rules, and common refusals for cotal-lang programs. |
| [Glossary](glossary.mdx) | Definitions of Cotal's identity, messaging, delivery, and operator terms. |

### HTTP contract sources

| Reference | Covers |
|---|---|
| [Auth HTTP](auth-api.mdx) | The complete authority HTTP contract and component schemas. |
| [Auth host HTTP](auth-host-api.mdx) | Capability-gated host listener operations for lifecycle, enrollment and private-result proofs. |
| [Dashboard HTTP](dashboard-api.mdx) | The complete dashboard HTTP contract and component schemas. |
| [Manager console HTTP](manager-console-api.mdx) | The credentialed roster, event feed and browser-session bootstrap. |
| [Feedback intake HTTP](feedback-intake-api.mdx) | Tester-authenticated feedback submission and intake health. |
