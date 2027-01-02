import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort, withPrivateServe } from './private-serve.js';
import { openCodeLocation } from './native-writes2.js';
import { privateOpenCodeApi } from './opencode2-http.js';
import { awaitOpenCode2Plugins, readSettledModels } from './settled-models.js';
import { qualifiedOpenCode2Version, qualifiedSharedOpenCode2Version } from './opencode-line.js';
import { seatStoreDir } from '@cotal-ai/core/seat-store';
import { requirePrivateSeat } from './shared-store.js';
import { hostPrincipal, sharedLaunch } from './shared-launch.js';
import { fileURLToPath } from "node:url";
import { registry, writeLaunchArtifact, type Connector, type LaunchOpts, type LaunchSpec, type ModelCatalog, type ModelCatalogOpts, type ModelInfo } from "@cotal-ai/core";
import { approvedForkLaunch } from "./approved-fork2.js";
import { captureOpenCodeResume, captureOpenCodeSavedSession, listOpenCodeSavedSessions } from "./saved-sessions2.js";
import { OPENCODE_FORK_FILE_ENV, FORK_FILE_NAME, OPENCODE_FORK_REVISION_ENV } from "./fork-snapshot2.js";
import { skillsEnv, aclEnv, nameEnv, eventChannel, firstCommandEnv, launchArmsEvents, launchEnv, controlEndpoint, materialEnv, MODEL_PROVIDER_KEYS, npmProgram } from "@cotal-ai/connector-core";
import { listOpenCode2Models } from "./catalog2.js";
import { runCatalogCommand } from "./catalog-command.js";
import { openCodeCommandCatalog } from "./command-catalog.js";
import { applyOpenCodeConfig, openCodeLaunchNotice, validateOpenCodeLaunchOptions } from "./launch-config.js";
import { withoutSeatOwnEnv } from "./seat-own-env.js";
import { opencodeLine } from "./opencode-line.js";
import { assertContinuationLaunch, mintSessionStatePath } from "./session-continuation.js";
import { OPENCODE_READINESS_TIMEOUT_MS } from "./startup.js";

/** The bundled in-process plugin (esbuild → `dist/plugin/index.js`). A DIRECTORY target, not a
 *  file: OpenCode 2.x drops a file plugin path (`configured plugin path must be a directory`)
 *  but loads a directory whose `index.js` is the module. 1.x loads the same directory too — one
 *  bundle target serves both lines. `opencode serve` loads
 *  it by absolute path from the inline config, so it runs *inside* the server and shares its SDK
 *  client. Resolved relative to this module — beside the built `dist/extension.js`, so the
 *  connector must be built+bundled (`pnpm build`). */
const PLUGIN_DIR = fileURLToPath(new URL("./plugin", import.meta.url));

/** The launcher shim (`dist/serve.js`): starts `opencode serve` with the plugin, then attaches a
 *  foreground `opencode` TUI to the exact session the plugin drives (see launch.ts). */
const SERVE_SHIM = fileURLToPath(new URL("./serve.js", import.meta.url));
const CATALOG_VERSION_TIMEOUT_MS = 5_000;
const CATALOG_MODELS_TIMEOUT_MS = 10_000;

/** The environment OpenCode runs with: a launch, the command catalog and the model listing all take this
 *  one, so a model is listed only when a seat would hold the key it needs. It carries none of the names a
 *  launch sets for the seat itself. A read runs with the PATH OpenCode was found on when the Manager names it. */
function seatProviderEnv(envAllow: readonly string[] | undefined, path?: string): Record<string, string> {
  return withoutSeatOwnEnv(launchEnv({ providerKeys: MODEL_PROVIDER_KEYS, envAllow, path }));
}

function execErrorMessage(e: unknown): string {
  const err = e as Error & { stderr?: Buffer | string };
  const stderr = Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : err.stderr;
  return (stderr?.trim() || err.message).replace(/\s+/g, " ");
}

function readJsonBlock(lines: string[], start: number): { value: unknown; end: number } {
  const parts: string[] = [];
  for (let i = start; i < lines.length; i++) {
    parts.push(lines[i]);
    try {
      return { value: JSON.parse(parts.join("\n")), end: i };
    } catch {
      // Keep accumulating the pretty-printed JSON object.
    }
  }
  throw new Error("opencode models output ended before a model metadata JSON block closed");
}

function parseModels(stdout: string): ModelInfo[] {
  const lines = stdout.split(/\r?\n/);
  const models: ModelInfo[] = [];
  for (let i = 0; i < lines.length; i++) {
    const id = lines[i].trim();
    if (!/^[^\s/]+\/\S+$/.test(id)) continue;

    let raw: Record<string, unknown> | undefined;
    if (lines[i + 1]?.trim().startsWith("{")) {
      const block = readJsonBlock(lines, i + 1);
      i = block.end;
      if (block.value && typeof block.value === "object" && !Array.isArray(block.value)) raw = block.value as Record<string, unknown>;
    }

    const variantsRaw = raw?.variants;
    const variants = variantsRaw && typeof variantsRaw === "object" && !Array.isArray(variantsRaw)
      ? Object.entries(variantsRaw as Record<string, unknown>)
        .filter(([, v]) => !(v && typeof v === "object" && !Array.isArray(v) && (v as { disabled?: unknown }).disabled === true))
        .map(([name, v]) => ({ name, ...(v && typeof v === "object" && !Array.isArray(v) ? { options: v as Record<string, unknown> } : {}) }))
      : undefined;

    const provider = typeof raw?.providerID === "string" ? raw.providerID : id.split("/", 1)[0];
    models.push({
      id,
      provider,
      ...(typeof raw?.name === "string" ? { name: raw.name } : {}),
      ...(variants?.length ? { variants } : {}),
    });
  }
  return models;
}

/** The file a launch runs: the operator pin as it stands, then the path boot resolved, then the bare name. A later
 *  PATH change cannot pick a different file. */
function modelCatalogProgram(opts: Pick<ModelCatalogOpts, "envAllow" | "resolvedPath" | "resolvedBinaries">) {
  const env = seatProviderEnv(opts.envAllow, opts.resolvedPath);
  return { bin: process.env.COTAL_OPENCODE_BIN?.trim() || npmProgram(opts.resolvedBinaries?.opencode || "opencode", env), env };
}

async function modelCatalogLine(bin: string, env: Record<string, string>) {
  const version = (await runCatalogCommand(bin, ["--version"], env, CATALOG_VERSION_TIMEOUT_MS, 1024 * 1024)).trim();
  return opencodeLine(version, "opencode");
}

async function listOpenCodeModels(opts: ModelCatalogOpts = {}): Promise<ModelCatalog> {
  const { bin, env } = modelCatalogProgram(opts);
  // Detect the line first (same rule launch.ts uses), on that file, before running any 2.x-incompatible
  // subcommand: `opencode models --pure --verbose` exits 1 on 2.x with the help text rather than a
  // real catalog.
  const line = await modelCatalogLine(bin, env);
  if (line === 2) return listOpenCode2Models(bin, env);
  const args = ["models", "--pure", "--verbose"];
  if (opts.refresh) args.push("--refresh");
  try {
    const stdout = await runCatalogCommand(bin, args, env, CATALOG_MODELS_TIMEOUT_MS, 16 * 1024 * 1024);
    return { source: "opencode models --pure --verbose", models: parseModels(stdout) };
  } catch (e) {
    throw new Error(`opencode models failed: ${execErrorMessage(e)}`);
  }
}

/**
 * The OpenCode connector: launches a watchable `opencode` TUI bound to the agent's session, using
 * OpenCode's client/server split (see launch.ts). The Cotal mesh bridge runs as an in-process plugin
 * inside a headless `opencode serve`: it holds the {@link MeshAgent}, registers the cotal_* tools
 * natively (from the shared specs, at parity with Claude Code), reports presence off the event bus,
 * and owns ONE session it drives — injecting each incoming peer batch through the authenticated
 * OpenCode server API on the same serve process the TUI attaches to. The shim then attaches a
 * foreground TUI to that session, so a human watching sees the agent work and can type into it.
 *
 * Config rides in `OPENCODE_CONFIG_CONTENT` (inline JSON, the highest merge layer), so the
 * operator's `~/.config/opencode` is never written.
 * The plugin answers OpenCode's `ask` rules with yes and keeps the person's denials (permission-rules.ts),
 * so a supervised agent never stalls on a tool approval the human may not be at the keyboard to grant,
 * unless the launch asks first (`askPermissions`). Self-registers on
 * import; the manager resolves it by type "opencode".
 */
export const opencodeConnector: Connector = {
  kind: "connector",
  name: "opencode",
  staticManagerInstanceRoutes: true,
  setup: { kind: "connector-setup", name: "opencode" },
  async startManagerHost({ workspace, space, owner, binaries, settings }) {
    const { headless, mode, admission, directories, model, ...extra } = settings;
    const bin = binaries.opencode;
    if (!bin || headless !== true || typeof model !== 'string' || !model.trim() || !Array.isArray(directories) ||
        !directories.length || !directories.every(d => typeof d === 'string') || Object.keys(extra).length)
      throw Error('invalid OpenCode managerHost settings');
    if (mode === 'private' && admission === undefined)
      return startPrivateHost({workspace, space, owner, bin, headless, directories, model});
    if (mode !== undefined || (admission !== 'open' && admission !== 'drain'))
      throw Error('invalid OpenCode managerHost settings');
    const options: SharedOpenCodeOptions = {workspace, space, owner, bin, headless, admission, directories, model};
    // Resolve startup only inside the ready callback. Stop joins the same lifetime,
    // including the native server exit and release of its retained store.
    return new Promise<() => Promise<void>>((ready, reject) => {
      const lifetime: Promise<void> = withSharedOpenCode(options, () => new Promise<void>(release => {
        ready(async () => { release(); await lifetime; });
      }));
      void lifetime.catch(reject);
    });
  },
  supportsFreshStart: true,
  // Exact-session sleep continuation: the plugin reopens the recorded session
  // id from the seat's isolated store (session-continuation.ts) and the control endpoint serves
  // `session`, `quiesce` and `unquiesce` from live plugin state. Default-deny, as Pi's declarations.
  supportsSessionContinuation: true,
  supportsSessionReopen: true,
  supportsSleep: true,
  requires: ["opencode"],
  // OpenCode publishes no Windows installer, only zips and an npm package.
  install: {
    title: "OpenCode",
    maker: "Anomaly",
    installers: {
      darwin: { script: "https://opencode.ai/v2/install", shell: "bash", binDir: "~/.opencode/bin" },
      linux: { script: "https://opencode.ai/v2/install", shell: "bash", binDir: "~/.opencode/bin" },
    },
    update: {
      darwin: { kind: "command", argv: ["opencode", "upgrade"] },
      linux: { kind: "command", argv: ["opencode", "upgrade"] },
    },
    // `opencode uninstall` removes only the cache of a copy from this installer and asks the person to
    // delete the program. The folder above `bin` can hold the person's own agents and commands.
    remove: {
      darwin: { kind: "paths", paths: ["~/.opencode/bin/opencode", "~/.opencode/bin/opencode2", "~/.cache/opencode"] },
      linux: { kind: "paths", paths: ["~/.opencode/bin/opencode", "~/.opencode/bin/opencode2", "~/.cache/opencode"] },
    },
  },
  supportsModelVariant: true,
  supportsPrompt: true, // OpenCode serves a first turn from an initial message — see buildLaunch
  // OpenCode can spend longer than the generic 30s window bootstrapping a cold server before
  // loading the plugin; readiness also checks that server's provider list before mesh presence.
  readinessTimeoutMs: OPENCODE_READINESS_TIMEOUT_MS,
  // OpenCode 1 starts dependency installation even in a pure catalog read. The seat checks the
  // model itself, so a model-only launch need not start a second installer immediately before it.
  async deferModelOnlyPreflight(opts) {
    const { bin, env } = modelCatalogProgram(opts);
    return await modelCatalogLine(bin, env) === 1;
  },
  // Both plugins wake the session for a run turn and hand a once task over at most once.
  supportsTurnRelay: true,
  supportsManagedParticipantRelay: true,
  listModels: listOpenCodeModels,
  // Seats of both lines run both, and both lines list them before launch (command-catalog.ts).
  commands: { targets: ["command", "skill"], list: (o) => {
    const { bin, env } = modelCatalogProgram(o);
    return openCodeCommandCatalog(o, env, bin);
  } },
  // DECLARING THIS IS WHAT MAKES `--events` REACHABLE. Both the CLI and the manager refuse an armed
  // launch whose connector does not implement it, before anything is provisioned, rather than mint a
  // grant nothing will ever publish to. A connector that emits and does not say so here is refused
  // at the door with its emitter complete and untouched.
  //
  // It is core's own derivation and is not re-derived here, so the channel the manager mints the
  // grant for and the subject the session publishes to come from ONE function. A second derivation
  // would be a second place the subject is decided, and the two would drift the first time either
  // changed. It takes the PRINCIPAL: a display name is not an identity on this mesh, and a
  // name-keyed channel would fuse two principals' streams onto one subject.
  eventChannel,
  // A session serves OpenCode's permission asks and questions on the agent endpoint (prompts.ts).
  prompts: true,
  supportsAskPermissions: true,
  // The mappers publish reasoning as REASONING_* when the launch material asks (agui-map.ts, agui-map2.ts).
  supportsReasoningEvents: true,
  supportsLaunchValidation: true,
  ...(process.platform === "linux" && { supportsResume: true, supportsSnapshotFork: true as const }),
  // The operator's saved sessions are read through their running OpenCode service and forked
  // through the same snapshot path as a live source.
  sessions: { list: listOpenCodeSavedSessions, capture: captureOpenCodeSavedSession,
    ...(process.platform === "linux" && { captureResume: captureOpenCodeResume }) },
  launchUnavailable: (opts) => opts?.resume && !opts.cwd ? "OpenCode --resume requires an owner-managed launch" : undefined,
  validateLaunchOptions: validateOpenCodeLaunchOptions,
  buildLaunch(opts: LaunchOpts): LaunchSpec {
    const host = opts.workspaceRoot && hosts.get(opts.workspaceRoot);
    if (host) return host(opts);
    return privateLaunch(opts);
  },
};

const hosts = new Map<string, Connector['buildLaunch']>();

export interface SharedOpenCodeOptions {
  headless: true;
  /** Draining keeps existing shared conversations but takes no new ones. */
  admission: 'open' | 'drain';
  workspace: string;
  space: string;
  owner?: string;
  directories: readonly string[];
  bin: string;
  model: string;
}

function privateLaunch(opts: LaunchOpts): LaunchSpec {
  if (opts.workspaceRoot && opts.lifecycleUid) requirePrivateSeat(seatStoreDir(opts.workspaceRoot, opts.lifecycleUid));
  return buildLaunch(opts);
}

async function hostVersion(bin: string, env: Record<string, string>, qualify = qualifiedOpenCode2Version): Promise<string> {
  const version = qualify(await runCatalogCommand(bin, ['--version'], env, CATALOG_VERSION_TIMEOUT_MS, 1024));
  if (!version) throw Error('OpenCode managerHost requires a qualified v2 binary');
  return version;
}

/** Keep the ordinary private launcher and store. Only the terminal viewer is omitted. */
async function startPrivateHost(options: Omit<SharedOpenCodeOptions, 'admission'>) {
  const {workspace, space, owner, model} = options;
  const directories = new Set(options.directories);
  const bin = realpathSync(options.bin);
  if (process.platform !== 'linux' || realpathSync(workspace) !== workspace ||
      options.directories.some(d => realpathSync(d) !== d)) throw Error('private OpenCode workspace unavailable');
  await hostVersion(bin, seatProviderEnv(undefined));
  if (hosts.has(workspace)) throw Error('private OpenCode workspace unavailable');
  const launch = (opts: LaunchOpts): LaunchSpec => {
    const selected = process.env.COTAL_OPENCODE_BIN?.trim() || opts.resolvedBinaries?.opencode;
    if (!selected || realpathSync(selected) !== bin || !opts.lifecycleUid || opts.workspaceRoot !== workspace ||
        opts.space !== space || !hostPrincipal(opts, owner) || !opts.cwd || !directories.has(opts.cwd) ||
        realpathSync(opts.cwd) !== opts.cwd || opts.model !== model || opts.askPermissions)
      throw Error('incompatible private OpenCode launch');
    const spec = privateLaunch(opts);
    if (opts.validateOnly) return spec;
    return {...spec, headless: true, env: {...spec.env, COTAL_SERVE_HEADLESS: '1'}};
  };
  hosts.set(workspace, launch);
  return async () => { if (hosts.get(workspace) === launch) hosts.delete(workspace); };
}

/** A dedicated embedding owns the whole lifetime. Only the server gets its
 * startup configuration. Neither mesh material nor a seat prompt belongs there. */
export async function withSharedOpenCode<T>(options: SharedOpenCodeOptions, run: (host: {
  signal: AbortSignal;
  routes: string;
  stopAdmitting(): void;
  sessionDirectory(id: string): Promise<string>;
}) => Promise<T>): Promise<T> {
  const {workspace, space, owner, model} = options;
  if (options.admission !== 'open' && options.admission !== 'drain') throw Error('shared OpenCode requires an admission mode');
  let admitting = options.admission === 'open';
  const directories = [...new Set(options.directories)];
  const cwd = directories[0];
  if (process.platform !== 'linux' || options.headless !== true || !workspace || !space || !model || !cwd ||
      realpathSync(workspace) !== workspace || directories.some(d => realpathSync(d) !== d) || hosts.has(workspace))
    throw Error('shared OpenCode workspace unavailable');
  const bin = realpathSync(options.bin);
  const env = seatProviderEnv(undefined);
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('COTAL_')) delete env[k];
  const routes = mkdtempSync(join(tmpdir(), 'oc-routes-'));
  const unavailable = () => { throw Error('shared OpenCode host not ready'); };
  hosts.set(workspace, unavailable);
  try {
    const version = await hostVersion(bin, env, qualifiedSharedOpenCode2Version);
    const routeToken = randomBytes(32).toString('base64url');
    Object.assign(env, {
      COTAL_OPENCODE_LINE: "2",
      COTAL_SHARED_DIRS: JSON.stringify(directories), COTAL_SHARED_ROUTES: routes, COTAL_SHARED_PROOF: routeToken,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        plugin: [fileURLToPath(new URL('./shared', import.meta.url))],
        permission: {'*':'deny',execute:'deny','cotal_*':'allow'},
        policies: [{action:'tool.use',resource:'execute:*',effect:'deny'}], experimental:{location_idle_timeout:false},
      }),
    });
    const scope = {workspace, space, owner};
    return await withPrivateServe({bin,cwd,env,port:String(await freePort())}, async host => {
      await readSettledModels(host.url, host.auth, CATALOG_MODELS_TIMEOUT_MS);
      const api = privateOpenCodeApi(host.url, host.auth);
      // OpenCode loads each location lazily. Its subscription must exist before a seat can join.
      await Promise.all(directories.map(async directory => {
        const signal = AbortSignal.any([host.signal, AbortSignal.timeout(CATALOG_MODELS_TIMEOUT_MS)]);
        const read = (path: string) => api<{data:{id?:string}[]}>(openCodeLocation(path, directory), {signal});
        await awaitOpenCode2Plugins(read, signal);
        const plugins = await read('/api/plugin');
        if (host.signal.aborted || !plugins.data.some(p => p.id === 'cotal-shared')) throw Error('shared OpenCode plugin unavailable');
      }));
      const shim = fileURLToPath(new URL('./plugin/shared-seat.mjs',import.meta.url));
      hosts.set(workspace, sharedLaunch(buildLaunch, {...host,...scope,directories,routes,routeToken,model,bin,version,shim,admitting:()=>admitting}));
      try {
        return await run({signal:host.signal, routes, stopAdmitting() { admitting = false; }, async sessionDirectory(id) {
          const {data} = await api<{data:{id:string;location:{directory:string}}}>(`/api/session/${encodeURIComponent(id)}`);
          if (data.id !== id || !directories.includes(data.location.directory)) throw Error('unexpected OpenCode session location');
          return data.location.directory;
        }});
      } finally { hosts.set(workspace, unavailable); }
    }, CATALOG_MODELS_TIMEOUT_MS, scope);
  } finally {
    hosts.delete(workspace);
    rmSync(routes, {recursive:true, force:true});
  }
}

export function buildLaunch(opts: LaunchOpts): LaunchSpec {
    const startupNotice = openCodeLaunchNotice(opts);
    // Exact-session continuation: `assertContinuationLaunch` (session-continuation.ts)
    // holds the one definition of a legal continued/reopened launch.
    assertContinuationLaunch(opts);
    const fork = approvedForkLaunch(opts);
    // Tool-sharing isn't wired for opencode: its OPENCODE_CONFIG_CONTENT is a merge layer, so an
    // opencode agent already INHERITS the operator's MCP servers (the opposite default to Claude's
    // strict isolation). A `connectors.opencode.mcpServers` entry would need inverse (opt-OUT)
    // semantics that don't exist yet — throw rather than silently ignore it (no fallbacks).
    if (opts.mcpServers && Object.keys(opts.mcpServers).length > 0)
      throw new Error(
        "opencode connector: tool-sharing (connectors.opencode.mcpServers) is not implemented. " +
          "opencode agents currently inherit the operator's MCP servers through its config merge " +
          "layer; restricting that down to a chosen subset needs an inverse opt-out filter, which " +
          "is a separate feature.",
      );
    // Identity rides the process env: the plugin runs in the opencode process and inherits it.
    // Provider inputs cross only through the connector's declared allow-list; spawn.env adds names.
    // The launch's artifact list (core launch-artifacts): the launcher removes every entry once the
    // child has exited.
    const artifacts: string[] = [];
    const env: Record<string, string> = {
      ...seatProviderEnv(opts.envAllow, opts.resolvedPath),
      ...aclEnv(opts),
      COTAL_SPACE: opts.space,
      ...nameEnv(opts), ...skillsEnv(opts.skills),
    };
    // Preserve an operator's machine-wide COTAL_OPENCODE_BIN pin from launchEnv. The manager's
    // boot-resolved executable is a fallback, not permission to overwrite that explicit choice.
    const found = opts.resolvedBinaries?.opencode || (process.platform === "win32" && !process.env.COTAL_OPENCODE_BIN?.trim() ? "opencode" : undefined);
    if (found) env.COTAL_OPENCODE_RESOLVED_BIN = npmProgram(found, env);
    // The AG-UI event plane. Supporting connectors arm by default; `events: false` is the explicit
    // opt-out. `COTAL_EVENTS` arms the emitter, and arming is not authorization: a
    // publish grant on a channel is not a request to publish to it, so an agent file that can write
    // `allowPublish` cannot turn on a stream of another seat's tool inputs and outputs by doing so.
    // `COTAL_WORKSPACE_ROOT` rides with it because the emitter's write-ahead log has to live
    // somewhere a LATER start will look, and there is no safe default: a log written under the
    // launch cwd is invisible to the next start, which then reads an already-published thread as
    // virgin and republishes sequences the stream has already seen.
    //
    // This is deliberately NOT folded into `COTAL_OPENCODE_HOME` below, which falls back to the
    // process cwd. That fallback is safe for a SQLite file and a pidfile, which only ever have to be
    // found by the process that wrote them. It is not safe for the log, which exists to be found by
    // a process that has not started yet.
    if (launchArmsEvents(opts)) {
      env.COTAL_EVENTS = "1";
      if (!opts.workspaceRoot)
        throw new Error(
          "opencode connector: events were requested but the launch carries no workspaceRoot, so the " +
            "event write-ahead log has nowhere to live that a later start would look. Refusing rather " +
            "than defaulting to the working directory.",
        );
    }
    // The workspace root rides with or without events (attachments are saved there); only COTAL_EVENTS arms.
    if (opts.workspaceRoot) env.COTAL_WORKSPACE_ROOT = opts.workspaceRoot;
    // The folder this seat was started in: the send tool also takes files from there.
    if (opts.cwd) env.COTAL_SEAT_CWD = opts.cwd;
    if (opts.role !== undefined) env.COTAL_ROLE = opts.role;
    if (opts.id) env.COTAL_ID = opts.id;
    if (opts.lifecycleUid) env.COTAL_LIFECYCLE_UID = opts.lifecycleUid;
    if (opts.managerInstanceId) env.COTAL_MANAGER_INSTANCE = opts.managerInstanceId;
    if (opts.backfillFloor !== undefined) env.COTAL_BACKFILL_FLOOR = String(opts.backfillFloor);
    if (opts.acceptedToken) env.COTAL_ACCEPTED_TOKEN = opts.acceptedToken;
    // The auto-submitted first turn (`cotal spawn --prompt`). It rides the child ENV, the same
    // carrier codex uses (COTAL_CODEX_PROMPT): the plugin runs inside `opencode serve`, which
    // inherits this env, so the text reaches the one component that can issue a turn without going
    // through argv (where the TUI would also see it) or through OPENCODE_CONFIG_CONTENT, which is
    // opencode's own schema-validated surface and not ours to extend. A prompt with no text in it
    // cannot be delivered as a turn, so refuse the launch rather than start a seat that ignores it.
    if (opts.prompt !== undefined) {
      const prompt = opts.prompt.trim();
      if (!prompt)
        throw new Error(
          "opencode connector: an initial prompt was given but it is empty — there is no first turn to submit",
        );
      env.COTAL_OPENCODE_PROMPT = prompt;
    }
    // Where launch.ts roots this agent's SQLite DB + serve pidfile. Pin it to the manager's
    // workspace root so a per-agent launch cwd (which the manager can point at any repo) doesn't
    // drop the seat's store (core seat-store) into the target tree. Standalone `cotal spawn` has no manager
    // workspace → root it at the launch dir (this process's cwd, which the child inherits), the
    // prior behavior. launch.ts requires this env (no silent cwd fallback).
    env.COTAL_OPENCODE_HOME = opts.workspaceRoot ?? process.cwd();
    applyOpenCodeConfig(env, opts, PLUGIN_DIR);

    // Continuation carriers: a present field is a request, including an empty one, which
    // assertContinuationLaunch has already refused. The ids ride the child ENV, never argv.
    if (opts.continueSession !== undefined) env.COTAL_OPENCODE_CONTINUE_SESSION = opts.continueSession;
    if (opts.reopenSession !== undefined) env.COTAL_OPENCODE_REOPEN_SESSION = opts.reopenSession;

    // The per-lifecycle session-state file: `mintSessionStatePath`
    // (session-continuation.ts) mints, removes stale, and carries it on the env.
    const sessionStatePath = mintSessionStatePath(env, opts);

    // Local control endpoint: the manager sends a cooperative {op:"shutdown"} here on a signal-less
    // runtime (ConPTY/Windows), where a hard kill skips cleanup and the agent lingers until its
    // presence TTL expires. The plugin (in the opencode server process) starts the control server and
    // leaves the mesh cleanly on shutdown. Minted here, after every refusal, because minting makes its
    // socket directory; passed to the plugin in the child env (the key never on argv/logs) — opencode serve inherits this process env, the attached TUI strips
    // COTAL_*. Returned in the LaunchSpec so the manager holds it in memory to drive the stop.
    if (opts.validateOnly) return { command: "", args: [] };
    const control = controlEndpoint(opts.space, opts.name, artifacts);
    env.COTAL_CONTROL_SOCKET = control.path;

    // Creds, broker URL and the control token ride a 0600 file; only its path is exported. It is
    // written after every refusal above, and its directory is a launch artifact the launcher removes
    // once the child has exited.
    //
    // The plugin drops even that path once it has read it, and WHERE it does so is the part worth
    // stating: this connector's seat process is a shim that starts `opencode serve` and a TUI
    // attached to it, and the plugin runs inside the SERVER. The server is also the process that
    // executes the session's tool calls, so a shell this seat runs inherits neither the material
    // nor a reference to it. The shim itself keeps the reference, because the server it starts is
    // the reader; it runs no tools of its own.
    Object.assign(env, materialEnv({ creds: opts.creds, servers: opts.servers, control, eventsRequired: opts.eventsRequired, eventPayloads: opts.eventPayloads, reasoningEvents: opts.reasoningEvents, userAuth: opts.userAuth }, artifacts));
    Object.assign(env, firstCommandEnv(opts.firstCommand, artifacts));
    if (fork) {
      env[OPENCODE_FORK_FILE_ENV] = writeLaunchArtifact(artifacts, "cotal-opencode-fork-", FORK_FILE_NAME, fork.text);
      env[OPENCODE_FORK_REVISION_ENV] = fork.revision;
    }

    // Run the shim (node dist/serve.js): `opencode serve` + an attached foreground TUI.
    return {
      command: process.execPath,
      args: [SERVE_SHIM],
      env,
      control,
      ...(startupNotice ? { startupNotice } : {}),
      ...(sessionStatePath ? { sessionStatePath } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
}

registry.register(opencodeConnector);
