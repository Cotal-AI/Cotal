/**
 * Launch-env allow-list (no test runner).
 *
 * A spawned Hermes seat receives the OS allow-list, OPERATOR_ENV_KEEP, and this connector's
 * declared provider keys. Host-session markers and unrelated operator secrets stay out unless
 * named on spawn.env. Per-session COTAL_* never crosses from this process into the child.
 *
 * Run: pnpm --filter @cotal-ai/connector-hermes test
 */
import { strict as nodeAssert } from "node:assert";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONTROL_PROTOCOL_VERSION, controlCall, discardLaunchArtifacts, mintLifecycleUid, readLaunchMaterial, writeLaunchMaterial, type LaunchOpts } from "@cotal-ai/core";
import { hermesUvCommand, spawnHermesGateway } from "../src/binary.js";
import { hermesConnector } from "../src/extension.js";
import { bridgeToken, startBridgeServer } from "../src/bridge.js";
import { ADOPT_HOME_ENV, LaunchRefused, adoptedHome, assertHermesVersion, setupAdoptedProfile, setupProfile } from "../src/launch.js";
import { windowsHostFromPreload } from "../src/windows-gateway.js";
import { SKILL_VIEW_FORMAT } from "@cotal-ai/core/agent-selection";
import { briefing, DeltaJournal, type AgentConfig, type MeshAgent } from "@cotal-ai/connector-core";

/**
 * Count every assertion, so the terminal tally is derived from what actually ran.
 *
 * `bin/smoke/shard.mjs` refuses a suite whose output carries no cell-count sentinel, and refuses
 * a zero-cell run, because exit 0 having run nothing is the same false green as an empty chain.
 * This suite used to satisfy that with a hand-written `4 checks passed`, a literal that was
 * already wrong (it ran far more than four) and that silently stopped being printed when the
 * line was edited. Counting the calls means the number cannot drift from the work again.
 */
let cells = 0;
const assert: typeof nodeAssert = new Proxy(nodeAssert, {
  get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver);
    if (typeof value !== "function") return value;
    return (...args: unknown[]) => {
      cells += 1;
      return (value as (...a: unknown[]) => unknown).apply(target, args);
    };
  },
}) as typeof nodeAssert;

/**
 * The count is a FLOOR, not a decoration.
 *
 * A derived sentinel proves the suite RAN its assertions. It does not prove the suite still
 * CONTAINS them: delete one executed assertion and the tally quietly reads one lower and the shard
 * still passes. That is liveness, not coverage, and shipping it while it reads like a coverage
 * guarantee is the false-green shape this package keeps being bitten by. Pinning the floor turns a
 * smaller green into a red. Raise it deliberately when you add a cell; a drop means one vanished.
 */
const EXPECTED_CELLS = process.platform === "linux" ? 236 : process.platform === "darwin" ? 226 : 215;
const EXPECTED_WINDOWS_CELLS = 33;

if (process.platform === "win32") {
  await checkWindowsLaunch();
  if (cells !== EXPECTED_WINDOWS_CELLS) throw new Error(`expected ${EXPECTED_WINDOWS_CELLS} Windows checks, got ${cells}`);
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=0`);
  process.exit(0);
}

async function checkWindowsLaunch(): Promise<void> {
  // The packaged smoke receives the CLI preload and independently packed launcher as paths.
  const hostUrl = process.argv[2] ? pathToFileURL(process.argv[2]) : new URL("../../../implementations/cli/dist/lib/hermes-windows-preload.js", import.meta.url);
  assert.equal(windowsHostFromPreload(), undefined);
  await import(hostUrl.href);
  const host = windowsHostFromPreload();
  assert.ok(host, "the CLI preload supplies both native operations");
  const { listenOwnerPipe, startProcess } = host;
  const root = mkdtempSync(join(tmpdir(), "cotal-hermes-availability-"));
  const savedPath = process.env.PATH;
  const savedAdopt = process.env.COTAL_HERMES_ADOPT_HOME;
  const opts = { space: "smoke", name: "hermes", model: "smoke-model", events: false, validateOnly: true };
  const endpoint = { path: `\\\\.\\pipe\\cotal-hermes-smoke-${randomUUID()}`, token: randomUUID(), version: CONTROL_PROTOCOL_VERSION };
  let reached = 0;
  const agent = { on() {}, inboxPreview: () => [] } as unknown as MeshAgent;
  const config: AgentConfig = { space: "smoke", name: "hermes", servers: "", subscribe: [], allowSubscribe: [], allowPublish: [], kind: "agent", tls: false };
  const bridge = startBridgeServer(agent, config, endpoint.path, endpoint, { onSubscribe: () => { reached++; } }, listenOwnerPipe);
  const signed = { ...endpoint, token: bridgeToken(endpoint) };
  const limit = { timeoutMs: 2_000, maxReplyBytes: 16 };
  try {
    checkWindowsLauncherRefusal(root, hostUrl);
    const deltaPath = join(root, "deltas.jsonl");
    const deltaOptions = { path: deltaPath, createPrivateOnWindows: true, anchor: () => "", onWrite() {}, onError(error: Error) { throw error; } };
    DeltaJournal.open(deltaOptions).close();
    assert.equal(readFileSync(deltaPath, "utf8"), "");
    assert.throws(() => DeltaJournal.open(deltaOptions), { code: "EEXIST" });
    delete process.env.COTAL_HERMES_ADOPT_HOME;
    const log = join(root, "gateway.log");
    const child = startProcess(process.execPath, ["-e", "console.error('host-process-smoke'); process.exit(17)"], process.env, log);
    try { assert.equal(await child.exited, 17); } finally { await child.stop(); }
    assert.match(readFileSync(log, "utf8"), /host-process-smoke/);
    process.env.PATH = root;
    writeFileSync(join(root, "uv.cmd"), "");
    assert.equal(hermesConnector.launchUnavailable?.(), "Hermes on Windows needs uv.exe on PATH. Install uv before launching Hermes.");
    assert.equal(hermesConnector.supportsSessionContinuation, false);
    assert.equal(hermesConnector.supportsSessionReopen, false);
    assert.equal(hermesConnector.supportsSleep, false);
    assert.throws(() => hermesConnector.buildLaunch({ ...opts, reopenSession: `hcs1_${"a".repeat(24)}` }), /Windows|win32/);
    const managedRefusal = hermesConnector.launchUnavailable?.({ cwd: root, resume: "session" });
    assert.match(managedRefusal ?? "", /does not support detached or manager-attached launches/);
    assert.throws(() => hermesConnector.buildLaunch({ ...opts, cwd: root, resume: "session" }), { message: managedRefusal });
    writeFileSync(join(root, "uv.exe"), "");
    assert.deepEqual(hermesConnector.buildLaunch(opts), { command: "", args: [] });
    const launch = hermesConnector.buildLaunch({ ...opts, validateOnly: false });
    try {
      assert.equal(launch.env?.COTAL_HERMES_UV_BIN, join(root, "uv.exe"));
      assert.equal(launch.command, process.execPath);
      assert.match(launch.args[0] ?? "", /[\\/]dist[\\/]launch\.js$/);
    }
    finally { discardLaunchArtifacts(launch.artifacts); }
    assert.throws(() => hermesConnector.buildLaunch({ ...opts, resume: "session" }), /does not support session resume/);
    process.env.COTAL_HERMES_ADOPT_HOME = root;
    assert.throws(() => hermesConnector.buildLaunch(opts), /does not support adopted profiles/);
    assert.throws(() => listenOwnerPipe(endpoint.path, () => {}, () => {}), { code: "EADDRINUSE" });
    await assert.rejects(controlCall(endpoint, { t: "subscribe" }, limit));
    await assert.rejects(controlCall(signed, { t: "tool" }, limit));
    assert.equal(reached, 0);
    assert.equal(await controlCall(signed, { t: "subscribe" }, limit), "{}");
    assert.equal(reached, 1);
  } finally {
    await bridge.close();
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedAdopt === undefined) delete process.env.COTAL_HERMES_ADOPT_HOME;
    else process.env.COTAL_HERMES_ADOPT_HOME = savedAdopt;
    rmSync(root, { recursive: true, force: true });
  }
  await assert.rejects(controlCall(signed, { t: "subscribe" }, limit));
}

function checkWindowsLauncherRefusal(root: string, oldArg: URL): void {
  const launcher = process.argv[3] ?? fileURLToPath(new URL("../dist/launch.js", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:COTAL_|(?:NODE_OPTIONS|TMP|TEMP)$)/i.test(key)));
  const bare = { ...env, TMP: root, TEMP: root };
  const run = (args: string[], env: NodeJS.ProcessEnv) => spawnSync(process.execPath, args, { env, encoding: "utf8", timeout: 15_000 });
  const inert = run([launcher], bare);
  assert.equal(inert.status, 0, inert.stderr);
  assert.match(inert.stderr, /not a managed session/);
  const incompatible = `data:text/javascript,${encodeURIComponent('Object.defineProperty(globalThis, Symbol.for("cotal.hermes.windows-host.v1"), { value: {} })')}`;
  for (const args of [[launcher, fileURLToPath(oldArg)], ["--import", incompatible, launcher]]) {
    const refused = run(args, { ...bare, COTAL_NAME: "smoke-hermes-host" });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /needs its matching Cotal CLI\. Update Cotal and retry the foreground launch\./);
  }
  assert.deepEqual(readdirSync(root), [], "refused launches leave no material in the private temp directory");
}

/** The provider keys this connector declares. They must still arrive. */
const PROVIDER_KEYS = [
  "OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "NOUS_API_KEY",
  "OPENCODE_GO_API_KEY", "OPENCODE_ZEN_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "NOVITA_API_KEY",
  "DEEPSEEK_API_KEY", "GLM_API_KEY", "ZAI_API_KEY", "Z_AI_API_KEY", "KIMI_API_KEY",
  "KIMI_CODING_API_KEY", "KIMI_CN_API_KEY", "MINIMAX_API_KEY", "MINIMAX_CN_API_KEY",
  "DASHSCOPE_API_KEY", "ALIBABA_CODING_PLAN_API_KEY", "STEPFUN_API_KEY", "ARCEEAI_API_KEY",
  "GMI_API_KEY", "NVIDIA_API_KEY", "KILOCODE_API_KEY", "XIAOMI_API_KEY", "TOKENHUB_API_KEY",
  "OLLAMA_API_KEY", "AZURE_FOUNDRY_API_KEY",
] as const;

/** Host / VCS / cloud names this connector does not declare. None may cross on the default path. */
const FORMERLY_EXCLUDED = [
  "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN", "HF_TOKEN", "ANTHROPIC_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN", "GOOGLE_API_KEY", "LM_API_KEY", "QWEN_API_KEY",
] as const;

const HOST_MARKERS = [
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_ENTRYPOINT", "CLAUDECODE",
] as const;

/** One name from every per-session family a connector assigns conditionally. None may cross. */
const PER_SESSION = [
  "COTAL_CREDS", "COTAL_SERVERS", "COTAL_CONTROL_KEY",
  "COTAL_OWNER", "COTAL_ACTOR", "COTAL_SENTINEL_CREDS", "COTAL_BEARER_CMD",
  "COTAL_HERMES_UV_BIN", "COTAL_HERMES_RESUME_SOURCE",
  "COTAL_HERMES_DURABLE_PROFILE", "COTAL_HERMES_CONTINUE_SESSION", "COTAL_HERMES_REOPEN_SESSION",
  "COTAL_LIFECYCLE_UID", "COTAL_ID", "COTAL_ROLE", "COTAL_MODEL", "COTAL_VARIANT",
  "COTAL_AGENT_FILE", "COTAL_LINK", "COTAL_SUBSCRIBE", "COTAL_ALLOW_SUBSCRIBE",
  "COTAL_ALLOW_PUBLISH", "COTAL_CAPABILITIES", "COTAL_EVENTS", "COTAL_WORKSPACE_ROOT", "COTAL_SEAT_CWD",
  "COTAL_CHANNEL", "COTAL_CODEX_HOME", "COTAL_OPENCODE_PROMPT", "COTAL_TOKEN", "COTAL_BACKFILL_FLOOR",
] as const;

/** Machine-wide operator knobs that DO cross: no connector assigns them per spawn. */
const OPERATOR_KNOBS = ["COTAL_HOME", "COTAL_FEEDBACK_KEY", "COTAL_CODEX_BIN"] as const;

for (const k of [...PROVIDER_KEYS, ...FORMERLY_EXCLUDED, ...HOST_MARKERS]) process.env[k] = `smoke-${k}`;
for (const k of [...PER_SESSION, ...OPERATOR_KNOBS]) process.env[k] = `parent-${k}`;
process.env.SOME_UNRELATED_SECRET = "smoke-unrelated";
process.env.COTAL_CONTROL_SOCKET = "parent-control.sock";
process.env.COTAL_LAUNCH_MATERIAL = "parent-material.json";
process.env.COTAL_HERMES_SEAT_HOME = "parent-profile";
const owned: string[] = [];
process.once("exit", () => discardLaunchArtifacts(owned));
function buildLaunch(opts: LaunchOpts) {
  const spec = hermesConnector.buildLaunch({ events: false, ...opts });
  owned.push(...spec.artifacts ?? []);
  return spec;
}

// ── Default allow-list (no operator extras declared) ─────────────────────────────────────────────
const spec = buildLaunch({ space: "smoke", name: "hermes-1" });
const env = spec.env!;
if (process.platform === "linux") {
  const launch = { space: "smoke", name: "hermes-bound-fork", cwd: "/srv/smoke-root", resume: "20261202_040000_111111" };
  const approved = { cwd: launch.cwd, store: "a".repeat(64), revision: "b".repeat(64) };
  assert.throws(() => buildLaunch({ ...launch, resumeFromHandle: true }), /approved local directory, store and revision/);
  assert.throws(() => buildLaunch({ ...launch, resumeSource: approved }), /approved local directory, store and revision/);
  assert.throws(() => buildLaunch({ ...launch, cwd: "/srv/other", resumeFromHandle: true, resumeSource: approved }), /approved local directory, store and revision/);
  const bound = buildLaunch({ ...launch, resumeFromHandle: true, resumeSource: approved });
  const reference = bound.resumeRecordSource!;
  assert.match(reference, /^hfr1_[A-Za-z0-9_-]{24}$/);
  assert.deepEqual(JSON.parse(bound.env!.COTAL_HERMES_RESUME_SOURCE!), { ...approved, reference });
  assert.equal(buildLaunch(launch).env!.COTAL_HERMES_RESUME_SOURCE, undefined);
  const restored = buildLaunch({ ...launch, resume: reference });
  assert.equal(restored.env!.COTAL_HERMES_RESUME, reference);
  assert.equal(restored.env!.COTAL_HERMES_RESUME_HOME, undefined);
  assert.equal(restored.env!.COTAL_HERMES_RESUME_SOURCE, undefined);
  assert.throws(() => buildLaunch({ space: launch.space, name: launch.name, resume: reference }), /original local launch directory/);
}
assert.notEqual(env.COTAL_CONTROL_SOCKET, process.env.COTAL_CONTROL_SOCKET, "the child receives its own socket");
assert.notEqual(env.COTAL_LAUNCH_MATERIAL, process.env.COTAL_LAUNCH_MATERIAL, "the child receives its own carrier");
assert.ok(spec.artifacts?.includes(dirname(env.COTAL_CONTROL_SOCKET!)), "the socket directory is tracked");
assert.ok(spec.artifacts?.includes(dirname(env.COTAL_LAUNCH_MATERIAL!)), "the carrier directory is tracked");
assert.ok(spec.artifacts?.includes(dirname(dirname(env.COTAL_HERMES_SEAT_HOME!))), "the disposable profile is tracked");
assert.notEqual(env.COTAL_HERMES_SEAT_HOME, process.env.COTAL_HERMES_SEAT_HOME, "the child receives its own profile");
if (process.platform === "linux" || process.platform === "darwin") {
  const workspace = mkdtempSync(join(tmpdir(), "hermes-launch-env-"));
  const managed = { space: "smoke", name: "persistent", cwd: workspace, workspaceRoot: workspace, lifecycleUid: mintLifecycleUid(), model: "smoke" };
  const adopt = process.env.COTAL_HERMES_ADOPT_HOME;
  delete process.env.COTAL_HERMES_ADOPT_HOME;
  try {
    const durable = buildLaunch(managed);
    assert.equal(durable.env?.COTAL_HERMES_DURABLE_PROFILE, "1");
    assert.equal(durable.env?.COTAL_HERMES_SEAT_HOME, undefined);
    assert.match(durable.sessionStatePath!, /\/\.cotal\/hermes\/[^/]+\.session-[a-f0-9]{16}\.json$/);
    const once = buildLaunch({ ...managed, once: true });
    assert.equal(once.sessionStatePath, undefined);
    assert.ok(once.env?.COTAL_HERMES_SEAT_HOME);
    assert.throws(() => buildLaunch({ ...managed, reopenSession: `hcs1_${"a".repeat(24)}` }), /missing or unreadable/);
    process.env.COTAL_HERMES_ADOPT_HOME = workspace;
    assert.equal(hermesConnector.supportsSessionContinuation, false);
    assert.equal(hermesConnector.supportsSessionReopen, false);
    assert.equal(hermesConnector.supportsSleep, false);
    assert.throws(() => buildLaunch({ ...managed, continueSession: `hcs1_${"a".repeat(24)}` }), /COTAL_HERMES_ADOPT_HOME/);
    assert.deepEqual(readdirSync(workspace), [], "build and refused reopen leave the profile untouched");
  } finally {
    if (adopt === undefined) delete process.env.COTAL_HERMES_ADOPT_HOME;
    else process.env.COTAL_HERMES_ADOPT_HOME = adopt;
    rmSync(workspace, { recursive: true, force: true });
  }
}
assert.ok(readLaunchMaterial(env.COTAL_LAUNCH_MATERIAL!).controlKey, "the same carrier contains the control key");
assert.equal(hermesConnector.supportsReasoningEvents, true, "the connector takes reasoningEvents: its journal records the reasoning a provider returns");
assert.equal(readLaunchMaterial(env.COTAL_LAUNCH_MATERIAL!).reasoningEvents, undefined, "a launch that does not ask carries no reasoningEvents");
{
  const reasoned = buildLaunch({ space: "smoke", name: "hermes-reasoning", events: undefined, workspaceRoot: "/srv/smoke-root", reasoningEvents: true });
  assert.equal(readLaunchMaterial(reasoned.env!.COTAL_LAUNCH_MATERIAL!).reasoningEvents, true, "a launch that asks carries reasoningEvents to the seat");
}

for (const k of PROVIDER_KEYS)
  assert.equal(env[k], `smoke-${k}`, `${k} must reach the child: this connector declares it`);
for (const k of FORMERLY_EXCLUDED)
  assert.ok(!(k in env), `${k} must not reach the child: it is not on this connector's allow-list`);
assert.ok(!("SOME_UNRELATED_SECRET" in env), "an unrelated operator variable is withheld");
for (const k of HOST_MARKERS)
  assert.ok(!(k in env), `${k} leaked from this process into the child: a host-session marker must be withheld`);

for (const k of PER_SESSION)
  assert.ok(!(k in env), `${k} leaked from this process into the child: a per-session name must be reset, not inherited`);

assert.equal(env.COTAL_SPACE, "smoke", "the connector supplies this child's space");
assert.equal(env.COTAL_NAME, "hermes-1", "the connector supplies this child's name");
assert.ok(env.PATH !== undefined, "PATH is forwarded so the seat can still launch");

for (const k of OPERATOR_KNOBS)
  assert.equal(env[k], `parent-${k}`, `${k} is a machine-wide operator knob and must cross`);

// The event plane is armed unless the launch opts out, and its state needs the workspace root.
assert.equal(env.COTAL_EVENTS, undefined, "events: false leaves the event plane unarmed");
const armed = buildLaunch({ space: "smoke", name: "hermes-events", events: undefined, workspaceRoot: "/srv/smoke-root" }).env ?? {};
assert.equal(armed.COTAL_EVENTS, "1", "a launch that does not opt out arms the event plane");
assert.equal(armed.COTAL_WORKSPACE_ROOT, "/srv/smoke-root", "the event plane's write-ahead log lives under the workspace root");
assert.throws(() => hermesConnector.buildLaunch({ space: "smoke", name: "hermes-events" }), /workspace root/, "an armed launch without a workspace root is refused");

const placed = buildLaunch({ space: "smoke", name: "hermes-placed", workspaceRoot: "/srv/smoke-root", cwd: "/srv/checkout" }).env ?? {};
assert.equal(placed.COTAL_SEAT_CWD, "/srv/checkout", "the folder the seat starts in is forwarded");
assert.equal(armed.COTAL_SEAT_CWD, undefined, "and a launch without one names none");

// A floor request DOES forward, distinct from the per-session ambient reset asserted above.
const withFloor = buildLaunch({ space: "smoke", name: "hermes-1", backfillFloor: 42 }).env ?? {};
assert.equal(withFloor.COTAL_BACKFILL_FLOOR, "42", "a requested backfill floor is forwarded");

// ── Allow-list extras (the operator declared `spawn.env`) ─────────────────────────────────────────
const confined = buildLaunch({ space: "smoke", name: "hermes-2", envAllow: ["NOUS_API_KEY"] }).env ?? {};

assert.notEqual(confined.COTAL_LAUNCH_MATERIAL, process.env.COTAL_LAUNCH_MATERIAL, "containment does not reuse the parent carrier");
assert.equal(confined.NOUS_API_KEY, "smoke-NOUS_API_KEY", "a declared name is forwarded under containment");
assert.ok(!("GH_TOKEN" in confined), "an undeclared name is withheld under containment");
assert.ok(!("SOME_UNRELATED_SECRET" in confined), "containment means the OS allow-list plus the declared names, nothing else");
assert.ok(confined.PATH !== undefined, "the OS allow-list still carries what the child needs to run");
for (const k of PER_SESSION)
  assert.ok(!(k in confined), `${k} must be absent under containment too`);
for (const k of HOST_MARKERS)
  assert.ok(!(k in confined), `${k} must stay withheld when spawn.env names something else`);

// Opt-in: a persona / operator that names a host marker gets it. The default path never does.
const opted = buildLaunch({ space: "smoke", name: "hermes-4", envAllow: ["CLAUDE_CODE_CHILD_SESSION"] }).env ?? {};
assert.equal(opted.CLAUDE_CODE_CHILD_SESSION, "smoke-CLAUDE_CODE_CHILD_SESSION", "a host marker named on spawn.env is the explicit opt-in");
assert.ok(!("CLAUDECODE" in opted), "an unnamed host marker stays withheld even when a sibling is opted in");

// An empty array is a POLICY (the OS allow-list alone), not "unset". If this were read as unset the
// child would inherit everything, which is the one way the opt-in could silently fail open.
const bare = buildLaunch({ space: "smoke", name: "hermes-3", envAllow: [] }).env ?? {};
assert.notEqual(bare.COTAL_CONTROL_SOCKET, process.env.COTAL_CONTROL_SOCKET, "an empty allow-list does not reuse the parent socket");
assert.equal(bare.NOUS_API_KEY, "smoke-NOUS_API_KEY", "empty spawn.env does not drop connector-declared provider keys");
assert.ok(!("GH_TOKEN" in bare), "empty spawn.env still withholds undeclared names");
assert.ok(bare.PATH !== undefined, "an empty spawn.env still carries the OS allow-list");

assert.equal(buildLaunch({ space: "smoke", name: "hermes-1", prompt: "  greet the operator\n" }).env?.COTAL_HERMES_PROMPT, "greet the operator", "an initial prompt reaches the launcher, which submits it as the first turn");
assert.equal(env.COTAL_HERMES_PROMPT, undefined, "a launch without a prompt carries none");
assert.throws(
  () => buildLaunch({ space: "smoke", name: "hermes-1", prompt: "   " }),
  /empty initial prompt/,
  "an empty prompt would start no turn, so it refuses the launch",
);

const bootResolved = buildLaunch({
  space: "smoke",
  name: "hermes-boot-resolved",
  resolvedBinaries: { uv: "/manager/boot/uv" },
}).env ?? {};
assert.equal(bootResolved.COTAL_HERMES_UV_BIN, "/manager/boot/uv", "the exact manager-boot uv path reaches the launcher");
assert.equal(hermesUvCommand(bootResolved), "/manager/boot/uv", "the launcher executes the exact manager-boot uv path");

let spawned: { command: string; args: readonly string[]; env?: NodeJS.ProcessEnv } | undefined;
spawnHermesGateway({
  pkgDir: "/connector/hermes",
  env: bootResolved,
  spawnImpl: ((command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    spawned = { command, args, env: options.env };
    return {} as ChildProcess;
  }) as typeof import("node:child_process").spawn,
});
assert.deepEqual(
  spawned,
  {
    command: "/manager/boot/uv",
    args: ["run", "--project", "/connector/hermes", "hermes", "gateway", "run"],
    env: bootResolved,
  },
  "the gateway spawn executes the exact manager-boot uv path",
);

let inspected: { command: string; args: readonly string[] } | undefined;
assertHermesVersion({
  env: bootResolved,
  pkgDir: "/connector/hermes",
  execFileImpl: (command, args) => {
    inspected = { command, args };
    return "0.21.1\n";
  },
  logImpl: () => {},
});
assert.deepEqual(
  inspected,
  {
    command: "/manager/boot/uv",
    args: ["run", "--project", "/connector/hermes", "--quiet", "python", "-c", "from importlib.metadata import version; print(version('hermes-agent'))"],
  },
  "version inspection executes the exact manager-boot uv path",
);

// ── The supported hermes-agent range (#1531) ─────────────────────────────────────────────────────
// This guard used to be an equality test fed exactly one version, "0.16.7", by exactly one call.
// A suite that only ever supplies an accepted version cannot tell an equality test from a range
// test, so it stayed green on a tree that refused every hermes-agent an operator could install.
// Both ends of the range are asserted here, and so is the shape of the check: a REFUSE row for a
// version just outside each end, an ACCEPT row for the version just inside it.
const checkVersion = (raw: string): string =>
  assertHermesVersion({
    env: bootResolved,
    pkgDir: "/connector/hermes",
    execFileImpl: () => `${raw}\n`,
    logImpl: () => {},
  });

/** Versions inside the supported range: every one must be accepted. */
const SUPPORTED = ["0.18.0", "0.18.1", "0.18.2", "0.19.0", "0.19.1", "0.20.1", "0.21.0", "0.21.1", "0.21.2"] as const;
/** Below the floor: the gateway never passes is_reconnect on these lines. */
const BELOW_FLOOR = ["0.16.0", "0.16.7", "0.17.0"] as const;
/** At or above the ceiling: unverified contract, so refused rather than assumed. */
const ABOVE_CEILING = ["0.22.0", "0.23.0", "1.0.0"] as const;

for (const v of SUPPORTED)
  assert.doesNotThrow(() => checkVersion(v), `hermes-agent ${v} is inside the supported range and must launch`);

for (const v of BELOW_FLOOR)
  assert.throws(() => checkVersion(v), /below the 0\.18 floor/, `hermes-agent ${v} is under the floor and must be refused`);

for (const v of ABOVE_CEILING)
  assert.throws(() => checkVersion(v), /at or above the 0\.22 ceiling/, `hermes-agent ${v} is over the ceiling and must be refused`);

// 0.21.0 is the version this issue was filed about, and 0.19.0 is what PyPI actually resolves to
// today. Both are named individually so a future narrowing of the range fails on the two versions
// operators really run, not merely on an abstract boundary.
assert.doesNotThrow(() => checkVersion("0.21.0"), "the version from the report must launch");
assert.doesNotThrow(() => checkVersion("0.19.0"), "the version a plain pip/uv resolve installs must launch");

// A range test compared as STRINGS would place "0.9" above "0.18" and admit it. This is the row
// that tells the two implementations apart, and it is why the comparison is numeric.
assert.throws(() => checkVersion("0.9.0"), /below the 0\.18 floor/, "0.9 is below 0.18 numerically, whatever a string compare says");

// An unreadable version must be refused, not waved through: "could not tell" is the one answer a
// guard against unknown versions must never treat as a pass.
for (const junk of ["", "not-a-version", "0", "x.y.z"])
  assert.throws(() => checkVersion(junk), /could not read a major\.minor|below the 0\.18 floor/, `an unreadable version ${JSON.stringify(junk)} must be refused`);

// The accepted-version log line names the range, so an operator reading the launcher's output can
// see what was allowed rather than only that something passed.
let logged = "";
assertHermesVersion({
  env: bootResolved,
  pkgDir: "/connector/hermes",
  execFileImpl: () => "0.21.1\n",
  logImpl: (m) => {
    logged = m;
  },
});
assert.match(logged, /hermes-agent 0\.21\.1 \(supported range >=0\.18,<0\.22\)/, "the accept log names the version and the range");

// The TS guard and the resolver constraint are two halves of one pin: widening one alone leaves
// the other refusing what it resolves, which is what made option 2 in the report unworkable.
const pyproject = readFileSync(new URL("../pyproject.toml", import.meta.url), "utf8");
assert.match(pyproject, /^\s*"hermes-agent>=0\.18,<0\.22",\s*$/m, "pyproject.toml declares the same range the launcher enforces");

// ── Adopt an existing Hermes profile (#1531, second report) ──────────────────────────────────────
// The managed default writes a disposable profile so ~/.hermes is never touched. That serves a
// fresh seat and cannot serve an operator who wants their OWN Hermes, with its credentials and
// integrations, on the mesh. The opt-in must install this connector's plugin and change nothing
// else, because the managed path's config.yaml and SOUL.md writes would destroy a real profile.
assert.equal(adoptedHome({}), undefined, "no opt-in means the managed disposable profile");
assert.equal(adoptedHome({ [ADOPT_HOME_ENV]: "   " }), undefined, "a blank opt-in is not an opt-in");
assert.equal(adoptedHome({ [ADOPT_HOME_ENV]: "/srv/op/.hermes" }), "/srv/op/.hermes", "the opt-in names the profile to adopt");

const opAdopt = mkdtempSync(join(tmpdir(), "cotal-hermes-adopt-"));
assert.throws(
  () => setupAdoptedProfile(join(opAdopt, "no-such-profile"), {}),
  /does not exist/,
  "adopting a profile that is not there must fail loudly, not create one",
);

// An enabled profile: the plugin lands and nothing else is rewritten.
const OP_CONFIG = [
  "model: my-own-model",
  "approvals:",
  "  mode: prompt",
  "plugins:",
  "  enabled: [cotal, telegram]",
  "gateway:",
  "  platforms:",
  "    cotal:",
  "      enabled: true",
  "",
].join("\n");
const OP_SOUL = "I am the operator's own Hermes.\n";
writeFileSync(join(opAdopt, "config.yaml"), OP_CONFIG);
writeFileSync(join(opAdopt, "SOUL.md"), OP_SOUL);
setupAdoptedProfile(opAdopt, {});
assert.ok(existsSync(join(opAdopt, "plugins", "cotal", "adapter.py")), "the cotal plugin is installed into the adopted profile");
assert.equal(readFileSync(join(opAdopt, "config.yaml"), "utf8"), OP_CONFIG, "the operator's config.yaml is left exactly as it was");
assert.equal(readFileSync(join(opAdopt, "SOUL.md"), "utf8"), OP_SOUL, "the operator's SOUL.md is left exactly as it was");

// A persona cannot be honoured without overwriting SOUL.md, so it is refused rather than dropped.
assert.throws(
  () => setupAdoptedProfile(opAdopt, { persona: "be a helpful reviewer" }),
  /persona cannot be applied/,
  "a persona that would overwrite the operator's SOUL.md must refuse the launch",
);
assert.throws(() => setupAdoptedProfile(opAdopt, { guidance: "Ask Ada before you publish." }), /Operating Model or limits cannot be applied/, "standing guidance that would overwrite the operator's SOUL.md must refuse the launch");

// A profile that has not enabled the plugin is told what to add, and is NOT edited into shape.
const opBare = mkdtempSync(join(tmpdir(), "cotal-hermes-adopt-bare-"));
const BARE_CONFIG = "model: my-own-model\n";
writeFileSync(join(opBare, "config.yaml"), BARE_CONFIG);
assert.throws(
  () => setupAdoptedProfile(opBare, {}),
  /does not enable the cotal plugin and platform/,
  "an unenabled profile must be reported, not silently reconfigured",
);
assert.equal(readFileSync(join(opBare, "config.yaml"), "utf8"), BARE_CONFIG, "a refused adopt still leaves the operator's config untouched");

// The MANAGED profile is the default, and it cannot see ~/.hermes. With no model resolved it used to
// write no `model:` key at all, and hermes then chose a default of its own; a seat whose operator
// holds no key for that provider only found out mid-turn, from a provider refusal whose advice pointed
// at their own credentials. A launch with no model is refused, naming what sets one, and writes no
// profile at all, so nothing is left behind that a later spawn could take for a working one.
const mgdConfig = {
  name: "reviewer", role: "review", space: "smoke", servers: "nats://127.0.0.1:4222", kind: "agent" as const, tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};
const mgdNone = mkdtempSync(join(tmpdir(), "cotal-hermes-managed-none-"));
assert.throws(
  () => setupProfile(mgdNone, { model: undefined, config: mgdConfig }),
  /no model was resolved/,
  "a managed profile with no resolved model refuses the launch",
);
assert.throws(() => setupProfile(mgdNone, { model: undefined, config: mgdConfig }), new RegExp(ADOPT_HOME_ENV), "and names the variable that runs the gateway on the operator's own profile instead");
assert.equal(existsSync(mgdNone), true, "the probe's own directory is still there");
assert.equal(existsSync(join(mgdNone, "plugins")), false, "a refused launch installs no plugin, so nothing under the profile says a gateway was ever set up here");
assert.equal(existsSync(join(mgdNone, "config.yaml")), false, "and writes no config.yaml");
const mgdFresh = join(tmpdir(), `cotal-hermes-managed-fresh-${process.pid}`);
rmSync(mgdFresh, { recursive: true, force: true });
assert.throws(() => setupProfile(mgdFresh, { model: undefined, config: mgdConfig }), LaunchRefused, "the refusal is the connector's own class, so the launcher prints it as a diagnosis rather than a stack");
assert.equal(existsSync(mgdFresh), false, "a profile directory that did not exist before the refusal does not exist after it");

// The launcher's own COTAL_EVENTS, which the connector sets only for an armed plane, decides
// whether a profile streams; the leak cells above left a stand-in value there.
delete process.env.COTAL_EVENTS;
const mgdSet = mkdtempSync(join(tmpdir(), "cotal-hermes-managed-set-"));
setupProfile(mgdSet, { model: "vendor/some-model", config: mgdConfig });
assert.match(readFileSync(join(mgdSet, "config.yaml"), "utf8"), /^model: "vendor\/some-model"$/m, "a resolved model is written as a quoted scalar");
assert.match(readFileSync(join(mgdSet, "config.yaml"), "utf8"), /^gateway:\n  standalone: true\n  platforms:\n    cotal:\n      enabled: true$/m, "the profile runs a gateway of its own");
assert.match(readFileSync(join(mgdSet, "config.yaml"), "utf8"), /^display:\n  busy_ack_enabled: false\n  platforms:\n    cotal:\n      long_running_notifications: false$/m,
  "the profile turns off the gateway's notices that it is busy or still working, which would each reach a peer as a message");
assert.doesNotMatch(readFileSync(join(mgdSet, "config.yaml"), "utf8"), /^streaming:/m, "with no event plane to stream to, the profile leaves Hermes's streaming off");
// The gateway inherits the launcher's folder, but Hermes runs its terminal and file tools in
// `terminal.cwd` and gives a gateway with none set the home folder.
const seatFolder = mkdtempSync(join(tmpdir(), 'cotal-hermes-seat "folder"-'));
const mgdCwd = mkdtempSync(join(tmpdir(), "cotal-hermes-managed-cwd-"));
const smokeCwd = process.cwd();
process.chdir(seatFolder);
const seatCwd = process.cwd();
try {
  setupProfile(mgdCwd, { model: "vendor/some-model", config: mgdConfig });
} finally {
  process.chdir(smokeCwd);
}
assert.match(
  readFileSync(join(mgdCwd, "config.yaml"), "utf8"),
  new RegExp(`^terminal:\\n  cwd: ${JSON.stringify(seatCwd).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`, "m"),
  "the profile runs Hermes's terminal and file tools in the folder the seat was launched in",
);
rmSync(mgdCwd, { recursive: true, force: true });
rmSync(seatFolder, { recursive: true, force: true });
const mgdStream = mkdtempSync(join(tmpdir(), "cotal-hermes-managed-stream-"));
setupProfile(mgdStream, { model: "vendor/some-model", config: { ...mgdConfig, eventsRequired: true } });
assert.match(
  readFileSync(join(mgdStream, "config.yaml"), "utf8"),
  /^streaming:\n  enabled: true\n  transport: draft\n  cursor: ""\n  edit_interval: 0\.25$/m,
  "an armed event plane turns on Hermes's draft streaming, which hands the adapter a reply as the model writes it",
);
rmSync(mgdStream, { recursive: true, force: true });
const mgdPersona = mkdtempSync(join(tmpdir(), "cotal-hermes-managed-persona-"));
setupProfile(mgdPersona, { model: "vendor/some-model", persona: "I review changes.", config: mgdConfig });
const soul = readFileSync(join(mgdPersona, "SOUL.md"), "utf8");
assert.equal(soul, `I review changes.\n\n${briefing(mgdConfig, "hermes")}\n`, "a managed persona's SOUL.md is the persona followed by the shared briefing for Hermes");
setupProfile(mgdPersona, { model: "vendor/some-model", config: { ...mgdConfig, guidance: "Ask Ada before you publish." } });
assert.match(readFileSync(join(mgdPersona, "SOUL.md"), "utf8"), /^You are connected to the Cotal mesh[\s\S]*Ask Ada before you publish\.\n$/, "standing guidance reaches an agent without a persona");
setupProfile(mgdPersona, { model: "vendor/some-model", config: mgdConfig });
assert.equal(existsSync(join(mgdPersona, "SOUL.md")), false, "a kept profile whose persona and guidance were taken away does not start with the old ones");
writeFileSync(join(mgdPersona, "SOUL.md"), OP_SOUL);
setupProfile(mgdPersona, { model: "vendor/some-model", config: mgdConfig });
assert.equal(readFileSync(join(mgdPersona, "SOUL.md"), "utf8"), OP_SOUL, "a SOUL.md this connector did not write stays");
rmSync(mgdPersona, { recursive: true, force: true });
rmSync(mgdNone, { recursive: true, force: true });
rmSync(mgdSet, { recursive: true, force: true });

// The opt-in has to survive the launch env or the launcher never sees it: every other COTAL_* name
// is deliberately reset per session, and this one would be stripped with them.
process.env.COTAL_HERMES_ADOPT_HOME = "/srv/op/.hermes";
const adoptEnv = buildLaunch({ space: "smoke", name: "hermes-adopt" }).env ?? {};
assert.equal(adoptEnv.COTAL_HERMES_ADOPT_HOME, "/srv/op/.hermes", "the adopt-home opt-in reaches the launcher");
assert.throws(
  () => hermesConnector.buildLaunch({ space: "smoke", name: "hermes-adopt", validateOnly: true, skills: { view: { format: SKILL_VIEW_FORMAT, revision: 1, store: "/store", skills: [] }, guided: true } }),
  /Operating Model or limits/,
  "a check before the launch already refuses standing guidance for an adopted profile",
);
delete process.env.COTAL_HERMES_ADOPT_HOME;
const plainEnv = buildLaunch({ space: "smoke", name: "hermes-plain" }).env ?? {};
assert.ok(!("COTAL_HERMES_ADOPT_HOME" in plainEnv), "without the opt-in the child gets the managed default");

rmSync(opAdopt, { recursive: true, force: true });
rmSync(opBare, { recursive: true, force: true });

console.log(
  `hermes-agent range: ${SUPPORTED.length} supported versions accepted, ` +
    `${BELOW_FLOOR.length} below-floor and ${ABOVE_CEILING.length} above-ceiling versions refused, ` +
    "numeric-vs-string ordering held, unreadable versions refused, pyproject range matched",
);
console.log("adopt-home: plugin installed, operator config.yaml and SOUL.md untouched, unenabled profile refused, opt-in crosses the launch env");

console.log(
  `launch-env smoke: ${PROVIDER_KEYS.length} declared provider keys forwarded, ` +
    `${FORMERLY_EXCLUDED.length + HOST_MARKERS.length + 1} undeclared names withheld, ` +
    `${PER_SESSION.length} per-session names reset, ${OPERATOR_KNOBS.length} operator knobs crossed, both modes held`,
);

// ---- the launcher's stop: the control socket's directory goes only once the gateway is gone -----
// Drives the real launcher (src/launch.ts) with an adopted profile and a stand-in `uv` whose
// gateway ignores SIGTERM, so the stop has to kill its process tree, which needs `ps`. It runs for 30 s,
// twice as long as `stopRun` waits, so a gateway that is gone was ended by the stop.
const launcher = fileURLToPath(new URL("../src/launch.ts", import.meta.url));
const stopRoot = mkdtempSync(join(tmpdir(), "cotal-hermes-stop-"));
const bin = join(stopRoot, "bin");
const noPs = join(stopRoot, "no-ps");
const home = join(stopRoot, "home");
for (const d of [bin, noPs, home]) mkdirSync(d);
writeFileSync(
  join(bin, "uv"),
  "#!/bin/sh\ncase \"$*\" in\n  *\"python -c\"*) echo 0.19.0 ;;\n  *\"gateway run\"*) trap '' TERM; echo $$ > \"$FAKE_GW_PID\"; i=0; while [ $i -lt 120 ]; do sleep 0.25; i=$((i+1)); done ;;\n  *) exit 2 ;;\nesac\n",
  { mode: 0o755 },
);
// Stops the launcher as soon as its gateway runs, while the call that started the gateway has not returned yet.
const stopInSpawn = join(stopRoot, "stop-in-spawn.mjs");
writeFileSync(stopInSpawn, `import child from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { spawn } = child;
const started = () => { try { return readFileSync(process.env.FAKE_GW_PID, "utf8").trim() !== ""; } catch { return false; } };
child.spawn = (...args) => {
  const gateway = spawn(...args);
  while (!started()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  process.kill(process.pid, "SIGTERM");
  return gateway;
};
syncBuiltinESMExports();
`);
writeFileSync(join(noPs, "ps"), "#!/bin/sh\necho 'ps: unavailable' >&2\nexit 1\n", { mode: 0o755 });
writeFileSync(join(home, "config.yaml"), "plugins:\n  enabled: [cotal]\ngateway:\n  platforms:\n    cotal:\n      enabled: true\n");
writeFileSync(join(home, "SOUL.md"), OP_SOUL);
const guide = readFileSync(new URL("../../../docs/hermes-connector-reference.mdx", import.meta.url), "utf8");
const example = /`\.cotal\/agents\/([\w-]+\.md)`[^\n]*\n\n```markdown\n([\s\S]+?)\n```[\s\S]+?^cotal spawn --foreground --harness hermes --file \.cotal\/agents\/\1$/m.exec(guide);
if (!example) throw new Error("The Hermes guide must show the agent file selected by its adopted-profile launch");
const agentFile = join(stopRoot, example[1]);
writeFileSync(agentFile, `${example[2]}\n`);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (ok: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (ok()) return true;
  return ok();
};
/** Start the launcher, stop it with SIGTERM, and report what was left. */
const stopRun = async (label: string, opts: { psFails: boolean; holdBridge: boolean; agentFile?: string; inSpawn?: boolean }) => {
  // The launcher's own temp dir, kept short: the control socket's path has to fit in sun_path.
  const tmp = mkdtempSync(join(tmpdir(), "chs-"));
  const pidFile = join(tmp, "gateway.pid");
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  const material = writeLaunchMaterial({ servers: "nats://127.0.0.1:9" });
  if (outer === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = outer;
  const child = spawn(process.execPath, ["--import", "tsx", ...(opts.inSpawn ? ["--import", stopInSpawn] : []), launcher], {
    env: {
      PATH: opts.psFails ? `${noPs}:${process.env.PATH}` : (process.env.PATH ?? ""),
      HOME: process.env.HOME ?? "",
      TMPDIR: tmp,
      COTAL_NAME: label,
      COTAL_SPACE: "stop",
      COTAL_LAUNCH_MATERIAL: material,
      COTAL_HERMES_ADOPT_HOME: home,
      COTAL_HERMES_UV_BIN: join(bin, "uv"),
      COTAL_AGENT_FILE: opts.agentFile,
      FAKE_GW_PID: pidFile,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  const started = await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 15_000);
  const gateway = started ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
  const dir = readdirSync(tmp).filter((n) => n.startsWith("cotal-ctl-")).map((n) => join(tmp, n))[0] ?? "";
  let heldClosedWithDir: boolean | undefined;
  if (opts.holdBridge && dir) {
    await waitFor(() => existsSync(join(dir, "ctl.bridge.sock")), 5_000);
    const held = connect(join(dir, "ctl.bridge.sock"));
    held.on("error", () => {});
    held.once("close", () => (heldClosedWithDir = existsSync(dir)));
    await new Promise((r) => held.once("connect", r));
  }
  if (!opts.inSpawn) child.kill("SIGTERM");
  await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
  await new Promise((r) => setTimeout(r, 200));
  const report = { started, dirKept: dir !== "" && existsSync(dir), gatewayAlive: gateway > 0 && alive(gateway), heldClosedWithDir, stderr, dir };
  if (report.gatewayAlive) process.kill(gateway, "SIGKILL");
  rmSync(tmp, { recursive: true, force: true });
  return report;
};

const unproven = await stopRun("ps-fails", { psFails: true, holdBridge: false });
assert.ok(unproven.started && unproven.dir, `stop: the launcher started its gateway: ${unproven.stderr}`);
assert.ok(unproven.gatewayAlive, "stop: with `ps` failing, the gateway that ignores SIGTERM is still running after the launcher exits");
assert.ok(unproven.dirKept, `stop: a drain that cannot prove the gateway exited leaves the control socket's directory in place: ${unproven.stderr}`);
assert.ok(/could not prove the gateway exited/.test(unproven.stderr) && unproven.stderr.includes(unproven.dir), `stop: and the log names the directory it left: ${unproven.stderr}`);

const held = await stopRun("held-bridge", { psFails: false, holdBridge: true, agentFile });
assert.ok(held.started, `the guide's agent file starts the gateway on the adopted profile: ${held.stderr}`);
assert.equal(readFileSync(join(home, "SOUL.md"), "utf8"), OP_SOUL, "the guide's adopted launch preserves SOUL.md byte-for-byte");
assert.equal(held.heldClosedWithDir, true, `stop: the sidecar ends an accepted bridge connection before the directory goes: ${held.stderr}`);
assert.ok(!held.dirKept && !held.gatewayAlive, `stop: once the gateway's exit is proved, the directory is removed: ${held.stderr}`);
const early = await stopRun("stop-in-spawn", { psFails: false, holdBridge: false, inSpawn: true });
assert.ok(early.started && early.dir, `stop: the launcher started its gateway before the early stop: ${early.stderr}`);
assert.ok(!early.gatewayAlive, `stop: a stop that arrives while the gateway is being started still ends the gateway: ${early.stderr}`);
assert.ok(!early.dirKept, `stop: and then removes the control socket's directory: ${early.stderr}`);
rmSync(stopRoot, { recursive: true, force: true });
console.log("stop: the control socket's directory is kept without proof of the gateway's exit, and removed after it");
console.log("stop: a stop that arrives while the gateway is being started ends the gateway");

// Terminal sentinel, last line of output, with the count taken from the counting proxy above.
// Any assertion that threw would have aborted before this line, so reaching it means every
// counted cell passed.
// The floor runs LAST, so a suite that lost an assertion fails here even though every remaining
// assertion passed.
if (cells !== EXPECTED_CELLS) {
  console.error(
    `SUITE INCOMPLETE: expected ${EXPECTED_CELLS} assertions, ran ${cells}. ` +
      `A lower count means an assertion was deleted or skipped, which a derived tally alone would report as a smaller green.`,
  );
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=1`);
  process.exit(1);
}
console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=0`);
