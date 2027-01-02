/**
 * `cotal down <name>` is a service stop: it resolves a saved service definition in the selected
 * space (registry current mesh first, `--space` to name one) and never falls back to a component's
 * pidfile (docs/cli.mdx, `down`). A legacy web dashboard recorded in a mesh root's web.pid is
 * therefore refused as not found and left running, from any directory and with `--space`.
 *
 * Hermetic (no broker): COTAL_HOME and the temp root are sandboxed, meshes are recorded straight
 * into the registry, and the dashboard is a real SIGTERM-able child whose pid sits in the mesh
 * root's web.pid. The same public `down()` surface also proves both no-token manager policy branches
 * and pinned stale-record cleanup on a bare down of a stack `cotal up` recorded at its root. This
 * existing CI-selected suite remains the integration owner.
 * Run: pnpm smoke:down-target
 */
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { makeScratch } from "../../../bin/smoke/_scratch.js";
import {
  canonicalLocalProcessPath,
  defaultStartToken,
  MANAGER_PIDFILE,
  probeLiveness,
  type LocalProcess,
  writeIdentityPin,
} from "@cotal-ai/workspace";

// Isolate BOTH the machine-home AND the temp root. `findCotalRoot` walks to `/` with no boundary,
// so a `.cotal` above the temp base (observed: `/tmp/.cotal` on CI; a home-dir `.cotal` when the
// scratch sat under the monorepo) captures every "neutral" dir.
const scratch = makeScratch();
// SETUP TRANSACTION covering the WHOLE post-scratch window: the home mkdtemp and every dynamic
// import. An import failure here used to exit with the scratch on disk just as a failed mkdtemp did.
const cleanScratch = (e: unknown): never => {
  rmSync(scratch, { recursive: true, force: true });
  throw new Error(`fixture setup failed (scratch removed): ${(e as Error).message}`, { cause: e });
};
let home!: string;
let registry!: typeof import("@cotal-ai/core").registry;
let cacheLocalProcess!: typeof import("@cotal-ai/workspace").cacheLocalProcess;
let extensionLocalProcesses!: typeof import("@cotal-ai/workspace").extensionLocalProcesses;
let findCotalRoot!: typeof import("@cotal-ai/workspace").findCotalRoot;
let meshesForRoot!: typeof import("@cotal-ai/workspace").meshesForRoot;
let recordMesh!: typeof import("@cotal-ai/workspace").recordMesh;
let removeMesh!: typeof import("@cotal-ai/workspace").removeMesh;
let saveExtensionsManifest!: typeof import("@cotal-ai/workspace").saveExtensionsManifest;
let setCurrent!: typeof import("@cotal-ai/workspace").setCurrent;
let down!: typeof import("../src/commands/down.js").down;
let setInstalledExtensionsEnabled!: typeof import("../src/ext-loader.js").setInstalledExtensionsEnabled;
let stopLocalProcess!: typeof import("../src/lib/local-process-stop.js").stopLocalProcess;
let webProcess!: typeof import("../../web/src/web.js").webProcess;
let writeStackJournal!: typeof import("../src/lib/stack-journal.js").writeStackJournal;
let acquireStackOperationLock!: typeof import("../src/lib/stack-journal.js").acquireStackOperationLock;
let releaseMaintenanceLock!: typeof import("@cotal-ai/workspace").releaseMaintenanceLock;
let runOperation!: typeof import("@cotal-ai/workspace").runOperation;
try {
  home = mkdtempSync(join(scratch, "home-"));
  process.env.COTAL_HOME = home;
  ({ registry } = await import("@cotal-ai/core"));
  ({ cacheLocalProcess, extensionLocalProcesses, findCotalRoot, meshesForRoot, recordMesh, releaseMaintenanceLock, removeMesh, runOperation, saveExtensionsManifest, setCurrent } = await import("@cotal-ai/workspace"));
  ({ down } = await import("../src/commands/down.js"));
  ({ setInstalledExtensionsEnabled } = await import("../src/ext-loader.js"));
  ({ stopLocalProcess } = await import("../src/lib/local-process-stop.js"));
  ({ webProcess } = await import("../../web/src/web.js"));
  ({ acquireStackOperationLock, writeStackJournal } = await import("../src/lib/stack-journal.js"));
} catch (e) { cleanScratch(e); }

let pass = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  assert.ok(cond, `${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};

// Only ESRCH proves death. The previous two-state form mapped ANY other errno - EPERM, EIO,
// unknown - to "dead", which let cleanup skip a live child and then delete its pid evidence.
const alive = (pid: number): boolean => probeLiveness(pid) !== "dead";

// OWNERSHIP IS PUBLISHED AT THE SPAWN, not by a `return` that may never happen. Every child goes in
// here the instant it exists, so a throw between the spawn and the return still leaves `finally` a
// reference to something alive. The caller cannot own a resource whose creating function threw
// before returning; only the spawner can.
const spawnedChildren: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A registered mesh root with a live "dashboard" child recorded in its web.pid. */
function meshWithDashboard(label: string): { root: string; child: ChildProcess; pidPath: string } {
  const root = mkdtempSync(join(tmpdir(), `cotal-${label}-`));
  mkdirSync(join(root, ".cotal"), { recursive: true });
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000);"], { detached: true, stdio: "ignore" });
  spawnedChildren.push(child);   // <- before ANY fallible work below
  child.unref();
  // TRANSACTIONAL FROM THE SPAWN, because ownership cannot be published by a `return` that never
  // happens. Moving the call inside the caller's `try` was not enough: a throw between the spawn and
  // the return — the pidfile write — leaves the assignment undefined, so the caller's `finally` has
  // no record to clean and the child survives with PPID 1. Measured exactly that way: PID alive,
  // reparented, and its pid evidence gone.
  const pidPath = join(root, ".cotal", "web.pid");
  writeFileSync(pidPath, String(child.pid), { mode: 0o600 });
  // #969: the real `cotal web` pins its pidfile to the process start; the planted record must
  // match that shape or the identity gate correctly refuses it as a legacy record.
  writeFileSync(`${pidPath}.identity`, `${child.pid} ${defaultStartToken(child.pid ?? 0)}`, { mode: 0o600 });
  return { root, child, pidPath };
}

const run = (positionals: string[], values: Record<string, string | boolean> = {}) =>
  down({ values, positionals, raw: [] });

/** The refusal a call rejects with, or undefined when it resolves. */
async function rejection(call: Promise<unknown>): Promise<{ code?: string; message?: string; remedy?: string } | undefined> {
  try {
    await call;
    return undefined;
  } catch (error) {
    return error as { code?: string; message?: string; remedy?: string };
  }
}

/** Run owned stop fixtures with scripted consent by default. Explicit values retain refusal and
 *  preview coverage. Capture output, exit code and refusal from the root. */
async function bareDownIn(root: string, values: Record<string, string | boolean> = { yes: true }) {
  let out = "";
  const log = console.log, write = process.stdout.write, exitCode = process.exitCode, cwd = process.cwd();
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => { out += `${args.join(" ")}\n`; };
  process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    process.chdir(root);
    const error = await rejection(run([], values));
    return { out, exitCode: process.exitCode, error };
  } finally {
    console.log = log;
    process.stdout.write = write;
    process.exitCode = exitCode;
    process.chdir(cwd);
  }
}

/** The envelope a `--json` run printed, or undefined. */
function envelope(out: string): { outcome?: string; result?: { kind?: string }; warnings?: { code?: string; message?: string }[] } | undefined {
  try { return JSON.parse(out); } catch { return undefined; }
}

type LegacyManagerStop = {
  managerAlive: boolean;
  agentAlive: boolean;
  pidfilePreserved: boolean;
  pinPreserved?: boolean;
  managerDecision?: string;
  warning: string;
  output: string;
};

/** Drive the public bare-down manager branch with a live planted process record. */
async function stopPlantedManager(
  withAgents: boolean,
  pin: "legacy" | "match" | "mismatch",
  handler: "intent-aware" | "historical-destructive" = "intent-aware",
  target: "stack" | "manager" = "stack",
): Promise<LegacyManagerStop> {
  const root = mkdtempSync(join(tmpdir(), `cotal-${pin}-manager-${withAgents ? "reap" : "spare"}-`));
  mkdirSync(join(root, ".cotal"), { recursive: true });
  const agent = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{}, 1000);"],
    { stdio: "ignore" },
  );
  spawnedChildren.push(agent);
  assert.ok(agent.pid, "legacy manager fixture must have an agent pid");
  const managerProgram = [
    "import {writeFileSync} from 'node:fs';",
    "let stopping=false;",
    "process.on('SIGTERM',async()=>{",
    " if(stopping)return; stopping=true;",
    " try {",
    "  if(process.env.HISTORICAL_DESTRUCTIVE==='1'){process.kill(Number(process.env.AGENT_PID),'SIGTERM');setTimeout(()=>process.exit(0),100);return;}",
    "  const {consumeManagerShutdownIntent}=await import(process.env.WORKSPACE_ENTRY);",
    "  const decision=consumeManagerShutdownIntent({root:process.env.FIXTURE_ROOT,space:'main'});",
    "  writeFileSync(process.env.DECISION_PATH,JSON.stringify(decision));",
    "  if(decision.withAgents)process.kill(Number(process.env.AGENT_PID),'SIGTERM');",
    "  setTimeout(()=>process.exit(0),100);",
    " } catch(error) { writeFileSync(process.env.DECISION_PATH,String(error?.stack??error)); process.exit(2); }",
    "});",
    "process.stdout.write('ready\\n');",
    "setInterval(()=>{},1000);",
  ].join("");
  const decisionPath = join(root, "manager-decision.json");
  const workspaceEntry = new URL("../../../packages/workspace/dist/index.js", import.meta.url).href;
  const managerEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    FIXTURE_ROOT: root,
    AGENT_PID: String(agent.pid),
    DECISION_PATH: decisionPath,
    WORKSPACE_ENTRY: workspaceEntry,
    HISTORICAL_DESTRUCTIVE: handler === "historical-destructive" ? "1" : "0",
  };
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", managerProgram, "supervise"],
    { cwd: prevCwd, env: managerEnv, stdio: ["ignore", "pipe", "ignore"] },
  );
  spawnedChildren.push(child);
  assert.ok(child.pid, "legacy manager fixture must have a manager pid");
  // A slow start can still hold Node's default SIGTERM action when down signals, so no fixed delay
  // proves readiness; the manager prints its first line only once its handler is installed.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("legacy manager fixture never installed its SIGTERM handler")), 20_000);
    child.stdout!.once("data", () => { clearTimeout(timer); resolve(); });
  });
  const context = { root, space: "main" };
  const pidPath = canonicalLocalProcessPath(MANAGER_PIDFILE, context);
  writeFileSync(pidPath, String(child.pid), { mode: 0o600 });
  const pinPath = `${pidPath}.identity`;
  if (pin === "mismatch") writeFileSync(pinPath, `${child.pid} 1`, { mode: 0o600 });
  else if (pin === "match") writeIdentityPin(pidPath, child.pid);
  else writeIdentityPin(pidPath, child.pid, () => undefined); // Windows/ps-less host: honest no-pin shape

  // Bare down sweeps only a stack `cotal up` recorded at this root (docs/cli.mdx, `down`), so the root
  // is registered that way, on a closed loopback port no other registration names.
  if (target === "stack") recordMesh({ space: "main", server: "nats://127.0.0.1:1", root, mode: "open", origin: "up", ts: "2026-07-27T00:00:00.000Z" });

  let warning = "";
  let output = "";
  const originalError = console.error;
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  const cwd = process.cwd();
  try {
    process.exitCode = undefined;
    process.chdir(root);
    console.error = (...args: unknown[]) => { warning += `${args.join(" ")}\n`; };
    console.log = (...args: unknown[]) => { output += `${args.join(" ")}\n`; };
    try { await run(target === "manager" ? ["manager"] : [], { yes: true, ...(withAgents ? { "with-agents": true } : {}) }); }
    catch (error) { warning += `${(error as Error).message}\n`; }
  } finally {
    console.error = originalError;
    console.log = originalLog;
    process.chdir(cwd);
  }

  for (let i = 0; i < 100 && alive(child.pid); i++) await sleep(20);
  if (withAgents || handler === "historical-destructive")
    for (let i = 0; i < 100 && alive(agent.pid); i++) await sleep(20);

  const result = {
    managerAlive: alive(child.pid),
    agentAlive: alive(agent.pid),
    pidfilePreserved: existsSync(pidPath),
    pinPreserved: pin === "legacy" ? undefined : existsSync(pinPath),
    managerDecision: existsSync(decisionPath) ? readFileSync(decisionPath, "utf8") : undefined,
    warning,
    output,
  };
  process.exitCode = originalExitCode;
  if (result.managerAlive) {
    try { process.kill(child.pid, "SIGKILL"); } catch { /* raced to exit */ }
    for (let i = 0; i < 100 && alive(child.pid); i++) await sleep(20);
  }
  if (alive(agent.pid)) {
    try { process.kill(agent.pid, "SIGKILL"); } catch { /* raced to exit */ }
    for (let i = 0; i < 100 && alive(agent.pid); i++) await sleep(20);
  }
  for (const ownedChild of [child, agent]) {
    if (ownedChild.pid && !alive(ownedChild.pid)) {
      const owned = spawnedChildren.indexOf(ownedChild);
      if (owned !== -1) spawnedChildren.splice(owned, 1);
    }
  }
  removeMesh("main"); // a refused stop keeps the registration
  rmSync(root, { recursive: true, force: true });
  return result;
}

const entry = (space: string, root: string) =>
  ({ space, server: "nats://127.0.0.1:4222", root, mode: "open" as const, ts: "2026-07-27T00:00:00.000Z" });

const prevCwd = process.cwd();
// Declared here, CREATED inside the try. Spawning detached children before the try meant a throw in
// between — the second mkdtemp, the neutral dir, the second mesh — exited with them still running
// and no `finally` to reach them. An exit-time scratch sweep is NOT a fix for that: it deletes
// `.cotal/web.pid`, which is the only thing that could have identified the orphan, turning a
// recoverable leak into an anonymous one. Cleanup has to own the children, not just their directory.
let neutral: string | undefined;
let meshA: { root: string; child: ChildProcess; pidPath: string } | undefined;
let meshB: { root: string; child: ChildProcess; pidPath: string } | undefined;

try {
  neutral = mkdtempSync(join(tmpdir(), "cotal-neutral-")); // no .cotal up-tree (enforced by scratch)
  meshA = meshWithDashboard("meshA");
  meshB = meshWithDashboard("meshB");
  check("scratch has no .cotal ancestor", findCotalRoot(neutral) === neutral, findCotalRoot(neutral));

  // The installed path never imports package code: the descriptor rides the extensions manifest as
  // JSON. The cache must carry the web descriptor through a full serialize/parse round trip.
  const cached = extensionLocalProcesses({
    pkg: "@cotal-ai/web", version: "0.0.0", spec: "@cotal-ai/web", commands: [],
    ...JSON.parse(JSON.stringify({ localProcesses: [cacheLocalProcess(webProcess)] })),
  });
  check("manifest cache round-trips the web descriptor", cached.length === 1 && cached[0].name === webProcess.name && cached[0].pidFile === webProcess.pidFile);
  registry.register(webProcess);
  const managerProcess: LocalProcess = { kind: "local-process", name: "manager", label: "manager", pidFile: MANAGER_PIDFILE, order: 10 };
  registry.register(managerProcess);
  const fixtured: LocalProcess = { kind: "local-process", name: "fixtured", label: "fixture daemon", pidFile: "fixture.pid" };
  registry.register(fixtured);
  const natsProcess: LocalProcess = { kind: "local-process", name: "nats", label: "nats-server", pidFile: "nats.pid", order: 100, stopLast: true, clearsMesh: true };
  registry.register(natsProcess);

  process.chdir(neutral);

  for (const [flag, selector] of [["file", "manifest with --file <cotal.yaml>"], ["run", "deployment with --run <id>"]] as const) {
    for (const preview of [true, false]) {
      const refusal = await rejection(run([], { [flag]: "  ", ...(preview ? { "dry-run": true } : {}) }));
      check(`a blank --${flag} keeps the deployment selector in ${preview ? "preview" : "teardown"} advice`,
        refusal?.code === "USAGE_INVALID" && refusal.remedy === `name a ${selector}${preview ? "; keep --dry-run to preview it" : ""}`, refusal);
    }
  }
  const ledgerSelectors: Record<string, string>[] = [{ file: "plan with spaces.yaml" }, { run: "run01" }, { file: "plan with spaces.yaml", run: "run01" }];
  for (const selectors of ledgerSelectors) for (const format of ["json", "plain"]) {
    const refusal = await rejection(run([], { ...selectors, "dry-run": true, [format]: true }));
    check(`a ${format} ledger preview by ${Object.keys(selectors).join(" and ")} keeps the original preview`,
      refusal?.code === "UNSUPPORTED" && refusal.remedy === `omit --${format} from the original command; keep --dry-run and the same deployment selection`, refusal);
    const apply = await rejection(run([], { ...selectors, [format]: true }));
    check(`a ${format} ledger teardown by ${Object.keys(selectors).join(" and ")} keeps the deployment selection`,
      apply?.code === "UNSUPPORTED" && apply.remedy === `omit --${format} from the original command; keep the same deployment selection`, apply);
  }

  // No meshes recorded anywhere → `down web` has no space to look in. The target resolves before
  // any saved-definition lookup, so it refuses as not found and says how to name a space.
  const noMesh = await rejection(run(["web"]));
  check("no meshes: `down web` refuses TARGET_NOT_FOUND, naming no mesh to look in",
    noMesh?.code === "TARGET_NOT_FOUND" && /no space is selected, and this folder is not a space's project/.test(noMesh.message ?? "") && !/no saved service definition/.test(noMesh.message ?? "") &&
      /name a prepared or registered space with `--space <name>`/.test(noMesh.remedy ?? ""),
    noMesh && { code: noMesh.code, message: noMesh.message, remedy: noMesh.remedy });

  // Current mesh set → `down web` from an unrelated directory looks in THAT mesh's saved services.
  // The legacy dashboard in its root is not one, so nothing is signalled and its record stays.
  recordMesh(entry("teamA", meshA.root));
  recordMesh(entry("teamB", meshB.root));
  setCurrent("teamA");
  const current = await rejection(run(["web"]));
  await sleep(200); // a SIGTERM sent before the refusal would have ended the child by now
  check("current mesh: `down web` refuses TARGET_NOT_FOUND and names the web extension and its start",
    current?.code === "TARGET_NOT_FOUND" && current.remedy?.includes("cotal ext add @cotal-ai/web") === true && current.remedy.includes("cotal service start web"), current && { message: current.message, remedy: current.remedy });
  check("current mesh: the legacy dashboard is not signalled and keeps its web.pid", alive(meshA.child.pid!) && existsSync(meshA.pidPath));
  check("current mesh: the OTHER mesh's dashboard is untouched", alive(meshB.child.pid!) && existsSync(meshB.pidPath));

  // `--space` names the space explicitly, exactly like `cotal web --space`.
  const named = await rejection(run(["web"], { space: "teamB" }));
  await sleep(200);
  check("--space: `down web --space teamB` refuses TARGET_NOT_FOUND in that space", named?.code === "TARGET_NOT_FOUND", named?.message);
  check("--space: teamB's legacy dashboard is not signalled and keeps its web.pid", alive(meshB.child.pid!) && existsSync(meshB.pidPath));

  // Guardrails: a registered local-process name is not a saved service either, and --space never
  // applies to bare `down`.
  const component = await rejection(run(["fixtured"], { space: "teamA" }));
  check("a local-process component name with --space refuses TARGET_NOT_FOUND",
    component?.code === "TARGET_NOT_FOUND" && /no saved service definition resolves this name/.test(component.message ?? ""), component?.message);
  // teamA's stack is recorded at meshA's root, not here: the stop and its preview refuse alike and
  // name that folder.
  const bareSpace = await rejection(run([], { space: "teamA" }));
  check("--space without components, for a space recorded elsewhere, refuses TARGET_NOT_FOUND naming its folder and the service stop",
    bareSpace?.code === "TARGET_NOT_FOUND" && (bareSpace.message ?? "").includes(`recorded at ${meshA.root}, not at this folder's root`) &&
      (bareSpace.remedy ?? "").includes(`run \`cotal down\` in ${meshA.root}`) && /`cotal service stop <service-name> --space teamA`/.test(bareSpace.remedy ?? ""),
    bareSpace && { code: bareSpace.code, message: bareSpace.message, remedy: bareSpace.remedy });
  const previewSpace = await rejection(run([], { space: "teamA", "dry-run": true, json: true }));
  const previewRoot = meshA.root;
  check("...and its JSON preview names only a JSON preview to run there",
    previewSpace?.code === "TARGET_NOT_FOUND" && previewSpace.message === bareSpace?.message && ["cotal", "pnpm cotal"].some(cli => previewSpace.remedy === `run \`${cli} down --dry-run --json\` from ${previewRoot}`),
    previewSpace && { code: previewSpace.code, message: previewSpace.message, remedy: previewSpace.remedy });
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(meshA.root, 0o000);
    try {
      const inaccessible = await rejection(run([], { space: "teamA", yes: true }));
      check("an inaccessible retained root advises restoring access instead of changing folders",
        inaccessible?.code === "PERMISSION_DENIED" && inaccessible.message?.includes(`${meshA.root} could not be accessed`) === true &&
        inaccessible.remedy === "restore access to the original project folder, then try again", inaccessible);
    } finally { chmodSync(meshA.root, 0o700); }
  }
  recordMesh({ ...entry("remote", meshB.root), origin: "manual" });
  for (const preview of [false, true]) {
    const remote = await rejection(run([], { space: "remote", ...(preview ? { "dry-run": true, plain: true } : { yes: true }) }));
    check(`a connection in another folder does not supply the hosting project for a ${preview ? "preview" : "stop"}`,
      remote?.code === "TARGET_NOT_FOUND" && remote.message?.includes(`connection to space "remote" is registered at ${meshB.root}`) === true &&
        ["cotal", "pnpm cotal"].some(cli => remote.remedy === `run \`${cli} down ${preview ? "--dry-run --plain" : "--yes"}\` in the project that started the stack`), remote);
  }
  removeMesh("remote");
  const unknown = await rejection(run(["web"], { space: "nosuch" }));
  check("--space with an unknown space refuses TARGET_NOT_FOUND",
    unknown?.code === "TARGET_NOT_FOUND" && /no space named "nosuch" is registered here/.test(unknown.message ?? ""), unknown?.message);

  await assert.rejects(
    run([], { "preserve-state": true, "with-agents": true }),
    /--preserve-state cannot be combined with --with-agents/,
  );
  check("--preserve-state with --with-agents is refused", true);
  const namedAgents = await rejection(run(["web"], { "with-agents": true }));
  check("--with-agents with a component is refused and points at the service stop",
    namedAgents?.code === "USAGE_INVALID" && /named down does not accept --with-agents/.test(namedAgents.message ?? "") &&
      /cotal service stop <manager-name> --instance <full-id> --with-agents/.test(namedAgents.remedy ?? ""),
    namedAgents?.message);
  const previewAgents = await rejection(run(["manager"], { "with-agents": true, "dry-run": true, space: "teamA", json: true }));
  check("a named agent-stop preview keeps the dry run and its scope in the service retry",
    previewAgents?.code === "USAGE_INVALID" && previewAgents.remedy?.includes("replace `down` with `service stop` in the original command, keeping --dry-run, --with-agents and the same selection and output options") === true, previewAgents);
  await assert.rejects(run([], { "with-agents": true, file: "cotal.yaml" }), /--with-agents is bare-whole-stack only/);
  check("--with-agents with --file is refused", true);
  await assert.rejects(run([], { "with-agents": true, run: "abc" }), /--with-agents is bare-whole-stack only/);
  check("--with-agents with --run is refused", true);
  await assert.rejects(run([], { "with-agents": true, space: "teamA" }), /--with-agents is bare-whole-stack only/);
  check("--with-agents with --space is refused", true);
  for (const [flag, value] of [["with-agents", true], ["preserve-state", true], ["dry-run", true], ["file", "cotal.yaml"], ["run", "abc"], ["abandon-stop", "abc"]] as const) {
    const both = await rejection(run([], { "keep-agents": true, yes: true, [flag]: value }));
    check(`--keep-agents with --${flag} is refused before anything stops`, both?.code === "USAGE_INVALID" && both.message?.includes(`it takes no --${flag}; nothing was stopped`) === true, both);
  }
  const keptNamed = await rejection(run(["web"], { "keep-agents": true }));
  check("--keep-agents with a service name is refused", keptNamed?.code === "USAGE_INVALID" && keptNamed.message?.includes("it takes no service name; nothing was stopped") === true, keptNamed);

  // Pre-pin managers remain common on upgraded operator boxes. The shared identity seam already
  // emits its reduced-guarantee warning. Both policy branches must still reach SIGTERM and remove
  // the proven-dead pidfile: bare down warns that sparing cannot be verified, while --with-agents
  // does not require an impossible identity-bound intent from a manager launched before pinning.
  const legacyBare = await stopPlantedManager(false, "legacy");
  const legacyWithAgents = await stopPlantedManager(true, "legacy");
  const historicalBare = await stopPlantedManager(false, "legacy", "historical-destructive");
  check(
    "a legacy unpinned manager reaches SIGTERM on bare down and its pidfile is removed",
    !legacyBare.managerAlive && legacyBare.agentAlive && !legacyBare.pidfilePreserved &&
      /predates process identity pinning/.test(legacyBare.warning) &&
      /could not verify that this legacy manager can spare/.test(legacyBare.warning),
    legacyBare,
  );
  check(
    "a legacy unpinned manager reaches SIGTERM on --with-agents and its pidfile is removed",
    !legacyWithAgents.managerAlive && !legacyWithAgents.agentAlive && !legacyWithAgents.pidfilePreserved &&
      /predates process identity pinning/.test(legacyWithAgents.warning) &&
      /"withAgents":true/.test(legacyWithAgents.managerDecision ?? "") &&
      !/manager version could not be verified/.test(legacyWithAgents.output),
    legacyWithAgents,
  );
  check(
    "bare down never reports a historical destructive manager's reaped agent as spared",
    !historicalBare.managerAlive && !historicalBare.agentAlive && !historicalBare.pidfilePreserved &&
      /manager version could not be verified; an older destructive SIGTERM handler may have reaped managed agents/.test(historicalBare.output) &&
      !/left \d+ managed agents?/.test(historicalBare.output) &&
      !/agents will still be spared/.test(`${historicalBare.warning}\n${historicalBare.output}`),
    historicalBare,
  );
  const pinnedNoCapability = await stopPlantedManager(false, "match");
  check(
    "a pinned manager without a capability prints the legacy-safe route and is not signalled",
    pinnedNoCapability.managerAlive && pinnedNoCapability.agentAlive && pinnedNoCapability.pidfilePreserved &&
      pinnedNoCapability.pinPreserved === true &&
      /cannot tell whether the manager predates spare-capability reporting or reported that it cannot detach agents/.test(pinnedNoCapability.warning) &&
      /stop its managed agents explicitly, then run `cotal down --with-agents` from this mesh root/.test(pinnedNoCapability.warning) &&
      /older manager may not honor its agent-reap request/.test(pinnedNoCapability.warning) &&
      !/use --with-agents or stop the agents explicitly/.test(pinnedNoCapability.warning),
    pinnedNoCapability,
  );
  const mismatched = await stopPlantedManager(false, "mismatch");
  check(
    "a reused manager pid clears both stale records without signalling the unrelated process",
    mismatched.managerAlive && mismatched.agentAlive && !mismatched.pidfilePreserved && mismatched.pinPreserved === false &&
      /was reused by another process/.test(mismatched.warning) && !mismatched.warning.includes("\\u000a"),
    mismatched,
  );
  // `down manager` is a named down, so a service stop: the planted manager is not a saved definition,
  // and it is neither signalled nor stripped of its records.
  const namedManager = await stopPlantedManager(false, "match", "intent-aware", "manager");
  check(
    "a named down of the manager refuses TARGET_NOT_FOUND and leaves it running with its records",
    namedManager.managerAlive && namedManager.agentAlive && namedManager.pidfilePreserved && namedManager.pinPreserved === true &&
      /no saved service definition resolves this name/.test(namedManager.warning),
    namedManager,
  );

  // An empty manager pidfile records no pid, so nothing is signalled and no manager could have reaped
  // its agents. Bare down clears the husk and must not print the legacy spare warning (#3553).
  const huskRoot = mkdtempSync(join(tmpdir(), "cotal-empty-manager-pidfile-"));
  mkdirSync(join(huskRoot, ".cotal"), { recursive: true });
  const huskPidPath = canonicalLocalProcessPath(MANAGER_PIDFILE, { root: huskRoot, space: "main" });
  writeFileSync(huskPidPath, "", { mode: 0o600 });
  recordMesh({ space: "main", server: "nats://127.0.0.1:1", root: huskRoot, mode: "open", origin: "up", ts: "2026-07-27T00:00:00.000Z" });
  const keptAlone = (await bareDownIn(huskRoot, { "keep-agents": true, yes: true })).error;
  check("--keep-agents without a running agent host refuses and stops nothing",
    keptAlone?.code === "LIFECYCLE_BLOCKED" && /needs the stack's running agent host, and none was found; nothing was stopped/.test(keptAlone.message ?? "") && existsSync(huskPidPath), keptAlone);
  const husk = await bareDownIn(huskRoot);
  check(
    "bare down over an empty manager pidfile clears it without the legacy spare warning",
    husk.error === undefined && !husk.exitCode && /manager had an empty pidfile/.test(husk.out) &&
      !/manager version could not be verified/.test(husk.out) && !existsSync(huskPidPath),
    husk,
  );
  rmSync(huskRoot, { recursive: true, force: true });

  // A pinned record can become ESRCH-dead before the manager policy hook runs. That path performs
  // no signal and therefore needs neither spare capability nor destructive intent. It must clear the
  // stale pid + identity pair without invoking the hook.
  const deadChild = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  spawnedChildren.push(deadChild);
  await new Promise<void>((resolve) => deadChild.once("exit", () => resolve()));
  const deadRoot = mkdtempSync(join(tmpdir(), "cotal-dead-manager-record-"));
  mkdirSync(join(deadRoot, ".cotal"), { recursive: true });
  const deadPidPath = join(deadRoot, ".cotal", "manager.pid");
  writeFileSync(deadPidPath, String(deadChild.pid), { mode: 0o600 });
  writeFileSync(`${deadPidPath}.identity`, `${deadChild.pid} dead-token`, { mode: 0o600 });
  let hookCalled = false;
  await stopLocalProcess(
    { kind: "local-process", name: "manager", label: "manager", pidFile: "manager.pid" },
    { root: deadRoot, space: "main" },
    { beforeSignal: () => { hookCalled = true; throw new Error("dead records must not reach beforeSignal"); } },
  );
  check("a dead pinned manager record bypasses the pre-signal policy hook", !hookCalled);
  check("a dead pinned manager record clears both pid and identity files", !existsSync(deadPidPath) && !existsSync(`${deadPidPath}.identity`));
  const changed = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  spawnedChildren.push(changed);
  const changedPid = changed.pid!;
  writeFileSync(deadPidPath, String(changedPid), { mode: 0o600 });
  writeIdentityPin(deadPidPath, changedPid);
  await assert.rejects(stopLocalProcess(
    { kind: "local-process", name: "fixture", label: "fixture", pidFile: "manager.pid" },
    { root: deadRoot, space: "main" },
    { beforeSignal: () => { writeFileSync(`${deadPidPath}.identity`, `${changedPid} replacement-pin`, { mode: 0o600 }); } },
  ), /changed during shutdown/);
  check("a change to the pin after stop authorization preserves the record and sends no signal",
    alive(changedPid) && readFileSync(deadPidPath, "utf8") === String(changedPid) && readFileSync(`${deadPidPath}.identity`, "utf8") === `${changedPid} replacement-pin`);
  changed.kill("SIGKILL");
  rmSync(deadRoot, { recursive: true, force: true });

  // A broker with no nats.pid was not started by this stack. When the folder's registered broker
  // answers, bare down must name that and refuse to stop it, not claim nothing is running. The
  // registration is `up`'s, because bare down sweeps only a stack `cotal up` recorded at its root.
  const unownedRoot = mkdtempSync(join(scratch, "unowned-broker-"));
  mkdirSync(join(unownedRoot, ".cotal"), { recursive: true });
  const unownedPort = await new Promise<number>((resolve, reject) => {
    const probe = spawn(process.execPath, ["-e", "const n=require('net').createServer();n.listen(0,'127.0.0.1',()=>{process.stdout.write(String(n.address().port));n.close(()=>process.exit(0))})"], { stdio: ["ignore", "pipe", "ignore"] });
    spawnedChildren.push(probe);
    let out = "";
    probe.stdout?.on("data", (chunk) => { out += chunk; });
    probe.once("exit", (code) => code === 0 ? resolve(Number(out)) : reject(new Error(`free port probe exited ${code}`)));
  });
  const unownedStore = join(unownedRoot, "store");
  mkdirSync(unownedStore, { recursive: true });
  // SMOKE_BROKER_UNADOPTED_OK: this cell proves down will not stop a broker it does not own.
  // Adopting the smoke reaper would make the process one this suite started on purpose, which is the
  // opposite of the operator situation. The finally block kills this child by the handle it holds.
  const unownedBroker = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(unownedPort), "-js", "-sd", unownedStore], { stdio: "ignore" });
  spawnedChildren.push(unownedBroker);
  unownedBroker.unref();
  assert.ok(unownedBroker.pid, "unowned broker fixture must have a pid");
  for (let i = 0; i < 50; i++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const net = spawn(process.execPath, ["-e", `const n=require('net');const s=n.connect(Number(process.argv[1]),'127.0.0.1',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1))`, String(unownedPort)], { stdio: "ignore" });
        spawnedChildren.push(net);
        net.once("exit", (code) => code === 0 ? resolve() : reject(new Error("not yet")));
      });
      break;
    } catch { await sleep(100); }
  }
  recordMesh({ space: "unowned", server: `nats://127.0.0.1:${unownedPort}`, root: unownedRoot, mode: "open", origin: "up", ts: "2026-07-27T00:00:00.000Z" });
  process.chdir(unownedRoot);
  let unownedErr = "";
  const unownedExit = process.exit;
  const unownedError = console.error;
  let unownedCode: number | undefined;
  try {
    console.error = (...args: unknown[]) => { unownedErr += `${args.join(" ")}\n`; };
    process.exit = ((code?: number) => { unownedCode = code ?? 0; throw new Error(`exit ${unownedCode}`); }) as typeof process.exit;
    try { await run([], { yes: true }); } catch (error) {
      if (!String((error as Error).message).startsWith("exit ")) throw error;
    }
  } finally {
    console.error = unownedError;
    process.exit = unownedExit;
    process.chdir(neutral);
  }
  check(
    "a live unowned broker is named and not stopped",
    unownedCode === 1 &&
      unownedErr.includes(`Broker for "unowned" is running at nats://127.0.0.1:${unownedPort}`) &&
      unownedErr.includes("no pidfile records it") &&
      unownedErr.includes("will not stop a process it did not start") &&
      unownedErr.includes("cotal meshes rm unowned") &&
      !/Nothing running for the local stack/.test(unownedErr) &&
      alive(unownedBroker.pid),
    { unownedCode, unownedErr, alive: alive(unownedBroker.pid) },
  );
  try { process.kill(unownedBroker.pid, "SIGTERM"); } catch { /* already gone */ }
  for (let i = 0; i < 50 && alive(unownedBroker.pid); i++) await sleep(50);
  rmSync(unownedRoot, { recursive: true, force: true });

  // Round 2 (issue #1698 follow-up): the probe must not be gated on "!any". With an owned component
  // pidfile present (a detached web) AND a registered live broker with no nats.pid, the old guard
  // stopped the web, exited 0, and never named the broker: a false success. The owned component
  // still stops, its artifacts still clear, the broker is still named and left running, the `up`
  // registration survives, and the command exits 1. Only the wording is captured loosely here; the
  // exact-diagnosis cell above pins the message.
  const mixedRoot = mkdtempSync(join(scratch, "mixed-"));
  mkdirSync(join(mixedRoot, ".cotal"), { recursive: true });
  const mixedPort = await new Promise<number>((resolve, reject) => {
    const probe = spawn(process.execPath, ["-e", "const n=require('net').createServer();n.listen(0,'127.0.0.1',()=>{process.stdout.write(String(n.address().port));n.close(()=>process.exit(0))})"], { stdio: ["ignore", "pipe", "ignore"] });
    spawnedChildren.push(probe);
    let out = "";
    probe.stdout?.on("data", (chunk) => { out += chunk; });
    probe.once("exit", (code) => code === 0 ? resolve(Number(out)) : reject(new Error(`free port probe exited ${code}`)));
  });
  const mixedStore = join(mixedRoot, "store");
  mkdirSync(mixedStore, { recursive: true });
  // SMOKE_BROKER_UNADOPTED_OK: same reasoning as above — the whole point is a broker this suite
  // must refuse to own; the finally block kills it by the handle held here.
  const mixedBroker = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(mixedPort), "-js", "-sd", mixedStore], { stdio: "ignore" });
  spawnedChildren.push(mixedBroker);
  mixedBroker.unref();
  assert.ok(mixedBroker.pid, "mixed-state broker fixture must have a pid");
  for (let i = 0; i < 50; i++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const net = spawn(process.execPath, ["-e", `const n=require('net');const s=n.connect(Number(process.argv[1]),'127.0.0.1',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1))`, String(mixedPort)], { stdio: "ignore" });
        spawnedChildren.push(net);
        net.once("exit", (code) => code === 0 ? resolve() : reject(new Error("not yet")));
      });
      break;
    } catch { await sleep(100); }
  }
  recordMesh({ space: "mixed", server: `nats://127.0.0.1:${mixedPort}`, root: mixedRoot, mode: "open", origin: "up", ts: "2026-07-27T00:00:00.000Z" });
  const mixedWeb = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000);"], { detached: true, stdio: "ignore" });
  spawnedChildren.push(mixedWeb);
  mixedWeb.unref();
  assert.ok(mixedWeb.pid, "mixed-state web fixture must have a pid");
  const mixedWebPidPath = join(mixedRoot, ".cotal", "web.pid");
  writeFileSync(mixedWebPidPath, String(mixedWeb.pid), { mode: 0o600 });
  writeFileSync(`${mixedWebPidPath}.identity`, `${mixedWeb.pid} ${defaultStartToken(mixedWeb.pid ?? 0)}`, { mode: 0o600 });
  writeFileSync(join(mixedRoot, ".cotal", "web.session"), "nonce", { mode: 0o600 });
  process.chdir(mixedRoot);
  let mixedErr = "";
  let mixedOut = "";
  const mixedExit = process.exit;
  const mixedError = console.error;
  const mixedLog = console.log;
  let mixedCode: number | undefined;
  try {
    console.error = (...args: unknown[]) => { mixedErr += `${args.join(" ")}\n`; };
    console.log = (...args: unknown[]) => { mixedOut += `${args.join(" ")}\n`; };
    process.exit = ((code?: number) => { mixedCode = code ?? 0; throw new Error(`exit ${mixedCode}`); }) as typeof process.exit;
    try { await run([], { yes: true }); } catch (error) {
      if (!String((error as Error).message).startsWith("exit ")) throw error;
    }
  } finally {
    console.error = mixedError;
    console.log = mixedLog;
    process.exit = mixedExit;
    process.chdir(neutral);
  }
  for (let i = 0; i < 100 && alive(mixedWeb.pid!); i++) await sleep(50);
  check(
    "an owned web plus a live unowned broker stops the web and names the broker",
    mixedCode === 1 &&
      /stopped web dashboard/.test(mixedOut) &&
      mixedErr.includes(`Broker for "mixed" is running at nats://127.0.0.1:${mixedPort}`) &&
      !/Nothing running for the local stack/.test(mixedErr) &&
      !alive(mixedWeb.pid!) &&
      !existsSync(mixedWebPidPath) &&
      !existsSync(join(mixedRoot, ".cotal", "web.session")) &&
      alive(mixedBroker.pid) &&
      meshesForRoot(mixedRoot).some((mesh) => mesh.space === "mixed"),
    { mixedCode, mixedOut, mixedErr, webAlive: alive(mixedWeb.pid!), brokerAlive: alive(mixedBroker.pid), registry: meshesForRoot(mixedRoot).map((mesh) => mesh.space) },
  );
  try { process.kill(mixedBroker.pid, "SIGTERM"); } catch { /* already gone */ }
  for (let i = 0; i < 50 && alive(mixedBroker.pid); i++) await sleep(50);
  rmSync(mixedRoot, { recursive: true, force: true });

  // A legacy root whose own down already ran keeps no registration and no process record, and
  // still holds the broker configuration its start rendered. A second bare down stops nothing and
  // says so in every presentation. --with-agents refuses there, and its preview warns with that refusal.
  const stoppedRoot = mkdtempSync(join(tmpdir(), "cotal-stopped-"));
  mkdirSync(join(stoppedRoot, ".cotal"), { recursive: true });
  writeFileSync(join(stoppedRoot, ".cotal", "server-open.conf"), "# rendered by an earlier up\n", { mode: 0o600 });
  const again = await bareDownIn(stoppedRoot);
  check("a second bare down of a stopped legacy root says its stack is not running, names cotal up, and exits 0",
    again.error === undefined && again.exitCode === 0 && /is not running/.test(again.out) && /cotal up/.test(again.out), again);
  const againJson = await bareDownIn(stoppedRoot, { json: true });
  check("--json reports the same no-op",
    againJson.error === undefined && againJson.exitCode === 0 && envelope(againJson.out)?.outcome === "no-op" && envelope(againJson.out)?.result?.kind === "stack-not-running", againJson);
  const preview = await bareDownIn(stoppedRoot, { "dry-run": true, json: true });
  check("--dry-run shows the same no-op",
    preview.error === undefined && envelope(preview.out)?.outcome === "no-op" && envelope(preview.out)?.result?.kind === "stack-not-running", preview);
  const plain = await bareDownIn(stoppedRoot, { plain: true });
  check("--plain shows the same no-op", plain.error === undefined && plain.exitCode === 0 && /is not running/.test(plain.out), plain);
  const preparedRoot = mkdtempSync(join(scratch, "prepared-"));
  mkdirSync(join(preparedRoot, ".cotal"));
  const { recordPreparedSpace, removePreparedSpace } = await import("@cotal-ai/workspace");
  recordPreparedSpace({ space: "example", root: preparedRoot, ts: new Date().toISOString() });
  try {
    for (const flag of ["dry-run", "yes"]) {
      const bare = await bareDownIn(preparedRoot, { [flag]: true, json: true });
      const scoped = await bareDownIn(preparedRoot, { space: "example", [flag]: true, json: true });
      check(`down --space example --${flag} reports the same JSON no-op as bare down before the first up`,
        scoped.error === undefined && scoped.exitCode === 0 && envelope(scoped.out)?.outcome === "no-op" &&
        envelope(scoped.out)?.result?.kind === "stack-not-running" && scoped.out === bare.out, scoped);
      const wrong = await bareDownIn(preparedRoot, { space: "wrong", [flag]: true, json: true });
      check(`down --space wrong --${flag} refuses before the first up`,
        wrong.error?.code === (flag === "dry-run" ? "TARGET_NOT_FOUND" : "UNSUPPORTED"), wrong);
    }
  } finally {
    removePreparedSpace("example");
  }
  const reap = await bareDownIn(stoppedRoot, { "with-agents": true });
  check("--with-agents on the stopped root refuses LIFECYCLE_BLOCKED, because no manager runs to stop its agents",
    reap.error?.code === "LIFECYCLE_BLOCKED" && /cotal up/.test(reap.error.remedy ?? ""), reap);
  const reapPreview = await bareDownIn(stoppedRoot, { "dry-run": true, "with-agents": true, json: true });
  const reapWarnings = envelope(reapPreview.out)?.warnings ?? [];
  check("--dry-run --with-agents shows the same no-op and warns with that refusal",
    reapPreview.error === undefined && envelope(reapPreview.out)?.outcome === "no-op" && reapWarnings.length === 1 && reapWarnings[0].code === "LIFECYCLE_BLOCKED"
      && reapWarnings[0].message === `the real stop would refuse: ${reap.error?.message}; ${reap.error?.remedy}`, reapPreview);

  // Without that evidence nothing tells a stopped stack apart, so bare down still refuses, naming one
  // next step.
  const neverRoot = mkdtempSync(join(tmpdir(), "cotal-nostack-"));
  mkdirSync(join(neverRoot, ".cotal"), { recursive: true });
  const never = await bareDownIn(neverRoot);
  check("a folder that never had a stack refuses TARGET_NOT_FOUND and names where to run down",
    never.error?.code === "TARGET_NOT_FOUND" && /where `(?:pnpm )?cotal up` started/.test(never.error.remedy ?? ""), never);
  writeFileSync(join(stoppedRoot, ".cotal", "nats.pid"), "not-a-pid\n", { mode: 0o600 });
  const unexplained = await bareDownIn(stoppedRoot);
  check("a process record with no registration refuses CONFLICT, points at cotal status, and keeps the record",
    unexplained.error?.code === "CONFLICT" && /cotal status/.test(unexplained.error.remedy ?? "") && existsSync(join(stoppedRoot, ".cotal", "nats.pid")), unexplained);
  rmSync(join(stoppedRoot, ".cotal", "nats.pid"));
  recordMesh({ ...entry("twin-a", stoppedRoot), origin: "up" });
  recordMesh({ ...entry("twin-b", stoppedRoot), origin: "up" });
  const twins = await bareDownIn(stoppedRoot);
  removeMesh("twin-a");
  removeMesh("twin-b");
  check("two registrations for the root refuse CONFLICT, naming both, and point at space forget",
    twins.error?.code === "CONFLICT" && /"twin-a"/.test(twins.error.message ?? "") && /"twin-b"/.test(twins.error.message ?? "") && /cotal space forget/.test(twins.error.remedy ?? ""), twins);
  // One listener two registrations name is not this stack's alone to stop, so the refusal names the
  // step that takes the other registration off the address and the stop to run after it.
  recordMesh({ ...entry("shared-here", stoppedRoot), origin: "up" });
  recordMesh({ ...entry("shared-there", neverRoot), origin: "up" });
  recordMesh({ ...entry("-old", neverRoot), origin: "manual" });
  const shared = await bareDownIn(stoppedRoot);
  removeMesh("shared-here");
  removeMesh("shared-there");
  removeMesh("-old");
  check("a second registration at this stack's exact broker address refuses LIFECYCLE_BLOCKED, names that space, and its next step names space show, space forget and the down to run again",
    shared.error?.code === "LIFECYCLE_BLOCKED" && /shared listener/.test(shared.error.message ?? "") &&
      (shared.error as { target?: { otherSpaces?: string[] } } | undefined)?.target?.otherSpaces?.includes("shared-there") === true &&
      /`cotal space show shared-there`/.test(shared.error.remedy ?? "") && /`cotal space forget shared-there`/.test(shared.error.remedy ?? "") &&
      /then run `cotal down` again/.test(shared.error.remedy ?? ""), shared);
  check("the legacy shared listener guard prints argument-safe commands for a retained dash-leading name",
    /`cotal space show -- -old`/.test(shared.error?.remedy ?? "") && /`cotal space forget -- -old`/.test(shared.error?.remedy ?? ""), shared);
  // An installed extension may record its process deeper in `.cotal` or under another suffix. While
  // either still runs, bare down does not call the stack stopped, and it leaves both as they were.
  const priorXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(scratch, "xdg-"));
  setInstalledExtensionsEnabled(true);
  try {
    const nested: LocalProcess = { kind: "local-process", name: "nested-worker", label: "nested worker", pidFile: "daemon/worker.pid" };
    const suffixed: LocalProcess = { kind: "local-process", name: "record-worker", label: "record worker", pidFile: "worker.record" };
    const templated: LocalProcess = { kind: "local-process", name: "templated-worker", label: "templated worker", pidFile: "daemon/worker.{space}.record" };
    saveExtensionsManifest({ extensions: [{ pkg: "@example/workers", version: "0.0.0", spec: "@example/workers", commands: [], localProcesses: [cacheLocalProcess(nested), cacheLocalProcess(suffixed), cacheLocalProcess(templated)] }] });
    /** A live child of this suite, its pid written at `record`. */
    const liveAt = (record: string) => {
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000);"], { detached: true, stdio: "ignore" });
      spawnedChildren.push(child);   // <- before the record write, as in meshWithDashboard
      child.unref();
      mkdirSync(dirname(record), { recursive: true });
      writeFileSync(record, String(child.pid), { mode: 0o600 });
      return { child, record, path: relative(stoppedRoot, record) };
    };
    const recordsOf = (run: { error?: unknown }) => (run.error as { target?: { processes?: string[] } } | undefined)?.target?.processes ?? [];
    const workers = [nested, suffixed].map((descriptor) => liveAt(join(stoppedRoot, ".cotal", descriptor.pidFile)));
    const recorded = await bareDownIn(stoppedRoot);
    const listed = recordsOf(recorded);
    check("a live process an installed extension records at a nested path or a non-.pid name keeps bare down from a no-op, names each record and pid in the message and remedy, and stays running with its record",
      recorded.error?.code === "LIFECYCLE_BLOCKED" && !/is not running/.test(recorded.out) &&
        listed.some((row) => row.startsWith("nested-worker at .cotal/daemon/worker.pid")) && listed.some((row) => row.startsWith("record-worker at .cotal/worker.record")) &&
        workers.every(({ child, record, path }) => (recorded.error?.message ?? "").includes(`at ${path} (pid ${child.pid})`) && (recorded.error?.remedy ?? "").includes(`pid ${child.pid} at ${path}`) && alive(child.pid!) && existsSync(record)),
      { ...recorded, listed });
    for (const { child } of workers) try { process.kill(child.pid!, "SIGTERM"); } catch { /* already gone */ }
    for (let i = 0; i < 100 && workers.some(({ child }) => alive(child.pid!)); i++) await sleep(50);
    for (const { record } of workers) rmSync(record, { force: true });
    // A `{space}` template's record of a space no manager or delivery record names is found by listing
    // what the template names, and counts the same way. The same record under another root does not.
    const other = liveAt(canonicalLocalProcessPath(templated.pidFile, { root: stoppedRoot, space: "other" }));
    const foreign = liveAt(canonicalLocalProcessPath(templated.pidFile, { root: neverRoot, space: "other" }));
    const otherDown = await bareDownIn(stoppedRoot);
    const otherLine = `templated-worker at ${other.path} (pid ${other.child.pid})`;
    check("a live record of a {space} extension template, for a space no manager or delivery record names, keeps bare down from a no-op and is named with its pid, and another root's record is not",
      otherDown.error?.code === "LIFECYCLE_BLOCKED" && recordsOf(otherDown).join("\n") === otherLine && (otherDown.error.message ?? "").includes(otherLine) &&
        (otherDown.error.remedy ?? "").includes(`pid ${other.child.pid} at ${other.path}`) && alive(other.child.pid!) && existsSync(other.record) && alive(foreign.child.pid!) && existsSync(foreign.record),
      { ...otherDown, listed: recordsOf(otherDown) });
    for (const { child } of [other, foreign]) try { process.kill(child.pid!, "SIGTERM"); } catch { /* already gone */ }
    for (let i = 0; i < 100 && [other, foreign].some(({ child }) => alive(child.pid!)); i++) await sleep(50);
    for (const { record } of [other, foreign]) rmSync(record, { force: true });
    // A file the template matches whose space segment decodes through neither spelling still counts,
    // listed as unattributable, whatever it holds.
    const strayRecord = join(stoppedRoot, ".cotal", "daemon", "worker.no space.record");
    writeFileSync(strayRecord, "", { mode: 0o600 });
    const strayDown = await bareDownIn(stoppedRoot);
    const strayPath = relative(stoppedRoot, strayRecord);
    check("a record a {space} template matches whose space segment decodes to no space keeps bare down from a no-op, listed as unattributable",
      strayDown.error?.code === "LIFECYCLE_BLOCKED" && recordsOf(strayDown).join("\n") === `templated-worker at ${strayPath} (unattributable record name)` &&
        (strayDown.error.remedy ?? "").includes(strayPath) && existsSync(strayRecord),
      { ...strayDown, listed: recordsOf(strayDown) });
    rmSync(strayRecord);
    /** Stop children this suite started, and wait until each is gone. */
    const stopAll = async (...children: ChildProcess[]) => {
      for (const child of children) try { process.kill(child.pid!, "SIGTERM"); } catch { /* already gone */ }
      for (let i = 0; i < 100 && children.some((child) => alive(child.pid!)); i++) await sleep(50);
    };
    // A link on a record's path is never followed. `.cotal/daemon` links to a separate root's daemon
    // directory and `.cotal/worker.record` to a separate root's record, each fronting a live process of
    // that root. Bare down names each link as this root's, unread, and neither reads nor names the
    // records behind them; the separate root keeps both, live.
    const separate = mkdtempSync(join(tmpdir(), "cotal-separate-"));
    const behindDir = liveAt(canonicalLocalProcessPath(templated.pidFile, { root: separate, space: "other" }));
    const behindLeaf = liveAt(join(separate, ".cotal", suffixed.pidFile));
    const linkDir = join(stoppedRoot, ".cotal", "daemon"), linkLeaf = join(stoppedRoot, ".cotal", suffixed.pidFile);
    rmSync(linkDir, { recursive: true, force: true });
    symlinkSync(dirname(behindDir.record), linkDir);
    symlinkSync(behindLeaf.record, linkLeaf);
    const linked = await bareDownIn(stoppedRoot);
    const linkedText = JSON.stringify([recordsOf(linked), linked.error?.message, linked.error?.remedy]);
    check("a link on a record's path is named as this root's, unread, and the separate root's live records behind it are neither read nor named",
      linked.error?.code === "LIFECYCLE_BLOCKED" &&
        [...recordsOf(linked)].sort().join("\n") === [`nested-worker at ${relative(stoppedRoot, linkDir)} (link, not followed)`, `record-worker at ${relative(stoppedRoot, linkLeaf)} (link, not followed)`].sort().join("\n") &&
        [behindDir, behindLeaf].every(({ child, record }) => !linkedText.includes(`pid ${child.pid}`) && alive(child.pid!) && existsSync(record)) &&
        !linkedText.includes(basename(behindDir.record)) && lstatSync(linkDir).isSymbolicLink() && lstatSync(linkLeaf).isSymbolicLink(),
      { ...linked, listed: recordsOf(linked) });
    await stopAll(behindDir.child, behindLeaf.child);
    unlinkSync(linkDir);
    unlinkSync(linkLeaf);
    mkdirSync(linkDir);
    rmSync(separate, { recursive: true, force: true });
    // A record that is not read is still named where reading stopped, whatever stopped it: a link, a
    // directory, a file larger than a record, or one this user cannot read. Each stands alone at
    // `.cotal/worker.record`, so no other record's refusal can stand in for its own.
    const leaf = join(stoppedRoot, ".cotal", suffixed.pidFile), leafPath = relative(stoppedRoot, leaf);
    /** Bare down with only `leaf` in place, and whether it refused naming `leaf` once as `why`, with no pid. */
    const unreadLeaf = async (why: string, pid?: number) => {
      const attempt = await bareDownIn(stoppedRoot);
      const text = JSON.stringify([recordsOf(attempt), attempt.error?.message, attempt.error?.remedy]);
      return { attempt, listed: recordsOf(attempt), named: attempt.error?.code === "LIFECYCLE_BLOCKED" && recordsOf(attempt).join("\n") === `record-worker at ${leafPath} (${why})` && (attempt.error.remedy ?? "").includes(leafPath) && (pid === undefined || !text.includes(`pid ${pid}`)) };
    };
    const outside = mkdtempSync(join(tmpdir(), "cotal-separate-"));
    const behind = liveAt(join(outside, ".cotal", suffixed.pidFile));
    symlinkSync(behind.record, leaf);
    const leafLink = await unreadLeaf("link, not followed", behind.child.pid);
    check("a link that is the root's only record keeps bare down from a no-op, named once at the link, and the live record behind it is neither read nor named",
      leafLink.named && alive(behind.child.pid!) && existsSync(behind.record) && lstatSync(leaf).isSymbolicLink(), leafLink);
    await stopAll(behind.child);
    unlinkSync(leaf);
    rmSync(outside, { recursive: true, force: true });
    mkdirSync(leaf);
    const leafDir = await unreadLeaf("not a regular file, not read");
    check("a directory at a record's path keeps bare down from a no-op, named once as not a regular file", leafDir.named && lstatSync(leaf).isDirectory(), leafDir);
    rmSync(leaf, { recursive: true });
    const large = liveAt(leaf);
    writeFileSync(leaf, `${large.child.pid}\n${" ".repeat(5000)}`);
    const leafLarge = await unreadLeaf("larger than a process record", large.child.pid);
    check("a record larger than a process record keeps bare down from a no-op, named once and unread, though a live pid leads it",
      leafLarge.named && alive(large.child.pid!) && existsSync(leaf), leafLarge);
    await stopAll(large.child);
    rmSync(leaf);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const locked = liveAt(leaf);
      chmodSync(leaf, 0o000);
      const leafLocked = await unreadLeaf("unreadable record", locked.child.pid);
      chmodSync(leaf, 0o600);
      check("a record this user cannot read keeps bare down from a no-op, named once as unreadable", leafLocked.named && alive(locked.child.pid!) && existsSync(leaf), leafLocked);
      await stopAll(locked.child);
      rmSync(leaf);
    } else {
      console.log("  (skipped: an unreadable record needs a non-root POSIX runner)");
    }
    // A template whose `{space}` normalizes away names one path for every space, as its writer expands
    // it, and is read as that path: no-op when the record is empty or dead, named once when it is live.
    const cancelled: LocalProcess = { kind: "local-process", name: "cancelled-worker", label: "cancelled worker", pidFile: "daemon/{space}/../worker.record" };
    saveExtensionsManifest({ extensions: [{ pkg: "@example/workers", version: "0.0.0", spec: "@example/workers", commands: [], localProcesses: [cacheLocalProcess(nested), cacheLocalProcess(suffixed), cacheLocalProcess(templated), cacheLocalProcess(cancelled)] }] });
    const cancelledRecord = canonicalLocalProcessPath(cancelled.pidFile, { root: stoppedRoot, space: "other" });
    writeFileSync(cancelledRecord, "", { mode: 0o600 });
    const emptyLeaf = await bareDownIn(stoppedRoot);
    const dead = liveAt(cancelledRecord);
    await stopAll(dead.child);
    const deadLeaf = await bareDownIn(stoppedRoot);
    check("a template whose {space} normalizes away, with an empty or a dead record, leaves bare down a no-op",
      [emptyLeaf, deadLeaf].every((run) => run.error === undefined && run.exitCode === 0 && /is not running/.test(run.out)) && !alive(dead.child.pid!),
      { emptyLeaf, deadLeaf });
    const live = liveAt(cancelledRecord);
    const liveLeaf = await bareDownIn(stoppedRoot);
    check("a template whose {space} normalizes away, with a live record, keeps bare down from a no-op and names that record once",
      liveLeaf.error?.code === "LIFECYCLE_BLOCKED" && recordsOf(liveLeaf).join("\n") === `cancelled-worker at ${live.path} (pid ${live.child.pid})` && alive(live.child.pid!) && existsSync(cancelledRecord),
      { ...liveLeaf, listed: recordsOf(liveLeaf) });
    await stopAll(live.child);
    rmSync(cancelledRecord, { force: true });
    // The stop of a running stack reads its records the same way. A root `up` recorded keeps a live
    // process of its own in fixture.pid, while `.cotal/daemon` and `.cotal/worker.record` link to a
    // separate root's live records. Bare down refuses before its first stop and names each link once:
    // nothing is signalled or unrecorded on either side, and the registration stays.
    const running = mkdtempSync(join(tmpdir(), "cotal-running-"));
    recordMesh({ ...entry("running", running), server: "nats://127.0.0.1:1", origin: "up" });
    const own = liveAt(join(running, ".cotal", fixtured.pidFile));
    const away = mkdtempSync(join(tmpdir(), "cotal-separate-"));
    const awayDir = liveAt(join(away, ".cotal", nested.pidFile)), awayLeaf = liveAt(join(away, ".cotal", suffixed.pidFile));
    const runDir = join(running, ".cotal", "daemon"), runLeaf = join(running, ".cotal", suffixed.pidFile);
    symlinkSync(dirname(awayDir.record), runDir);
    symlinkSync(awayLeaf.record, runLeaf);
    const through = await bareDownIn(running);
    const throughText = JSON.stringify([recordsOf(through), through.error?.message, through.error?.remedy]);
    check("bare down of a running stack whose record paths link to another root refuses LIFECYCLE_BLOCKED before its first stop, naming each link once, and signals and unrecords nothing on either side",
      through.error?.code === "LIFECYCLE_BLOCKED" && !/stopped/.test(through.out) &&
        [...recordsOf(through)].sort().join("\n") === [`nested-worker at ${relative(running, runDir)} (link, not followed)`, `record-worker at ${relative(running, runLeaf)} (link, not followed)`].sort().join("\n") &&
        (through.error.remedy ?? "").includes(relative(running, runDir)) && (through.error.remedy ?? "").includes(relative(running, runLeaf)) &&
        [awayDir, awayLeaf].every(({ child, record }) => !throughText.includes(`pid ${child.pid}`) && alive(child.pid!) && existsSync(record)) &&
        alive(own.child.pid!) && existsSync(own.record) && lstatSync(runDir).isSymbolicLink() && lstatSync(runLeaf).isSymbolicLink() &&
        meshesForRoot(running).some((mesh) => mesh.space === "running"),
      { ...through, listed: recordsOf(through) });
    await stopAll(own.child, awayDir.child, awayLeaf.child);
    removeMesh("running");
    rmSync(running, { recursive: true, force: true });
    rmSync(away, { recursive: true, force: true });
  } finally {
    setInstalledExtensionsEnabled(false);
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
  }
  rmSync(stoppedRoot, { recursive: true, force: true });
  rmSync(neverRoot, { recursive: true, force: true });

  // `--space` naming a controller stack another folder holds is refused with that folder and the
  // same down to run there: from a folder with its own stack, and from one whose `.cotal` a failed
  // start left with no stack. Nothing is started, so the journals name no member instance.
  {
    const ts = new Date().toISOString();
    const stackAt = (space: string) => {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `cotal-stack-${space}-`)));
      mkdirSync(join(dir, ".cotal"), { recursive: true, mode: 0o700 });
      writeStackJournal(dir, undefined, {
        schemaVersion: 1, kind: "cotal-stack-controller", root: dir, space, server: "nats://127.0.0.1:1", mode: "open",
        members: (["broker", "auth", "delivery", "manager"] as const).map((role) => ({ role, definition: `stack-${role}`, instanceId: null, state: "not-attempted" as const })),
        operation: { id: randomUUID(), kind: "up", phase: "completed", recordedAt: ts, withAgents: false }, updatedAt: ts,
      });
      recordMesh({ space, server: "nats://127.0.0.1:1", root: dir, mode: "open", origin: "up", ts });
      return dir;
    };
    const sa = stackAt("sa"), sb = stackAt("sb");
    const elsewhere = `--space sb names a stack rooted at ${sb}`;
    for (const [flag, again] of [["yes", "cotal down --yes"], ["dry-run", "cotal down --dry-run"]] as const) {
      const r = await bareDownIn(sa, { space: "sb", [flag]: true });
      check(`down --${flag} --space sb in another stack's folder refuses CONFLICT, naming sb's root, this folder's stack, and \`${again}\` from sb's root`,
        r.error?.code === "CONFLICT" && Boolean(r.error.message?.includes(elsewhere)) && Boolean(r.error.message?.includes("this folder's stack is sa")) && [again, `pnpm ${again}`].some((command) => r.error?.remedy === `run \`${command}\` from ${sb}`), r);
    }
    const previewUnknown = await bareDownIn(sa, { space: "nosuch", "dry-run": true, json: true });
    check("a preview for an unknown project keeps the requested space and output options",
      previewUnknown.error?.code === "CONFLICT" && previewUnknown.error.remedy === 'locate the project folder for space "nosuch", then repeat the original preview there with the same options', previewUnknown);
    const unknown = await bareDownIn(sa, { space: "nosuch", yes: true });
    check("a --space no local stack holds names this folder's stack and the step to stop it",
      unknown.error?.code === "CONFLICT" && Boolean(unknown.error.message?.includes("--space nosuch is not this folder's stack")) && Boolean(unknown.error.remedy?.includes("drop --space to stop sa here")), unknown);
    // Another whole-stack operation holds sa's root: the refusal names sa, as up's refusal does.
    const held = acquireStackOperationLock(sa);
    const scope: { space?: string } = {};
    let busy: Awaited<ReturnType<typeof bareDownIn>>;
    try { busy = await runOperation(scope, () => bareDownIn(sa, { yes: true })); }
    finally { releaseMaintenanceLock(held); }
    check("down --yes on a root another operation holds refuses LIFECYCLE_BLOCKED, and its report is headed with this folder's stack",
      busy.error?.code === "LIFECYCLE_BLOCKED" && scope.space === "sa", { busy, scope });
    const leftover = realpathSync.native(mkdtempSync(join(tmpdir(), "cotal-leftover-")));
    mkdirSync(join(leftover, ".cotal"), { recursive: true, mode: 0o700 });
    writeFileSync(join(leftover, ".cotal", "server-open.conf"), "# rendered by a start that failed\n", { mode: 0o600 });
    const fromLeftover = await bareDownIn(leftover, { space: "sb", yes: true });
    check("down --yes --space sb in a folder whose .cotal holds no stack refuses TARGET_NOT_FOUND, naming sb's root and the down to run there",
      fromLeftover.error?.code === "TARGET_NOT_FOUND" && Boolean(fromLeftover.error.message?.includes(elsewhere)) && ["cotal", "pnpm cotal"].some((prefix) => fromLeftover.error?.remedy === `run \`${prefix} down --yes\` from ${sb}`), fromLeftover);
    const own = await bareDownIn(leftover);
    check("a bare down there still answers for the folder's own root", own.error === undefined && own.exitCode === 0 && /is not running/.test(own.out), own);
    // A stack the legacy launcher started writes no journal, and `cotal down` in its own root stops
    // it just the same, so the folder with no stack names that root too. It used to fall through to
    // "there is no stack at this folder's root" with no space, no root and no concrete down, and
    // `--json` there refused UNSUPPORTED instead of carrying the refusal.
    const lg = realpathSync.native(mkdtempSync(join(tmpdir(), "cotal-legacy-stack-")));
    mkdirSync(join(lg, ".cotal"), { recursive: true, mode: 0o700 });
    recordMesh({ space: "lgs", server: "nats://127.0.0.1:2", root: lg, mode: "open", origin: "up", ts });
    const empty = realpathSync.native(mkdtempSync(join(tmpdir(), "cotal-empty-")));
    setCurrent("lgs");
    const bareCases: { label: string; again: string; values: Record<string, string | boolean> }[] = [
      { label: "a bare down", again: "cotal down --yes", values: { yes: true } },
      { label: "a bare down --json", again: "cotal down --yes", values: { yes: true, json: true } },
      { label: "a bare down --dry-run", again: "cotal down --dry-run", values: { "dry-run": true } },
      { label: "a JSON preview", again: "cotal down --dry-run --json", values: { "dry-run": true, json: true } },
      { label: "a plain preview", again: "cotal down --dry-run --plain", values: { "dry-run": true, plain: true } },
    ];
    for (const { label, again, values } of bareCases) {
      const r = await bareDownIn(empty, values);
      check(`${label} in an empty folder names the selected legacy stack's space, its root and \`${again}\` there`,
        r.error?.code === "TARGET_NOT_FOUND" && Boolean(r.error.message?.includes(`the selected space "lgs" is a stack rooted at ${lg}`)) && [again, `pnpm ${again}`].some((command) => r.error?.remedy === `run \`${command}\` from ${lg}`), r);
    }
    // The parser supplies an array for a repeatable flag even though ParsedArgs types values as scalars.
    const preserve = await bareDownIn(empty, { space: "lgs", "preserve-state": true, "store-dir": "broker", "session-store": ["first store", "second"] } as unknown as Record<string, string | boolean>);
    const quote = process.platform === "win32" ? '"' : "'";
    check("a preserved stop from another folder keeps the broker and both transcript stores at their original paths",
      preserve.error?.code === "TARGET_NOT_FOUND" && ["broker", "first store", "second"].every((name, i) => {
        const path = join(empty, name), flag = i ? "session-store" : "store-dir";
        return preserve.error?.remedy?.includes(`--${flag}=${path}`) || preserve.error?.remedy?.includes(`--${flag}=${quote}${path}${quote}`);
      }), preserve);
    const unsafe = await bareDownIn(empty, { space: "lgs", "preserve-state": true, "store-dir": "line\nbreak" });
    check("a path that cannot be shown on one line never yields a reduced stop command", unsafe.error?.code === "TARGET_NOT_FOUND" && unsafe.error.remedy?.includes("same store selections") === true && !unsafe.error.remedy.includes(" down"), unsafe);
    // A regular file now at the recorded root cannot be the folder to run `down` from: the remedy
    // names it and the step to restore the original folder, from a folder with no stack and from one
    // with its own.
    const fileRoot = join(realpathSync.native(mkdtempSync(join(tmpdir(), "cotal-file-root-"))), "rootproject");
    writeFileSync(fileRoot, "replacement file\n");
    recordMesh({ space: "frs", server: "nats://127.0.0.1:3", root: fileRoot, mode: "open", origin: "up", ts });
    const restore = (command: string) => `${fileRoot} is not a directory; move what is there aside and restore the original project folder at that path, then run \`${command}\` from it`;
    for (const [from, code] of [[empty, "TARGET_NOT_FOUND"], [sa, "CONFLICT"]] as const) {
      const r = await bareDownIn(from, { space: "frs", yes: true });
      check(`down --yes --space frs from ${from === empty ? "an empty folder" : "another stack's folder"} names the file at its root and the restore step, not a down run inside it`,
        r.error?.code === code && Boolean(r.error.message?.includes(`--space frs names a stack rooted at ${fileRoot}`)) && ["cotal", "pnpm cotal"].some((prefix) => r.error?.remedy === restore(`${prefix} down --yes`)) && !r.error?.remedy?.startsWith("run "), r);
    }
    removeMesh("frs");
    rmSync(dirname(fileRoot), { recursive: true, force: true });
    setCurrent("sa");
    removeMesh("lgs");
    removeMesh("sa"); removeMesh("sb");
    for (const dir of [sa, sb, leftover, lg, empty]) rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\ndown-target smoke: ${pass} checks passed`);
} finally {
  process.chdir(prevCwd);
  // Only the ones that were actually created — a throw partway through leaves the rest undefined,
  // and `finally` has to cope with a half-built fixture rather than assume a complete one.
  let stranded = 0;
  const survivors: number[] = [];
  for (const child of spawnedChildren) {
    if (!child.pid) continue;
    if (!alive(child.pid)) continue;
    try {
      process.kill(child.pid, "SIGKILL");
    } catch (e) {
      stranded++;
      survivors.push(child.pid);
      console.error(`  ! could not kill dashboard child ${child.pid} (${(e as Error).message})`);
    }
  }
  // EVIDENCE MUST EXIST, not merely be preserved. On partial construction the pidfile write is
  // exactly what threw, so "the scratch holds the pidfiles" was false in the one case that needs
  // them. Write the survivors down where they can be found, and if even that fails, put the PIDs on
  // stderr — an operator can act on a printed PID, but not on a claim that a file exists.
  if (stranded > 0) {
    process.exitCode = 1;
    const record = join(scratch, "STRANDED-PIDS.txt");
    try {
      writeFileSync(record, survivors.join("\n") + "\n", { mode: 0o600 });
      console.error(`  ! PRESERVING ${scratch}: ${stranded} child(ren) still alive; PIDs recorded in ${record}`);
    } catch (e) {
      console.error(`  ! ${stranded} child(ren) still alive and the record could not be written (${(e as Error).message}). PIDs: ${survivors.join(", ")}`);
    }
  } else {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// No `process.exit(0)`: it overrode the exitCode a stranded child sets, turning a leak green.
