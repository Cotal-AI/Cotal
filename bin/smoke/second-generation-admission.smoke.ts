/** Step 1a: the pre-install admission for a background service that hosts its Managers as its own
 *  children (0.192 to 0.193 on Linux and macOS, to 0.194 on Windows: it reports no hostedHandoff) while
 *  they hold running agents. A parent that asks for it gets the new disposition `second-generation`: a
 *  second service is started beside the old one, which keeps its agents. A released parent validates the
 *  receipt with its own closed reader (v0.192.0:bin/daemon/execution-preinstall-client.ts:57), so it never
 *  receives the new disposition: it gets `deferred` with a count, and a reason that passes the owner's rule.
 *
 *  The real `readExecutionPreinstall` from the built CLI runs in a child process. Only its reads of the
 *  daemon and of the Managers are routed to fixed answers, by a module resolve hook in that child, so
 *  each cell names the service it describes. Nothing here starts a service or a Manager. Red until step 1.
 *
 *  Run: pnpm smoke:second-generation-admission */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validUpdateAdmission } from "@cotal-ai/workspace";
import { targetExecutionPreinstall } from "../daemon/execution-preinstall-client.js";
import { refusedWording } from "./fixtures/old-release-update-next.js";
import { emitSentinel } from "./sentinel.mjs";

const dist = join(import.meta.dirname, "../dist");
let passed = 0, failed = 0;
function check(name: string, ok: boolean, observed?: unknown): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}${observed === undefined ? "" : ` ${JSON.stringify(observed).slice(0, 1500)}`}`); }
}

interface Scenario {
  platform: "linux" | "darwin" | "win32";
  version: string;
  hostedHandoff?: true;
  agents: number;
  request: { secondGeneration?: true; stopAgents?: true; retainHosted?: true };
}

/** The child: route the daemon, lifetime, service record and Manager reads, then run the real admission
 *  with `process.platform` set to the cell's system after every module has loaded. */
const child = `
import { registerHooks } from 'node:module';
const scenario = JSON.parse(process.env.SECOND_GENERATION_SCENARIO);
const routes = {
  '/bin/dist/daemon/update-lifetime.js': 'export const observeUpdateDaemon = async () => ({ pid: process.pid, start: "fixture-start" });',
  '/bin/dist/daemon/startup-recovery.js': 'export const withStartupReceiptForUpdate = async (_state, check) => check();',
  '/bin/dist/daemon/install.js': 'export const preflightInstalledDaemon = () => true; export const installedDaemonIdentity = () => ({ same: true });',
  '/bin/dist/daemon/endpoint.js': 'export const daemonPaths = () => ({ dir: "/fixture/run", socket: "/fixture/run/daemon.sock", state: "/fixture/state", lock: "/fixture/state/daemon.lock" });',
  '/bin/dist/daemon/lifetime.js': 'export const processBirth = () => "fixture-birth";',
  '/bin/dist/daemon/client.js': \`export const pendingHostedWorkflow = async () => undefined;
    export const queryDaemon = async () => { const s = JSON.parse(process.env.SECOND_GENERATION_SCENARIO); return { ok: true, result: {
      state: "ready", protocol: 1, version: s.version, pid: process.pid, startedAt: "2026-12-11T00:00:00.000Z", uptimeMs: 1,
      ...(s.hostedHandoff ? { hostedHandoff: true } : {}),
      managers: [{ space: "alpha", state: "answering", instanceId: "inst-old-generation", pid: process.pid, restarts: 0 }] } }; };\`,
  '/packages/workspace/dist/index.js': 'export const resolveControlTarget = async () => ({ server: "nats://127.0.0.1:1", auth: undefined });',
  '/packages/workspace/dist/control/index.js': \`export const askManager = async (_c, _space, _server, command, _body, _auth, _role, _ms, opts) => {
      const n = JSON.parse(process.env.SECOND_GENERATION_SCENARIO).agents;
      if (command === "managerStatus") return { ok: true, data: { instanceId: opts.instanceId, agentCount: n } };
      if (command === "ps") return { ok: true, data: Array.from({ length: n }, (_, i) => ({ name: "research_" + i, id: "id-" + i, lifecycleUid: "uid-" + i })) };
      return { ok: false, error: "unexpected " + command };
    };\`,
};
const routed = new Map();
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  if (context.parentURL?.startsWith('data:')) return result;
  const key = Object.keys(routes).find(suffix => result.url.endsWith(suffix));
  if (!key) return result;
  if (!routed.has(key)) routed.set(key, 'data:text/javascript,' + encodeURIComponent('export * from ' + JSON.stringify(result.url) + ';\\n' + routes[key]));
  return { url: routed.get(key), shortCircuit: true };
} });
const { readExecutionPreinstall } = await import(process.env.SECOND_GENERATION_ENTRY);
Object.defineProperty(process, 'platform', { value: scenario.platform });
const result = await readExecutionPreinstall({ v: 1, nonce: 'a'.repeat(32), installedEntry: process.env.SECOND_GENERATION_INSTALLED,
  daemonArgv: [process.execPath, process.env.SECOND_GENERATION_INSTALLED, 'daemon', 'serve'], flags: {}, ...scenario.request });
process.stdout.write('SECOND_GENERATION_RESULT ' + JSON.stringify(result) + '\\n');
`;

const root = mkdtempSync(join(tmpdir(), "second-generation-admission-"));
function admit(scenario: Scenario): { admission?: Record<string, unknown>; occupied?: unknown; error?: string } {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
    cwd: root, encoding: "utf8", timeout: 60_000,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), COTAL_HOME: join(root, "home"),
      DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", SECOND_GENERATION_SCENARIO: JSON.stringify(scenario),
      SECOND_GENERATION_ENTRY: pathToFileURL(join(dist, "daemon/execution-preinstall.js")).href, SECOND_GENERATION_INSTALLED: join(dist, "cotal.js") },
  });
  const line = run.stdout.split("\n").find(row => row.startsWith("SECOND_GENERATION_RESULT "));
  if (run.status !== 0 || !line) return { error: `exit ${run.status}: ${run.stderr.trim().slice(-800)}` };
  return JSON.parse(line.slice("SECOND_GENERATION_RESULT ".length));
}

/** What every released parent from 0.192.0 to 0.195.0 accepts (their `validUpdateAdmission`). */
const releasedDispositions = ["restart-empty", "retain-hosted", "deferred", "consent-stop"];

try {
  mkdirSync(join(root, "home"), { mode: 0o700 });
  const occupiedOld = (platform: Scenario["platform"], version: string, request: Scenario["request"]): Scenario => ({ platform, version, agents: 2, request });

  for (const [platform, version, today] of [["linux", "0.192.0", "deferred(waitForLegacySeats)"], ["darwin", "0.193.1", "deferred(waitForLegacySeats)"], ["win32", "0.194.0", "consent-stop"]] as const) {
    const result = admit(occupiedOld(platform, version, { secondGeneration: true, retainHosted: true }));
    const admission = result.admission;
    check(`${platform}, a ${version} service holding 2 agents, no hostedHandoff, a parent that asks: second-generation, not ${today}`,
      admission?.disposition === "second-generation" && admission.occupied === 2 && JSON.stringify(admission.hostedSpaces) === '["alpha"]'
        && validUpdateAdmission(admission) && result.occupied === 2,
      result.error ?? admission);
  }

  // A 0.192 or 0.193 parent sends neither field (v0.192.0:bin/daemon/execution-preinstall-client.ts:27-29).
  for (const platform of ["linux", "darwin"] as const) {
    const result = admit(occupiedOld(platform, "0.192.0", {}));
    const admission = result.admission;
    const reason = typeof admission?.reason === "string" ? admission.reason : "";
    check(`${platform}, a released parent (it does not ask): a disposition it accepts, deferred with the count, and a reason that passes the owner's rule`,
      admission?.disposition === "deferred" && releasedDispositions.includes(admission.disposition as string) && admission.occupied === 2
        && result.occupied === 2 && reason.length > 0 && refusedWording(reason).length === 0,
      result.error ?? { admission, refused: refusedWording(reason) });
  }

  // Controls, as today: a person who asked to stop the agents, an empty service, and a service that
  // already hands its Managers over all keep their disposition.
  const stop = admit(occupiedOld("linux", "0.192.0", { secondGeneration: true, retainHosted: true, stopAgents: true })).admission;
  check("control: linux with --stop-agents keeps consent-stop", stop?.disposition === "consent-stop" && stop.occupied === 2, stop);
  const empty = admit({ platform: "linux", version: "0.192.0", agents: 0, request: { secondGeneration: true, retainHosted: true } }).admission;
  check("control: an empty 0.192.0 service is restart-empty", empty?.disposition === "restart-empty" && empty.occupied === 0, empty);
  const handoff = admit({ platform: "linux", version: "0.195.0", hostedHandoff: true, agents: 2, request: { secondGeneration: true, retainHosted: true } }).admission;
  check("control: a service with hostedHandoff is retain-hosted", handoff?.disposition === "retain-hosted", handoff);

  // The candidate's own parent asks for it, the way it already sends retainHosted.
  const target = join(root, "target");
  mkdirSync(join(target, "dist"), { recursive: true });
  writeFileSync(join(target, "package.json"), JSON.stringify({ type: "module", cotalPreinstall: { v: 1, entry: "./dist/check.js" } }));
  const seen = join(root, "request.json");
  writeFileSync(join(target, "dist/check.js"), `import { writeFileSync } from 'node:fs';const r=JSON.parse(process.argv[2]);writeFileSync(${JSON.stringify(seen)},process.argv[2]);
console.log('COTAL_PREINSTALL_RESULT '+JSON.stringify({v:1,nonce:r.nonce,installedEntry:r.installedEntry,hostedSpaces:[],occupied:0,admission:{disposition:'restart-empty',occupied:0,hostedSpaces:[]}}));`);
  const installed = join(root, "installed.js");
  await targetExecutionPreinstall(target, installed, [process.execPath, installed, "daemon", "serve"], {});
  const request = JSON.parse(readFileSync(seen, "utf8")) as Record<string, unknown>;
  check("this tree's update parent asks the target for second-generation (secondGeneration: true)", request.secondGeneration === true, request);
} finally { rmSync(root, { recursive: true, force: true }); }

console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exit(failed ? 1 : 0);
