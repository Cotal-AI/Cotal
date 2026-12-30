/**
 * Hermes launcher / supervisor — the `hermes` connector's command (run from source via tsx).
 *
 * Hermes is a long-lived gateway daemon that creates a fresh `AIAgent` per inbound message, so the
 * mesh endpoint must outlive every turn — it can't ride inside a per-turn MCP server the way it
 * does for Claude Code / Codex. This process OWNS the single {@link MeshAgent} (via the shared
 * {@link startSidecar}) and supervises `hermes gateway run` as its child:
 *
 *   - connector-core **control socket** ← Python presence hooks (relay.ts pattern) → presence
 *   - **bridge socket** ⇄ Python gateway adapter + cotal_* tools (inbound wake/drive, outbound)
 *   - **tools file** → the cotal_* descriptors the plugin registers at load
 *   - an isolated **HERMES_HOME** profile so the operator's own ~/.hermes is never touched, unless
 *     the operator opts in with COTAL_HERMES_ADOPT_HOME to put their OWN Hermes on the mesh
 *
 * The manager runs this in a PTY; stdio is inherited so the gateway's output is what you attach to.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, cpSync, rmSync, existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LAUNCH_MATERIAL_ENV, discardLaunchArtifacts, discardLaunchMaterial, loadAgentFile, peerLabel, readLaunchMaterial, writeLaunchMaterial, hardenPrivate } from "@cotal-ai/core";
import { hasIdentity, configFromEnv, controlEndpoint, controlFromEnv, eventPlaneArmed, SUN_PATH_MAX_BYTES, briefing, seatSkillLinks, SKILLS_DIR_ENV, type AgentConfig } from "@cotal-ai/connector-core";
import { hermesUvCommand, spawnHermesGateway } from "./binary.js";
import { hermesEfforts } from "./models.js";
import { startSidecar } from "./sidecar.js";
import { hermesLiveSkills } from "./seat-skills.js";
import { HERMES_FORK_RECORD, hermesSeatHome, isHermesForkRef, moveLegacyHermesFork } from "./seat-home.js";
import { claimHermesProfile, cleanHermesProfile, profileRequest } from "./profile-session.js";
import { gatewayChildren, gatewayChildrenGone, gatewayParentAlive, gatewayProcess, killGatewayChildren, terminalGroup, type GatewayProcess } from "./profile-process.js";
import { runWindowsGateway, windowsHostFromPreload, type WindowsHost } from "./windows-gateway.js";

/** Hermes API range this connector is written against (keep in sync with pyproject.toml).
 *
 *  A RANGE rather than a single line, with both ends load-bearing:
 *
 *  FLOOR 0.18. `BasePlatformAdapter.connect` gained a keyword-only `is_reconnect` at 0.18.0
 *  (tag v2026.7.1) and the gateway passes it at every call site from that version on. The
 *  adapter in plugin/cotal/adapter.py accepts it, so it can no longer be driven by a 0.16/0.17
 *  gateway the way it was written for: those call `connect()` positionally with no keyword, which
 *  still binds, but nothing below 0.18 supplies the reconnect signal the adapter now acts on.
 *  Below the floor the connector is untested rather than merely older, so it is refused.
 *
 *  CEILING 0.22 (exclusive). Everything through 0.21.x is verified compatible on the surfaces
 *  this connector binds: the four gateway.platforms.base imports resolve, Platform and
 *  PlatformConfig are unchanged, all five registered hooks are still in VALID_HOOKS, and
 *  register_platform / register_tool / register_hook keep their signatures. 0.22.0 was released
 *  upstream on 2026-10-14 and has not been checked against those surfaces, so admitting it would be
 *  a claim about code nobody has read.
 *
 *  Refusing outside the range is deliberate: a silent degrade here surfaces as a TypeError at
 *  platform connect, after a clean-looking plugin load. */
const HERMES_MIN = "0.18";
const HERMES_MAX_EXCLUSIVE = "0.22";

/** This package's root (where pyproject.toml + plugin/ live), resolved from this source file. */
const PKG_DIR = fileURLToPath(new URL("..", import.meta.url));
const PLUGIN_SRC = join(PKG_DIR, "plugin", "cotal");

/** How long a managed gateway may drain after SIGTERM before it is killed. The runtime that stops
 *  this launcher SIGKILLs it 3s after its own SIGTERM, and the managed root can only be removed
 *  once the gateway has exited, so the drain must end with room to spare inside that window. */
const GATEWAY_DRAIN_MS = 1_500;

/** `pid` and every process below it. The gateway runs as `uv` over the Hermes python process, and
 *  uv cannot forward a SIGKILL, so killing the gateway means killing the tree. */
function processTree(pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", windowsHide: true }).split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (!child || parent === undefined) continue;
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const tree = [pid];
  for (let i = 0; i < tree.length; i++) tree.push(...(children.get(tree[i]) ?? []));
  return tree;
}

/** The bridge socket sits beside the control socket, in that socket's private per-launch directory,
 *  so another user can create no name for it. Its first frame carries a token derived from the
 *  launch's control key (see `bridgeToken` in bridge.ts). */
function bridgeSocketPath(controlPath: string): string {
  if (process.platform === "win32") return `${controlPath}-hermes-bridge`;
  const path = join(dirname(controlPath), `${basename(controlPath, ".sock")}.bridge.sock`);
  const bytes = Buffer.byteLength(path);
  if (bytes > SUN_PATH_MAX_BYTES) {
    throw new Error(
      `bridge socket path is ${bytes} bytes, over the ${SUN_PATH_MAX_BYTES}-byte sun_path limit on ` +
        `${process.platform}, so it cannot be bound and the kernel would report only EINVAL: ${path}. ` +
        `TMPDIR is ${Buffer.byteLength(tmpdir())} bytes (${tmpdir()}). Point TMPDIR at a shorter directory.`,
    );
  }
  return path;
}

function log(msg: string): void {
  process.stderr.write(`[cotal-hermes] ${msg}\n`);
}

/** A launch this connector refuses on what it was given. The message is the whole diagnosis, so
 *  it is printed without a stack: a stack names lines in a bundle and points the operator at
 *  this code, when what they need to change is their own invocation. */
export class LaunchRefused extends Error {}

/** A double-quoted YAML basic-string literal (escaped). */
const yamlStr = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * Build the isolated Hermes profile (HERMES_HOME) so the operator's ~/.hermes is never touched.
 * Drops the cotal plugin into the profile's plugins dir, enables it + the cotal platform, and
 * turns approvals off (an autonomous spawned gateway has no human at the TUI to approve commands).
 * A launch with `askPermissions` keeps them manual instead, and the plugin puts each one behind
 * the agent's prompt desk (plugin/cotal/approvals.py). With the event plane armed it turns on
 * Hermes's streaming, which is how Hermes hands the adapter a reply while the model writes it
 * (plugin/cotal/streams.py). It sets `terminal.cwd` to the launcher's folder, which the gateway
 * inherits: Hermes runs its terminal and file tools there, and in the home folder without it.
 * It turns off the notices a gateway writes while a turn runs, so a peer gets what the model writes.
 * A launch's variant is the profile's reasoning effort ({@link launchEffort}).
 */
export function setupProfile(
  home: string,
  opts: { model: string | undefined; persona?: string; config: AgentConfig; effort?: string; skills?: readonly string[]; durable?: boolean },
): void {
  // A managed profile reads nothing from ~/.hermes, so the model the
  // operator configured there is not a model this gateway has. With none resolved here, hermes
  // would pick a default of its own over a provider this profile may hold no key for, and that is
  // the one degradation the launch cannot see: the seat still joins the mesh and still accepts a
  // turn, and the first sign is a provider refusal mid-turn whose advice points at the operator's
  // credentials. Refuse before anything is written, so a refused launch leaves no directory a
  // later spawn could take for a working profile.
  if (!opts.model)
    throw new LaunchRefused(
      "a managed Hermes profile does not read ~/.hermes, and no model was resolved for it — " +
        `set one with --model or the agent file's model:, or run the gateway on your own profile with ${ADOPT_HOME_ENV}=$HOME/.hermes`,
    );
  mkdirSync(home, { recursive: true });
  const pluginDst = join(home, "plugins", "cotal");
  rmSync(pluginDst, { recursive: true, force: true });
  mkdirSync(join(home, "plugins"), { recursive: true });
  cpSync(PLUGIN_SRC, pluginDst, { recursive: true });

  const lines = [
    "# Cotal-managed Hermes profile — regenerated each launch; do not edit.",
    "plugins:",
    "  enabled: [cotal]",
    // Hermes 0.21 otherwise expects one gateway per computer and refuses to start this profile's.
    "gateway:",
    "  standalone: true",
    "  platforms:",
    "    cotal:",
    "      enabled: true",
    "approvals:",
    `  mode: ${opts.config.askPermissions ? "manual" : "off"}`,
    "terminal:",
    `  cwd: ${yamlStr(process.cwd())}`,
    // The gateway's notices that it is busy or still working. On the mesh each is one more message
    // that wakes the agent that asked, or everyone who reads the channel.
    "display:",
    "  busy_ack_enabled: false",
    "  platforms:",
    "    cotal:",
    "      long_running_notifications: false",
  ];
  // Keep the chat's current session across idle time and day boundaries. Explicit Hermes resets
  // still work. A sleep over midnight must not make the first message start a different chat.
  if (opts.durable) lines.push("session_reset:", "  mode: none");
  if (opts.effort) lines.push("agent:", `  reasoning_effort: ${yamlStr(opts.effort)}`);
  // The skill folders the launch's stacks name. Hermes lists each skill's name and description from
  // these folders and reads a body only when a turn uses it, so the stack costs the prompt nothing
  // and nothing is copied into the person's own ~/.hermes, which this profile never reads.
  if (opts.skills?.length)
    lines.push("skills:", "  external_dirs:", ...opts.skills.map((dir) => `    - ${yamlStr(dir)}`));
  if (eventPlaneArmed(opts.config))
    lines.push("streaming:", "  enabled: true", "  transport: draft", '  cursor: ""', "  edit_interval: 0.25");
  // Hermes resolves keyed custom providers from the managed profile's model block.
  const custom = process.platform === "win32" && process.env.HERMES_INFERENCE_PROVIDER === "custom" && process.env.CUSTOM_BASE_URL;
  if (custom) {
    lines.push("model:", `  default: ${JSON.stringify(opts.model)}`, "  provider: custom", `  base_url: ${JSON.stringify(custom)}`);
    if (process.env.CUSTOM_API_KEY) lines.push(`  api_key: ${JSON.stringify(process.env.CUSTOM_API_KEY)}`);
  } else lines.push(`model: ${yamlStr(opts.model)}`);
  writeFileSync(join(home, "config.yaml"), lines.join("\n") + "\n");

  // Persona → SOUL.md (Hermes' identity file) — the one place a system prompt can be set, with the
  // shared briefing after it, which carries the owner's standing guidance. Without either, the
  // default SOUL stays, and one that an earlier launch of a kept profile wrote here goes.
  const soul = join(home, "SOUL.md");
  if (opts.persona || opts.config.guidance)
    writeFileSync(soul, `${[opts.persona?.trim(), briefing(opts.config, "hermes")].filter(Boolean).join("\n\n")}\n`);
  else if (existsSync(soul) && /^You are connected to the Cotal mesh as "/m.test(readFileSync(soul, "utf8"))) rmSync(soul);
}

/** The launch's variant (`COTAL_VARIANT`) as the reasoning effort the managed profile sets, or
 *  undefined for Hermes's default. Hermes ignores an effort it does not know and runs the
 *  provider's default, so a variant this Hermes does not take is refused rather than dropped. */
export function launchEffort(adopt: string | undefined, efforts: () => string[] = hermesEfforts): string | undefined {
  const effort = process.env.COTAL_VARIANT?.trim();
  if (!effort) return undefined;
  if (adopt)
    throw new LaunchRefused(`${ADOPT_HOME_ENV} runs your own profile, whose config.yaml sets Hermes's reasoning effort and which this mode does not edit; set agent.reasoning_effort there instead of the variant ${JSON.stringify(effort)}`);
  const known = efforts();
  if (!known.includes(effort))
    throw new LaunchRefused(`the variant ${JSON.stringify(effort)} is not a reasoning effort this Hermes takes (${known.join(", ")})`);
  return effort;
}

/** A major.minor as a sortable pair, or null when the string is not one. Compared numerically,
 *  because a string compare puts "0.9" above "0.18" and would admit the versions the floor exists
 *  to refuse. */
function parseLine(raw: string): [number, number] | null {
  const parts = raw.trim().split(".");
  if (parts.length < 2) return null;
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 0 || minor < 0) return null;
  return [major, minor];
}

const cmp = (a: [number, number], b: [number, number]): number => a[0] - b[0] || a[1] - b[1];

/** Opt-in: run the gateway in the operator's OWN Hermes profile instead of a disposable one.
 *  Set to the absolute path of the profile directory (`$HOME/.hermes`, or any HERMES_HOME). Unset
 *  means the managed default, which is what a spawned seat should almost always use. */
export const ADOPT_HOME_ENV = "COTAL_HERMES_ADOPT_HOME";

/** Resolve the adopt-home opt-in, or undefined for the managed default. A relative value is
 *  refused: it would resolve against whatever directory the launcher runs in, and a `~` no shell
 *  expanded would name a directory called `~` there, so the profile written to would depend on
 *  where the seat started. */
export function adoptedHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env[ADOPT_HOME_ENV]?.trim();
  if (!raw) return undefined;
  if (!isAbsolute(raw))
    throw new LaunchRefused(`${ADOPT_HOME_ENV}=${raw} is not an absolute path — set it to the full path of your Hermes profile directory, e.g. ${ADOPT_HOME_ENV}=$HOME/.hermes`);
  return raw;
}

/**
 * Install the cotal plugin into an EXISTING Hermes profile, and change nothing else about it.
 *
 * Two needs are served by this connector and only one of them is served by the managed profile
 * above. A fresh disposable seat wants isolation. An operator who already has a working Hermes
 * wants THAT one on the mesh, with its configured credentials and integrations, because those
 * are the reason the seat is worth anything: a Hermes wired to a notification path can reach its
 * operator, and a temp HERMES_HOME cannot, since the integrations live in the real profile.
 *
 * What this writes is exactly one directory, `plugins/cotal`, which is this connector's own asset
 * and is refreshed each launch so a connector upgrade lands. What it deliberately does NOT write:
 *
 *   config.yaml  the managed path regenerates it wholesale and turns approvals off. Doing that to
 *                a real profile would discard the operator's model, platform and approval
 *                settings, and silently disable the approvals a human profile is entitled to.
 *   SOUL.md      the operator's own identity file. The managed path overwrites it with the
 *                persona; here that would destroy the agent the operator built.
 *
 * Because config.yaml is not written, enabling the plugin is the operator's decision and this
 * refuses rather than making it for them. That is the "no fallbacks" rule doing real work: a
 * silent enable would be a write to a human's configuration that they never asked for.
 */
export function setupAdoptedProfile(home: string, opts: { persona?: string; guidance?: string }): void {
  if (!existsSync(home))
    throw new Error(`${ADOPT_HOME_ENV}=${home} does not exist — point it at an existing Hermes profile directory (usually ~/.hermes)`);
  if (!statSync(home).isDirectory())
    throw new Error(`${ADOPT_HOME_ENV}=${home} is not a directory`);

  // A persona is applied by overwriting SOUL.md, which this mode must not touch. Accepting one and
  // never applying it would leave the operator waiting on an identity that never took effect, so
  // it is refused the same way an unsubmittable initial prompt is.
  if (opts.persona)
    throw new Error(`${ADOPT_HOME_ENV} runs the operator's own profile, whose SOUL.md is not overwritten, so the agent file's persona cannot be applied — remove the persona from the agent file, or drop ${ADOPT_HOME_ENV} to use a managed profile`);
  if (opts.guidance)
    throw new Error(`${ADOPT_HOME_ENV} runs the operator's own profile, whose SOUL.md is not overwritten, so the agent's Operating Model or limits cannot be applied — take them off the agent, or drop ${ADOPT_HOME_ENV} to use a managed profile`);

  const pluginDst = join(home, "plugins", "cotal");
  rmSync(pluginDst, { recursive: true, force: true });
  mkdirSync(join(home, "plugins"), { recursive: true });
  cpSync(PLUGIN_SRC, pluginDst, { recursive: true });

  // Verify the operator enabled us, and say precisely what to add when they have not. Reading the
  // file is not parsing it: this looks for the two things that must be true, and a profile whose
  // YAML says them in a shape this does not recognise gets a loud instruction rather than a
  // silent rewrite.
  const configPath = join(home, "config.yaml");
  const config = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const pluginEnabled = /^\s*enabled:.*\bcotal\b/m.test(config) || /^\s*-\s*cotal\s*$/m.test(config);
  const platformEnabled = /^\s*cotal:\s*$/m.test(config);
  if (!pluginEnabled || !platformEnabled)
    throw new Error(
      `${ADOPT_HOME_ENV}=${home} but its config.yaml does not enable the cotal plugin and platform, and this mode does not edit an operator's config. Add:\n` +
        "  plugins:\n    enabled: [cotal]\n  gateway:\n    platforms:\n      cotal:\n        enabled: true\n" +
        `(plugin files were installed at ${pluginDst})`,
    );
}

/** Assert the installed hermes-agent is within the supported API range, or throw. No silent
 *  degrade: a version outside it can shift the plugin/platform/hook contract this connector
 *  depends on, and the failure that produces lands at platform connect rather than at load. */
export function assertHermesVersion(opts: {
  env?: NodeJS.ProcessEnv;
  pkgDir?: string;
  execFileImpl?: (file: string, args: readonly string[], options: { encoding: "utf8" }) => string;
  logImpl?: (message: string) => void;
} = {}): string {
  let raw: string;
  try {
    const execFileImpl = opts.execFileImpl ?? ((file, args, options) => execFileSync(file, args, { ...options, windowsHide: true }));
    raw = execFileImpl(
      hermesUvCommand(opts.env),
      ["run", "--project", opts.pkgDir ?? PKG_DIR, "--quiet", "python", "-c", "from importlib.metadata import version; print(version('hermes-agent'))"],
      { encoding: "utf8" },
    ).trim();
  } catch (e) {
    throw new Error(`could not resolve the hermes-agent version via uv — is uv installed and hermes-agent available? (${(e as Error).message})`);
  }
  const supported = `>=${HERMES_MIN},<${HERMES_MAX_EXCLUSIVE}`;
  const line = parseLine(raw);
  // An unparseable version is refused rather than waved through: "the version could not be read"
  // must not be the one input that satisfies a guard whose whole job is refusing the unknown.
  if (line === null)
    throw new Error(`could not read a major.minor out of the hermes-agent version ${JSON.stringify(raw)} — this connector supports ${supported}`);
  if (cmp(line, parseLine(HERMES_MIN)!) < 0)
    throw new Error(`hermes-agent ${raw} is below the ${HERMES_MIN} floor this connector supports (${supported}) — the gateway only passes the is_reconnect signal the cotal adapter needs from ${HERMES_MIN} on; upgrade hermes-agent, or use a connector release pinned to the older line`);
  if (cmp(line, parseLine(HERMES_MAX_EXCLUSIVE)!) >= 0)
    throw new Error(`hermes-agent ${raw} is at or above the ${HERMES_MAX_EXCLUSIVE} ceiling this connector supports (${supported}) — the plugin/platform/hook contract has not been checked against it; update src/launch.ts + pyproject.toml together after verifying the surfaces in plugin/cotal/`);
  (opts.logImpl ?? log)(`hermes-agent ${raw} (supported range ${supported}) ✓`);
  return raw;
}

/** What {@link forkHermesSession} returns: the seat's fork and where it came from. */
interface HermesFork {
  source: string;
  fork: string;
  title: string | null;
  messages: number;
  transcriptSha256: string;
  created: boolean;
}

/**
 * Fork Hermes session `source` from the operator's profile `sourceHome` into the seat's profile
 * `seatHome`, or return the fork the seat already owns. Runs plugin/cotal/resume.py under the
 * project-pinned Hermes, so the copy goes through Hermes' own session store: the source database is
 * opened read-only, and the fork is a new session the way the gateway's `/branch` makes one. A
 * session that cannot be found or read is a {@link LaunchRefused} naming it.
 */
function forkHermesSession(opts: { sourceHome: string | undefined; source: string; seatHome: string; approved?: string; env?: NodeJS.ProcessEnv }): HermesFork {
  const env = opts.env ?? process.env;
  const retained = isHermesForkRef(opts.source);
  const live = liveApproval(opts.approved);
  if ((retained && (opts.sourceHome !== undefined || opts.approved !== undefined)) || (!retained && !live && !opts.sourceHome) || (live && opts.sourceHome !== undefined))
    throw new LaunchRefused("the Hermes launcher received incompatible fork inputs");
  const fork = retained ? ["fork-retained", opts.seatHome, opts.source, process.cwd()]
    : live ? ["fork-snapshot", opts.source, opts.seatHome]
    : [opts.approved === undefined ? "fork" : "fork-bound", opts.sourceHome!, opts.source, opts.seatHome];
  if (!retained) mkdirSync(opts.seatHome, { recursive: true });
  // `-P` keeps the plugin directory off sys.path: its tools.py would shadow Hermes' own `tools`.
  const r = spawnSync(
    hermesUvCommand(env),
    ["run", "--project", PKG_DIR, "--quiet", "python", "-P", join(PLUGIN_SRC, "resume.py"), ...fork],
    { encoding: "utf8", env: { ...env, HERMES_HOME: opts.seatHome }, input: live ?? opts.approved, windowsHide: true },
  );
  if (r.error) throw new Error(`could not run the Hermes session fork via uv: ${r.error.message}`);
  if (r.status === 3) throw new LaunchRefused(r.stderr.trim());
  if (r.status !== 0) throw new Error(`the Hermes session fork failed (exit ${r.status ?? r.signal}): ${r.stderr.trim()}`);
  return JSON.parse(r.stdout.trim().split("\n").pop() ?? "") as HermesFork;
}

/** The approval of a running seat's export as resume.py's `fork-snapshot` reads it, with the export
 *  read from the private file the launch wrote it to, or undefined for any other approval. */
function liveApproval(approved: string | undefined): string | undefined {
  if (approved === undefined) return undefined;
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(approved) as Record<string, unknown>; } catch { throw new LaunchRefused("the Hermes launcher received an unreadable fork approval"); }
  if (parsed.snapshot === undefined) return undefined;
  if (typeof parsed.snapshot !== "string" || !isAbsolute(parsed.snapshot))
    throw new LaunchRefused("the Hermes launcher received incompatible fork inputs");
  let snapshot: string;
  try { snapshot = readFileSync(parsed.snapshot, "utf8"); } catch { throw new LaunchRefused("the approved live Hermes session is gone; list the session again"); }
  return JSON.stringify({ ...parsed, snapshot });
}

/** Files the launcher itself created, rather than those already tracked by `buildLaunch`. */
const localArtifacts: string[] = [];

type ProfileClaim = ReturnType<typeof claimHermesProfile>;

function prepareProfile(config: AgentConfig, adopt: string | undefined, request: ReturnType<typeof profileRequest>, approved: string | undefined): {
  home: string; managed?: { root: string; home: string }; claim?: ProfileClaim;
} {
  if (adopt) return { home: adopt };
  if (request.durable) {
    const claim = claimHermesProfile(process.env.COTAL_WORKSPACE_ROOT!, config.space, config.name, request);
    return { home: claim.home, managed: claim, claim };
  }
  const fork = hermesSeatHome(config.space, config.name);
  const moved = request.resume && approved === undefined && !isHermesForkRef(request.resume) && process.platform !== "win32"
    ? moveLegacyHermesFork(config.space, config.name) : undefined;
  const disposable = process.env.COTAL_HERMES_SEAT_HOME;
  const root = disposable && dirname(dirname(disposable));
  if (root && (dirname(root) !== tmpdir() || !/^cotal-hermes-[A-Za-z0-9]{6}$/.test(basename(root))
    || disposable !== join(root, "profiles", basename(fork.home))))
    throw new LaunchRefused("the disposable Hermes profile is not inside its launch temporary directory");
  const managed = root && disposable ? { root, home: disposable } : fork;
  if (moved) log(`moved this seat's --resume fork from ${moved} to ${managed.home}`);
  return { home: managed.home, managed };
}

function prepareFork(home: string, adopt: string | undefined, resume: string | undefined, approved: string | undefined, continuing: boolean): string | undefined {
  if (!resume) {
    if (!continuing || !existsSync(join(home, HERMES_FORK_RECORD))) return undefined;
    const { fork } = JSON.parse(readFileSync(join(home, HERMES_FORK_RECORD), "utf8")) as Partial<HermesFork>;
    if (typeof fork !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(fork) || !existsSync(join(home, "state.db")))
      throw new LaunchRefused("the retained Hermes profile's fork record is malformed");
    return fork;
  }
  if (adopt) throw new LaunchRefused(`${ADOPT_HOME_ENV} runs the operator's own profile, which already holds session ${resume}; continue it there with Hermes' own /resume`);
  if (process.env.COTAL_HERMES_RESUME_RECORD !== join(home, HERMES_FORK_RECORD))
    throw new LaunchRefused("the seat's Hermes profile is not where the launch records its fork");
  const fork = forkHermesSession({ sourceHome: process.env.COTAL_HERMES_RESUME_HOME?.trim(), source: resume, seatHome: home, approved });
  log(`${fork.created ? "forked" : "continuing the fork of"} Hermes session ${fork.source}${fork.title ? ` ${JSON.stringify(fork.title)}` : ""} as ${fork.fork} (${fork.messages} messages, transcript sha256:${fork.transcriptSha256})`);
  return fork.fork;
}

function secureWindowsProfile(root: string | undefined, adopted: boolean): void {
  if (adopted || process.env.COTAL_HERMES_RESUME?.trim() || !root)
    throw new LaunchRefused("Hermes on Windows requires a foreground launch with a disposable managed profile");
  hardenPrivate(root, "dir");
}

/** Create this launch's empty turn journal (plugin/cotal/journal.py) in the profile. Its name is
 *  the event plane's thread id. */
function createTurnJournal(home: string): string {
  const dir = join(home, "cotal-events");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${randomUUID()}.jsonl`);
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  return path;
}

async function runWindowsLaunch(host: WindowsHost, env: NodeJS.ProcessEnv, root: string, gatewayTmp: string | undefined, inherited: string | undefined): Promise<void> {
  for (const key of Object.keys(env)) if (/^temp$|^tmp$/i.test(key)) delete env[key];
  env.TEMP = env.TMP = gatewayTmp;
  await runWindowsGateway(PKG_DIR, env, root, host.startProcess,
    (onShutdown) => {
      const sidecar = startSidecar({ onShutdown, listenPipe: host.listenOwnerPipe }, { managedProfile: true, version: env.COTAL_HERMES_VERSION });
      // After this handoff only the verified drain may remove the profile.
      localArtifacts.splice(localArtifacts.indexOf(root), 1);
      return sidecar;
    }, () => {
      // The parent shares the console-close deadline. Reclaim after the job drains and the
      // journal closes, without waiting for a network departure first.
      try { discardLaunchArtifacts([root, ...localArtifacts]); }
      finally { if (inherited) discardLaunchMaterial(inherited); }
      log("removed the disposable Windows Hermes profile");
    });
}

async function main(): Promise<void> {
  const request = profileRequest(process.env);
  // No identity → a plain run, not a launcher-spawned agent. Stay off the mesh.
  if (!hasIdentity()) {
    log("no COTAL_NAME — not a managed session; staying off the mesh");
    process.exit(0);
  }
  const windows = process.platform === "win32" ? windowsHostFromPreload() : undefined;
  if (process.platform === "win32" && !windows)
    throw new LaunchRefused("The Windows Hermes launcher needs its matching Cotal CLI. Update Cotal and retry the foreground launch.");
  const config = configFromEnv();

  const adopt = adoptedHome();
  const persona = process.env.COTAL_AGENT_FILE
    ? loadAgentFile(process.env.COTAL_AGENT_FILE).persona
    : undefined;
  const approved = process.env.COTAL_HERMES_RESUME_SOURCE;
  delete process.env.COTAL_HERMES_RESUME_SOURCE;
  if (request.durable && !process.env.HERMES_MODEL)
    throw new LaunchRefused("a managed Hermes profile needs a model; set --model or the agent file's model field");
  const { home, managed, claim } = prepareProfile(config, adopt, request, approved);
  if (windows) {
    secureWindowsProfile(process.env.COTAL_HERMES_SEAT_HOME && managed?.root, !!adopt);
    localArtifacts.push(managed!.root);
  }
  try {
    // The probe can take time on a cold install. Do it before creating the control socket and keys.
    const version = assertHermesVersion();
    const effort = launchEffort(adopt);
    const skillsDir = process.env[SKILLS_DIR_ENV]?.trim();
    if (adopt) setupAdoptedProfile(home, { persona, guidance: config.guidance });
    else setupProfile(home, { model: process.env.HERMES_MODEL, persona, config, effort, skills: skillsDir ? [seatSkillLinks(skillsDir)] : [], durable: !!claim });
    const fork = prepareFork(home, adopt, request.resume, approved, request.sessionId !== undefined);
    claim?.publish();
    await startGateway(config, { home, adopt, managed, claim, windows, fork, version, continuing: request.sessionId !== undefined });
  } catch (error) {
    if (claim) {
      // The gateway handoff is synchronous. Any error reaching here occurred before spawn returned
      // a child; once it does, runUnixGateway owns cleanup and never throws back across the handoff.
      try { cleanHermesProfile(claim); claim.recordProcess(null); } finally { claim.release(); }
    }
    throw error;
  }
}

async function startGateway(config: AgentConfig, opts: {
  home: string; adopt?: string; managed?: { root: string; home: string }; claim?: ProfileClaim;
  windows?: WindowsHost; fork?: string; version: string; continuing: boolean;
}): Promise<void> {
  const { home, adopt, managed, claim, windows, fork, version, continuing } = opts;
  // Paths shared by the sidecar and the gateway child — set in our env so startSidecar reads
  // them, and forwarded verbatim to the child so the plugin connects to the same sockets/file.
  // A managed launch has already registered the control directory and material with its watcher.
  // A standalone launcher owns anything it creates here until the gateway drains.
  const suppliedControl = controlFromEnv();
  const control = suppliedControl ?? controlEndpoint(config.space, config.name, localArtifacts);
  const bridgeSock = bridgeSocketPath(control.path);
  const toolsFile = join(claim ? dirname(control.path) : home, "cotal-tools.json");
  // The sidecar and gateway both read the same private file. The gateway inherits the path, not
  // the key, though another process running as this user can still open the file deliberately.
  const inherited = process.env[LAUNCH_MATERIAL_ENV]?.trim();
  let material = inherited;
  if (!suppliedControl || !material) {
    material = writeLaunchMaterial({
      ...(inherited ? readLaunchMaterial(inherited) : {}),
      controlKey: control.token,
      controlVersion: control.version,
    });
    localArtifacts.push(dirname(material));
    if (inherited) discardLaunchMaterial(inherited);
  }
  process.env[LAUNCH_MATERIAL_ENV] = material;
  process.env.COTAL_CONTROL_SOCKET = control.path;
  process.env.COTAL_BRIDGE_SOCKET = bridgeSock;
  process.env.COTAL_TOOLS_FILE = toolsFile;
  const journal = eventPlaneArmed(config) ? createTurnJournal(claim ? dirname(control.path) : home) : undefined;
  if (journal) process.env.COTAL_HERMES_EVENTS = journal;
  if (continuing) delete process.env.COTAL_HERMES_PROMPT;

  // A managed gateway's temp files land inside the root a stop removes, not in the shared temp dir.
  const gatewayTmp = managed && join(managed.root, "tmp");
  if (gatewayTmp) mkdirSync(gatewayTmp, { recursive: true });
  if (claim) claim.recordProcess("starting");
  const sidecar = windows ? undefined : startSidecar(undefined, {
    managedProfile: !adopt, adoptedProfile: !!adopt, sessionId: claim?.sessionId, version,
    ...(claim && { onShutdown: () => { process.kill(process.pid, "SIGTERM"); } }),
  });
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HERMES_HOME: home,
    ...(gatewayTmp ? { TMPDIR: gatewayTmp } : {}),
    [LAUNCH_MATERIAL_ENV]: material,
    COTAL_CONTROL_SOCKET: control.path,
    COTAL_BRIDGE_SOCKET: bridgeSock,
    COTAL_TOOLS_FILE: toolsFile,
    COTAL_HERMES_VERSION: version,
    COTAL_HERMES_LIVE_SKILLS: hermesLiveSkills(version) ? "1" : "",
    // The adapter writes session metadata only on the profile this launch wrote (plugin/cotal/native.py).
    COTAL_HERMES_MANAGED: adopt ? "" : "1",
    COTAL_HERMES_ADOPTED: adopt ? "1" : "",
    // The adapter branches each new mesh chat from this fork (plugin/cotal/resume.py seed_chat).
    COTAL_HERMES_EXACT_PROFILE: continuing ? "1" : "",
    ...(fork ? { COTAL_HERMES_FORK_SESSION: fork } : {}),
  };
  if (claim) {
    delete childEnv.COTAL_HERMES_CONTINUE_SESSION;
    delete childEnv.COTAL_HERMES_REOPEN_SESSION;
  }

  log(`launching hermes gateway as ${peerLabel(config)} (HERMES_HOME=${home})`);
  if (windows) {
    await runWindowsLaunch(windows, childEnv, managed!.root, gatewayTmp, suppliedControl ? inherited : undefined);
    return;
  }
  runUnixGateway(childEnv, sidecar!, { managed, claim, home, journal, controlPath: control.path, material, inherited: !!(suppliedControl && inherited) });
}

function runUnixGateway(childEnv: NodeJS.ProcessEnv, sidecar: ReturnType<typeof startSidecar>, opts: {
  managed?: { root: string; home: string }; claim?: ProfileClaim; home: string; journal?: string; controlPath: string; material: string; inherited: boolean;
}): void {
  const { managed, claim, home, journal, controlPath, material, inherited } = opts;
  // Before the gateway starts: a stop that arrives while it is being started must not end this launcher and leave the gateway running.
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  if (claim) process.on("SIGHUP", () => void shutdown(0));
  // Keep the gateway in the runtime's PTY group so a forced stop reaches both processes.
  const child = spawnHermesGateway({ pkgDir: PKG_DIR, env: childEnv });
  const gatewayExit = new Promise<void>((done) => child.once("exit", () => done()));

  // Let the gateway drain after SIGTERM, kill its tree if it is still up, and wait for its exit.
  // Every graceful stop waits for this before it removes the managed root or its local artifacts:
  // removing either earlier would let a draining gateway write into a directory after it was deleted,
  // or dial a socket path whose directory is gone.
  const drainGateway = async (): Promise<void> => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      let timer: NodeJS.Timeout | undefined;
      const drained = await Promise.race([
        gatewayExit.then(() => true),
        new Promise<boolean>((done) => (timer = setTimeout(() => done(false), GATEWAY_DRAIN_MS))),
      ]);
      clearTimeout(timer);
      if (!drained) {
        log(`gateway still running ${GATEWAY_DRAIN_MS}ms after SIGTERM; killing it`);
        for (const pid of processTree(child.pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        }
        await gatewayExit;
      }
    }
  };

  let shuttingDown = false;
  let recordedParent: GatewayProcess | undefined;
  const shutdown = async (code: number, endedAlone = false): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const terminate = (): void => {
      try { child.kill("SIGTERM"); } catch { /* exit is checked below */ }
    };
    const drain = async (): Promise<void> => {
      // A gateway that never started leaves nothing to end.
      if (claim && child.pid === undefined) return;
      if (claim) {
        // In a checkout, tsx kills a launcher that does not pass the signal back before the process reads below.
        await new Promise((resolve) => setImmediate(resolve));
        if (!recordedParent || child.exitCode !== null || child.signalCode !== null) {
          terminate();
          throw new Error("the recorded gateway launcher was not available to check its descendants");
        }
        await drainProfileGateway(recordedParent, terminate);
      } else {
        terminate();
        await drainGateway();
      }
    };
    // A profile that holds a `--resume` fork is kept: a seat relaunched under the same name continues
    // that fork, and the record is what refuses a different session under that name.
    const forked = !claim && managed && existsSync(join(home, HERMES_FORK_RECORD)) ? managed : undefined;
    if (forked) log(`keeping the managed profile ${forked.root}: it holds this seat's --resume fork`);
    const disposable = claim || forked ? undefined : managed;
    const sidecarStopped = sidecar.stop().catch((error: unknown) => log(`could not close the sidecar: ${String(error)}`));
    const [drained] = await Promise.allSettled([drain()]);
    // Removal needs proof that the gateway is gone. Without it (the drain failed, say because `ps`
    // did), the gateway may still be running and using both directories, so they stay and the log
    // says where.
    if (drained.status === "rejected") {
      // A gateway that ended by itself has said why, and a failed start is reported with the last line of the terminal.
      // The profile keeps its process record, so the next start proves that nothing of this gateway still runs.
      if (claim && endedAlone) process.exit(1);
      const left = [dirname(controlPath), dirname(material), ...((claim ?? disposable) ? [managed!.root] : [])].join(", ");
      log(`could not prove the gateway exited (${String((drained.reason as Error).message).replace(/\s+/g, " ").trim()}), so ${left} is left on disk; remove it once the gateway has exited`);
      if (claim) process.exit(1);
      if (inherited) await gatewayExit;
      else process.exit(code);
    }
    if (claim) {
      try {
        cleanHermesProfile(claim);
        claim.recordProcess(null);
      } catch (error) {
        log(`could not clean up the Hermes profile: ${(error as Error).message}`);
        code = 1;
      }
    }
    await sidecarStopped;
    claim?.release();
    // The journal is this launch's alone; an adopted or forked profile outlives it.
    try {
      if (journal) rmSync(journal, { force: true });
    } catch (e) {
      log(`could not remove the turn journal ${journal}, so it is left on disk: ${(e as Error).message}`);
    }
    if (disposable) {
      try {
        rmSync(disposable.root, { recursive: true, force: true });
      } catch (e) {
        log(`could not remove the managed profile ${disposable.root}, so it is left on disk: ${(e as Error).message}`);
      }
    }
    try {
      discardLaunchArtifacts(localArtifacts);
    } catch (e) {
      log(`could not remove the local launch artifacts, so they are left on disk: ${(e as Error).message}`);
    }
    process.exit(code);
  };

  child.on("exit", (code) => void shutdown(code ?? 0, true));
  child.on("error", (e) => {
    log(`failed to launch hermes gateway: ${e.message} — is uv (and hermes-agent) available?`);
    void shutdown(1);
  });
  if (claim && child.pid !== undefined) {
    try {
      const entry = gatewayProcess(child.pid);
      claim.recordProcess(entry);
      recordedParent = entry;
    } catch (error) {
      log(`could not record the Hermes gateway process identity: ${(error as Error).message}`);
      void shutdown(1);
    }
  }
}

async function drainProfileGateway(parent: GatewayProcess, terminate: () => void): Promise<void> {
  // Snapshot before uv receives SIGTERM and can leave the gateway reparented.
  let children: ReturnType<typeof gatewayChildren>, before: Set<string>;
  try {
    before = terminalGroup(parent.group.pid);
    if (!gatewayParentAlive(parent)) throw new Error("the recorded gateway launcher could not be verified before reading its process tree");
    children = [parent, ...gatewayChildren(processTree(parent.pid).slice(1))];
    if (!gatewayParentAlive(parent)) throw new Error("the recorded gateway launcher exited while reading its process tree");
  } finally { terminate(); }
  // uv can still start the gateway after this read, and then exit before it. The gateway stays in the terminal's group.
  const gone = () => {
    try { return gatewayChildrenGone(children) && [...terminalGroup(parent.group.pid)].every((member) => before.has(member)); }
    catch { return false; }
  };
  const wait = async (ms: number) => {
    const deadline = performance.now() + ms;
    let ended = gone();
    for (; !ended && performance.now() < deadline; ended = gone())
      await new Promise((resolve) => setTimeout(resolve, 25));
    return ended;
  };
  if (await wait(GATEWAY_DRAIN_MS)) return;
  killGatewayChildren(children);
  if (!await wait(800)) throw new Error("the Hermes gateway process tree is still present");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((e) => {
    log(e instanceof LaunchRefused ? `refused: ${e.message}` : `fatal: ${(e as Error).stack ?? String(e)}`);
    try {
      discardLaunchArtifacts(localArtifacts);
    } catch (err) {
      log(`could not remove the local launch artifacts, so they are left on disk: ${(err as Error).message}`);
    }
    process.exit(1);
  });
}
