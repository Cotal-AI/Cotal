/** The opt-in launch fields `askPermissions` and `reasoningEvents`, from a managed launch request
 *  through a real Manager to the connector, its launch material and the status rows. The seat record
 *  that carries them across a manager restart is proved in supervise-manager-crash.smoke.ts.
 *  A connector that does not declare a field is refused before any provisioning, naming it, and a
 *  launch without the fields carries no trace of them. A seat whose role `modelPolicy` governs is told
 *  its role in COTAL_MODEL_POLICY, which its session reads as the policy it launched under, and a
 *  seat in no governed role is not.
 * Run: pnpm smoke:managed-launch-fields
 * Uses an owned JWT broker and private homes. No native harness.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpaceAuth, epCall, mintCreds, mintLifecycleUid, newIdentity, setupSpaceStreams, standaloneConnectOpts, registry, eventChannel, LAUNCH_MATERIAL_ENV, readLaunchMaterial, STARTUP_BLOCKER_DETAIL_KIND, type EpCaller, type LaunchOpts, type Connector } from "@cotal-ai/core";
import { connect } from "@nats-io/transport-node";
import "@cotal-ai/connector-claude-code";
import { agentCredsDir, authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { launchEnv } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { mintControlInstrument } from "../../../packages/workspace/src/connect.js";
import { requestManagedLaunch, type ManagedLaunchRequest } from "../../../packages/workspace/src/launch.js";
import { askManager } from "../../../packages/workspace/src/control/manager.js";
import { materialEnv } from "../../../extensions/connector-core/src/launch.js";
import { configFromEnv } from "../../../extensions/connector-core/src/config.js";
import { Manager } from "../src/manager.js";
import { MANAGER_CONTRACTS, MANAGER_ENDPOINT, type ManagerConnectorStatus } from "../src/manager-service-contract.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

const { check, finish, passed, failed } = createSuite();
const root = mkdtempSync(join(tmpdir(), "managed-launch-fields-"));
const workspaceRoot = join(root, "workspace");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
writeFileSync(join(workspaceRoot, ".cotal", "agents", "probe.md"), "---\nname: probe\n---\nLaunch field seat.\n");
writeFileSync(join(workspaceRoot, ".cotal", "config.json"), JSON.stringify({ modelPolicy: { reviewer: { models: ["m-allowed"] } } }));
// Each seat writes the COTAL_MODEL_POLICY it was started with here, under its name.
const policyDir = mkdtempSync(join(root, "policy-"));
const space = `fields-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
saveSpaceAuth(authDir(workspaceRoot), auth);

const launches: LaunchOpts[] = [];
const corePath = join(import.meta.dirname, "../../../packages/core/dist/index.js");
// A real process joins with the identity and credential the Manager minted, so readiness is real
// and no installed harness is needed.
const child = `import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { CotalEndpoint } = await import(pathToFileURL(process.env.SMOKE_CORE).href);
const o = JSON.parse(process.env.SMOKE_LAUNCH);
(await import('node:fs')).writeFileSync(process.env.SMOKE_POLICY_DIR + '/' + o.name, process.env.COTAL_MODEL_POLICY ?? '-');
const ep = new CotalEndpoint({space:o.space,servers:o.servers,creds:readFileSync(o.creds,'utf8'),
 lifecycleUid:o.lifecycleUid,acceptedToken:o.acceptedToken,channels:[],consume:false,
 registerPresence:true,watchPresence:false,card:{id:o.id,name:o.name,kind:'agent'}});
ep.on('error',e=>console.error(e)); await ep.start(); setInterval(()=>{},1<<30);
`;
const stub = (name: string, extra: Partial<Connector>): Connector => ({
  kind: "connector", name, requires: ["node"], eventChannel, ...extra,
  buildLaunch: (o: LaunchOpts) => {
    launches.push(o);
    return { command: process.execPath, args: ["--input-type=module", "-e", child], env: { ...launchEnv(), SMOKE_CORE: corePath, SMOKE_LAUNCH: JSON.stringify(o), SMOKE_POLICY_DIR: policyDir } };
  },
});
registry.register(
  stub("launch-fields-probe", { supportsAskPermissions: true, supportsReasoningEvents: true }),
  stub("launch-fields-plain", {}),
);

/** The launch material a connector writes for `launch`, as the file the session reads. */
function material(launch: LaunchOpts): Record<string, unknown> {
  const env = materialEnv(launch, []);
  return JSON.parse(readFileSync(env[LAUNCH_MATERIAL_ENV]!, "utf8")) as Record<string, unknown>;
}
/** Whether the session's reader refuses material that carries `value` under `key`. */
function refusedOnRead(key: string, value: unknown): boolean {
  const path = join(mkdtempSync(join(root, "material-")), "material.json");
  writeFileSync(path, JSON.stringify({ servers: "nats://127.0.0.1:1", [key]: value }), { mode: 0o600 });
  try {
    readLaunchMaterial(path);
    return false;
  } catch (error) {
    return String(error).includes(`${key} that is not true`);
  }
}

function prepareClaude(): { config: string; logDir: string; restore(): void } {
  const bin = join(root, "bin"), config = join(root, "claude");
  const logDir = join(root, "claude-pty");
  for (const dir of [bin, config, logDir]) mkdirSync(dir);
  writeFileSync(join(workspaceRoot, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node" } } }));
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const { join } = require('node:path');
if (process.argv.includes('--version')) { console.log('2.1.311 (Claude Code)'); process.exit(0); }
const mode = process.argv[process.argv.indexOf('--permission-mode') + 1];
const log = join(${JSON.stringify(logDir)}, process.env.COTAL_NAME);
writeFileSync(log, JSON.stringify({ pid: process.pid, mode }) + '\\n');
process.stdin.setRawMode(true);
process.stdin.on('data', (key) => appendFileSync(log, key.toString('hex') + '\\n'));
const settings = join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
const accepted = existsSync(settings) && JSON.parse(readFileSync(settings, 'utf8')).skipDangerousModePermissionPrompt === true;
if (mode === 'bypassPermissions' && !accepted) {
  process.stdout.write('\\x1b[2J\\x1b[H  WARNING: Claude Code running in Bypass Permissions mode\\r\\n\\r\\n  In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands.\\r\\n\\r\\n  ❯ No, exit\\r\\n    Yes, I accept\\r\\n\\r\\n  Enter to confirm · Esc to cancel');
  setInterval(() => {}, 1 << 30);
} else if (mode === 'default' || (mode === 'bypassPermissions' && accepted)) {
  process.stdout.write('? for shortcuts\\r\\n');
  import(pathToFileURL(${JSON.stringify(corePath)}).href).then(async ({ CotalEndpoint, readLaunchMaterial, LAUNCH_MATERIAL_ENV }) => {
    const m = readLaunchMaterial(process.env[LAUNCH_MATERIAL_ENV]);
    const ep = new CotalEndpoint({space: process.env.COTAL_SPACE, servers: m.servers, creds: require('node:fs').readFileSync(m.creds, 'utf8'),
      lifecycleUid: process.env.COTAL_LIFECYCLE_UID, acceptedToken: process.env.COTAL_ACCEPTED_TOKEN,
      channels: [], consume: false, registerPresence: true, watchPresence: false,
      card: { id: process.env.COTAL_ID, name: process.env.COTAL_NAME, kind: 'agent' }});
    ep.on('error', (err) => console.error(err));
    await ep.start(); setInterval(() => {}, 1 << 30);
  });
} else process.exit(2);
`, { mode: 0o700 });
  const saved = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH ?? ""}`, CLAUDE_CONFIG_DIR: config });
  return { config, logDir, restore: () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } };
}

async function claudeStartup(ask: (op: string, args?: Record<string, unknown>) => ReturnType<typeof askManager>, config: string, logDir: string): Promise<void> {
  const spawnClaude = (identity: string, launchOptions?: Record<string, string>) => ask("start", {
    name: "probe", identity, agent: "claude", model: "claude-opus-5-5", events: false, ...(launchOptions ? { launchOptions } : {}),
  });
  const seatLog = (identity: string) => readFileSync(join(logDir, identity), "utf8").trim().split("\n");
  const t0 = performance.now();
  const blocked = await spawnClaude("blocked");
  const elapsedMs = Math.round(performance.now() - t0);
  const blocker = blocked.details?.find((detail) => detail.kind === STARTUP_BLOCKER_DETAIL_KIND);
  check("Claude's Bypass Permissions blocker settles in a few seconds", elapsedMs < 5000, { elapsedMs, blocked });
  check("the Manager control reply carries the blocker and exact seat lifecycle",
    !blocked.ok && blocked.code === "failed" && blocker?.blockerId === "claude-bypass-permissions" && blocker.name === "blocked" &&
    typeof blocker.lifecycleUid === "string" && blocker.lifecycleUid === blocked.request?.allocation?.lifecycleUid, blocked);
  check("the blocker tells the caller it is waiting without terminal commands",
    /waiting for you/.test(blocked.error ?? "") && !/`|cotal (attach|ps)/.test(blocked.error ?? ""), blocked.error);
  const [first, ...input] = seatLog("blocked");
  const seat = JSON.parse(first!);
  check("the bypass launch used the managed permission mode and received no key", seat.mode === "bypassPermissions" && input.length === 0, { seat, input });
  const ready = await spawnClaude("default-mode", { "permission-mode": "default" });
  check("an explicit permission-mode=default still joins", ready.ok && JSON.parse(seatLog("default-mode")[0]!).mode === "default", ready);
  await confirmationCells(config, blocked, ready, () => spawnClaude("after-confirmation"));
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, t0 + 16_500 - performance.now())));
  let alive = false;
  try { process.kill(seat.pid, 0); alive = true; } catch { /* a stopped seat fails the check */ }
  check("the blocked seat survives the startup confirmation bound and receives no key", alive && seatLog("blocked").length === 1);
}

async function confirmationCells(config: string, blocked: Awaited<ReturnType<typeof askManager>>, ready: Awaited<ReturnType<typeof askManager>>, relaunch: () => ReturnType<typeof askManager>): Promise<void> {
  const iid = blocked.managerInstanceId!;
  const allocation = blocked.request!.allocation!;
  const args = { name: allocation.name, lifecycleUid: allocation.lifecycleUid, blockerId: "claude-bypass-permissions" };
  const pin = { server: broker.servers, space, auth, tlsRequired: false };
  const operator = await mintControlInstrument(pin, "admin", iid);
  const outsider = newIdentity();
  const outsiderCaller = { owner: "local", actor: outsider.id, uid: mintLifecycleUid() };
  const outsiderCreds = await mintCreds(auth, outsider, "agent", { lifecycleUid: outsiderCaller.uid, capabilities: ["spawn"] });
  const operatorNc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: operator.creds, tls: false }) });
  const outsiderNc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: outsiderCreds, tls: false }) });
  const confirm = async (input: Record<string, unknown>, nc = operatorNc, caller: EpCaller = operator.epCaller) => {
    const command = "confirm-startup-blocker";
    return (await epCall(nc, space, { mode: "inst", instanceId: iid, epoch: blocked.managerEpoch! }, {
      endpoint: MANAGER_ENDPOINT, command, contract: MANAGER_CONTRACTS[command]!, caller, args: input,
    }, { deadlineMs: 5000, currentEpoch: async () => 0 })).reply;
  };
  const settings = join(config, "settings.json"), referent = join(config, "other.json");
  const old = '{\n  "theme": "dark",\n  "skipDangerousModePermissionPrompt" : false ,\n  "extra": {"skipDangerousModePermissionPrompt":false,"values":[1,2]}\n}\n';
  writeFileSync(settings, old);
  chmodSync(settings, 0o640);
  try {
    const noSeat = await confirm({ ...args, name: "absent" });
    const stale = await confirm({ ...args, lifecycleUid: mintLifecycleUid() });
    check("the confirmation refuses an unknown name and a stale lifecycle",
      noSeat.error?.code === "not-found" && stale.error?.code === "not-found" && readFileSync(settings, "utf8") === old, { noSeat, stale });
    const wrong = await confirm({ ...args, blockerId: "claude-login-method" });
    const defaultAllocation = ready.request!.allocation!;
    const defaultSeat = { ...args, name: defaultAllocation.name, lifecycleUid: defaultAllocation.lifecycleUid };
    const unblocked = await confirm(defaultSeat);
    check("the confirmation refuses a different blocker and a seat without a blocker",
      wrong.error?.code === "failed-precondition" && unblocked.error?.code === "failed-precondition" && readFileSync(settings, "utf8") === old, { wrong, unblocked });
    const stopped = (await epCall(operatorNc, space, { mode: "inst", instanceId: iid, epoch: blocked.managerEpoch! }, {
      endpoint: MANAGER_ENDPOINT, command: "despawn", contract: MANAGER_CONTRACTS.despawn!, caller: operator.epCaller,
      args: { graceful: false }, target: { mode: "any", owner: defaultAllocation.owner, actor: defaultAllocation.actor, lifecycleUid: defaultAllocation.lifecycleUid },
    }, { deadlineMs: 10000, currentEpoch: async () => 0 })).reply;
    const finished = await confirm(defaultSeat);
    check("the confirmation refuses a finished seat lifecycle without writing", stopped.ok && finished.error?.code === "not-found" && readFileSync(settings, "utf8") === old, { stopped, finished });
    const denied = await confirm(args, outsiderNc, outsiderCaller).then((r) => r.error?.code, (error: { code?: string }) => error.code);
    check("an agent with spawn authority cannot confirm", denied === "permission-denied" && readFileSync(settings, "utf8") === old, denied);
    writeFileSync(settings, "not json\n");
    const invalid = await confirm(args);
    check("confirmation refuses invalid settings without exposing the path or writing", invalid.error?.code === "failed-precondition" && !invalid.error.message.includes(settings) && readFileSync(settings, "utf8") === "not json\n", invalid);
    rmSync(settings);
    writeFileSync(referent, old);
    symlinkSync(referent, settings);
    const linked = await confirm(args);
    check("confirmation refuses a symlink without touching its target", linked.error?.code === "failed-precondition" && lstatSync(settings).isSymbolicLink() && readFileSync(referent, "utf8") === old, linked);
    rmSync(settings);
    mkdirSync(settings);
    const directory = await confirm(args);
    check("confirmation refuses a non-regular settings file", directory.error?.code === "failed-precondition" && lstatSync(settings).isDirectory(), directory);
    rmSync(settings, { recursive: true });
    writeFileSync(settings, old, { mode: 0o640 });
    const confirmed = await confirm(args);
    check("confirmation changes only the named key, preserves the mode and permits relaunch", confirmed.ok && (confirmed.data as { canRelaunch?: boolean }).canRelaunch === true &&
      readFileSync(settings, "utf8") === old.replace(" : false ,", " : true ,") && (lstatSync(settings).mode & 0o777) === 0o640, confirmed);
    const newSeat = await relaunch();
    check("the next default managed launch passes the bypass screen", newSeat.ok, newSeat);
    rmSync(settings);
    const created = await confirm(args);
    check("confirmation creates missing settings with mode 0600 and only its key", created.ok &&
      (lstatSync(settings).mode & 0o777) === 0o600 && JSON.stringify(JSON.parse(readFileSync(settings, "utf8"))) === '{"skipDangerousModePermissionPrompt":true}', created);
  } finally { await Promise.all([operatorNc.close(), outsiderNc.close()]); }
}
const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : [];

const broker = await bootBroker(auth);
const manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot });
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let claude: ReturnType<typeof prepareClaude> | undefined;
try {
  await setupSpaceStreams({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(workspaceRoot).identity });
  if (process.platform !== "win32") claude = prepareClaude();
  await manager.start();
  const { creds, epCaller } = await mintControlInstrument({ server: broker.servers, space, auth, tlsRequired: false }, "admin");
  const ask = (op: string, args?: Record<string, unknown>) => askManager({ versionSkew: (detail) => detail, roster: async () => [] }, space, broker.servers,
    op, args, { creds, epCaller, tls: false }, "owner", 30_000);
  const launch = (request: Omit<ManagedLaunchRequest, "persona">) => requestManagedLaunch({ persona: "probe", ...request }, (args) => ask("start", args));

  const status = await ask("managerStatus");
  const rows = (status.ok ? (status.data as { connectors: ManagerConnectorStatus[] }).connectors : []);
  const row = (agent: string) => rows.find((r) => r.agent === agent);
  check("status reports both declarations of a connector that makes them",
    row("launch-fields-probe")?.askPermissions === true && row("launch-fields-probe")?.reasoningEvents === true, status);
  check("status reports false for a connector that declares neither",
    row("launch-fields-plain")?.askPermissions === false && row("launch-fields-plain")?.reasoningEvents === false, rows);

  const asked = await launch({ agent: "launch-fields-probe", askPermissions: true, reasoningEvents: true });
  const askedLaunch = launches.at(-1);
  check("a launch with both fields joins", asked.ok, asked);
  check("the connector receives both fields as true", askedLaunch?.askPermissions === true && askedLaunch.reasoningEvents === true, askedLaunch);
  if (askedLaunch) {
    const config = configFromEnv({ ...materialEnv(askedLaunch, []), COTAL_SPACE: space, COTAL_NAME: askedLaunch.name, COTAL_LIFECYCLE_UID: askedLaunch.lifecycleUid });
    check("the session reads both from its launch material as plain booleans", config.askPermissions === true && config.reasoningEvents === true, config);
  }

  const plain = await launch({ agent: "launch-fields-probe" });
  const plainLaunch = launches.at(-1);
  check("a launch without the fields joins", plain.ok && plainLaunch !== askedLaunch, plain);
  check("its launch options carry neither field", plainLaunch !== undefined && !("askPermissions" in plainLaunch) && !("reasoningEvents" in plainLaunch), plainLaunch);
  if (plainLaunch) {
    const written = material(plainLaunch);
    check("its launch material carries neither field", !("askPermissions" in written) && !("reasoningEvents" in written), written);
    const config = configFromEnv({ ...materialEnv(plainLaunch, []), COTAL_SPACE: space, COTAL_NAME: plainLaunch.name, COTAL_LIFECYCLE_UID: plainLaunch.lifecycleUid });
    check("the session reads both as false", config.askPermissions === false && config.reasoningEvents === false, config);
  }
  check("the session refuses material that carries either field as anything but true",
    ["askPermissions", "reasoningEvents"].every((key) => [false, "true", 1].every((value) => refusedOnRead(key, value))));

  const secrets = agentCredsDir(workspaceRoot, space);
  for (const [label, request, refusal] of [
    ["askPermissions on a connector that does not declare it", { agent: "launch-fields-plain", askPermissions: true },
      "launch-fields-plain connector does not support asking before tool use (askPermissions)"],
    ["reasoningEvents on a connector that does not declare it", { agent: "launch-fields-plain", reasoningEvents: true },
      "launch-fields-plain connector does not support reasoning events (reasoningEvents)"],
    ["reasoningEvents on a launch without the event plane", { agent: "launch-fields-probe", reasoningEvents: true, events: false },
      "reasoningEvents needs the event plane"],
  ] as const) {
    const before = { launches: launches.length, files: files(secrets) };
    const refused = await launch(request);
    const error = refused.ok ? "" : String(refused.error);
    check(`${label} is refused, naming the reason`, !refused.ok && error.includes(refusal), refused);
    check(`${label} provisions nothing and launches nothing`,
      launches.length === before.launches && JSON.stringify(files(secrets)) === JSON.stringify(before.files), { before, after: files(secrets) });
  }
  const policyOf = (name: string | undefined) => (name && existsSync(join(policyDir, name)) ? readFileSync(join(policyDir, name), "utf8") : undefined);
  const governed = await launch({ agent: "launch-fields-plain", role: "reviewer", model: "m-allowed" });
  const governedLaunch = launches.at(-1);
  check("a seat whose role modelPolicy governs is started with COTAL_MODEL_POLICY naming the role",
    governed.ok && policyOf(governedLaunch?.name) === "reviewer", { governed, policy: policyOf(governedLaunch?.name) });
  if (governedLaunch) {
    const config = configFromEnv({ ...materialEnv(governedLaunch, []), COTAL_SPACE: space, COTAL_NAME: governedLaunch.name, COTAL_LIFECYCLE_UID: governedLaunch.lifecycleUid, COTAL_MODEL_POLICY: policyOf(governedLaunch.name) });
    check("...which its session reads as the policy it launched under, so it refuses set-model", config.modelPolicy === "reviewer", config);
  }
  check("a seat in no governed role is started without it", policyOf(plainLaunch?.name) === "-", policyOf(plainLaunch?.name));
  const bad = await ask("start", { name: "probe", agent: "launch-fields-probe", askPermissions: "yes" });
  check("a non-boolean askPermissions is refused by the spawn contract", !bad.ok, bad);
  if (claude) await claudeStartup(ask, claude.config, claude.logDir);
} catch (error) {
  check("the managed launch scenario ran to the end", false, error instanceof Error ? error.stack : error);
} finally {
  claude?.restore();
  await manager.stop({ withAgents: true });
  await delivery?.stop();
  await broker.stop();
}
check("every assertion ran", passed() + failed() === (process.platform === "win32" ? 20 : 36), { passed: passed(), failed: failed() });
finish();
