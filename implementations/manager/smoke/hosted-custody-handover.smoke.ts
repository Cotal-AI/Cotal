/**
 * A hosted Manager hands its custodied seat to the next Manager of the same instance
 * (`implementations/manager/smoke/hosted-custody-handover.smoke.ts`).
 *
 * A real broker, auth service, delivery daemon and two hosted Managers on one root, one after the other in
 * this process, with one Pi seat on a local mock model. The first Manager spawns the seat and ends through
 * its own default stop, which releases a custodied seat. While no Manager runs, the custody store is read as
 * a census and one direct message goes to the seat. The second Manager starts on the same root, adopts the
 * seat by a protocol 2 claim, and a despawn through it ends the seat.
 *
 * Two forms:
 *  - live, with `--real-user-manager`: runs only in a unit of this login's user service manager and refuses
 *    to start otherwise. The seat is held by a custodian in a `cotal-seat-*` scope.
 *  - stand-in, without it: the user bus variables are removed before any Manager starts, so the seat runs in
 *    the first Manager's process and that Manager's stop ends it. No scope is started.
 *
 * Lines, live form:
 *  - L0 control: this process runs in a unit of this login's user service manager;
 *  - L1 the Pi seat runs and reads idle on the mesh;
 *  - L2 the seat has a custody reference, its parent is not this process, and its scope unit is active;
 *  - L3 a signed-in Manager writes the seat's record at launch, 0600, naming this instance and the lifecycle;
 *  - L4 after the first Manager's own default stop the seat runs with the same pid and start, its scope is
 *    active, and its released reference names it;
 *  - L5 with no Manager running, the same custodian holds the live child for this Manager instance and lifecycle;
 *  - L6 the next Manager holds the seat under the same name, lifecycle, pid and start, by a protocol 2 claim,
 *    with its scope still active;
 *  - L7 one direct message sent while no Manager ran reaches the seat once;
 *  - L8 a despawn through the next Manager ends the seat and its scope and removes its record and released
 *    reference;
 *  - G  guard: the login lists as many `cotal-seat-*` units after the run as before it.
 * Lines, stand-in form:
 *  - S0 control: the user bus variables were removed before any Manager started;
 *  - L1 as above;
 *  - S2 the seat runs in the Manager's process with no custody reference, and the Manager's default stop ends it;
 *  - G  as above, read with the bus environment saved before the removal; not reached where no first count
 *    can be read, failed where a later one cannot.
 * A line after one it depends on that did not pass is NOT REACHED, which fails the suite.
 *
 * systemctl is read from /usr/bin or /bin, never through PATH. Processes are read by the pids the Manager
 * reports, with their start tokens; the suite sends no signal and plants no file. In its last step, after
 * every Manager it started has stopped, it asks the user service manager to stop a `cotal-seat-*` unit only
 * when that unit is one it recorded by its exact name and is still listed, and it prints how many it stopped.
 */
import { createRequire } from "node:module";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  CotalEndpoint, invokeCommand, issuedUserCaller, mintCreds, mintLifecycleUid, newIdentity, resolveService, setupSpaceStreams, standaloneConnectOpts, submitAndFollowGoal,
  type AgentHandle, type Presence,
} from "@cotal-ai/core";
import { drainSeats, processStartToken, processStatFields } from "@cotal-ai/seat";
import "../../../extensions/pi/dist/index.js";
import * as authPkg from "../../auth/dist/index.js";
import { startHostedAuthFixture } from "../../auth/smoke/_hosted-auth-fixture.js";
import { nativeRemoteManager } from "./_native-remote-manager.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { readReleasedSeatReference, readSeatRecord, seatRecordPath } from "../src/resume.js";

const live = process.argv.includes("--real-user-manager");
const repoRoot = resolve(import.meta.dirname, "../../..");
const piBinDir = process.env.COTAL_SMOKE_PI_BIN_DIR ?? join(repoRoot, "extensions", "pi", "node_modules", ".bin");
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_SKIP_ASSIST = "1";
process.env.COTAL_NO_UPDATE_CHECK = "1";
process.argv[1] = join(repoRoot, "bin", "dist", "cotal.js");
process.execArgv = [];

const LIVE = [
  "L0 control: this process runs in a unit of this login's user service manager",
  "L1 the Pi seat runs and reads idle on the mesh",
  "L2 the seat has a custody reference, its parent is not this process, and its scope unit is active",
  "L3 a signed-in Manager writes the seat's record at launch, 0600, naming this instance and the lifecycle",
  "L4 after the first Manager's own default stop the seat runs with the same pid and start, its scope is active, and its released reference names it",
  "L5 with no Manager running, the same custodian holds the live child for this Manager instance and lifecycle",
  "L6 the next Manager holds the seat under the same name, lifecycle, pid and start, by a protocol 2 claim, with its scope still active",
  "L7 one direct message sent while no Manager ran reaches the seat once",
  "L8 a despawn through the next Manager ends the seat and its scope and removes its record and released reference",
  "G guard: the login lists as many cotal-seat units after the run as before it",
] as const;
const STAND_IN = [
  "S0 control: the user bus variables were removed before any Manager started",
  "S2 the seat runs in the Manager's process with no custody reference, and the Manager's default stop ends it",
] as const;
type Line = typeof LIVE[number] | typeof STAND_IN[number];
const LINES: readonly Line[] = live ? LIVE : [STAND_IN[0], LIVE[1], STAND_IN[1], LIVE[9]];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, boolean | number | string | null>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const passed = (line: Line) => graded.get(line) === true;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(fn: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (fn()) return true; await wait(150); }
  return fn();
}

const cgroupOf = (pid: number | "self"): string | undefined => {
  try { return readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").find((row) => row.startsWith("0::"))?.slice(3); }
  catch { return undefined; }
};
// The machine's own bus, read before anything is removed: the unit count always uses it.
const systemctl = ["/usr/bin/systemctl", "/bin/systemctl"].find((path) => existsSync(path));
const busEnv = { PATH: "/usr/bin:/bin", ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
const userctl = (args: string[]) => systemctl && busEnv.XDG_RUNTIME_DIR
  ? spawnSync(systemctl, ["--user", ...args], { env: busEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 })
  : undefined;
const seatUnits = (): string[] | undefined => {
  const listed = userctl(["list-units", "--all", "--no-legend", "--plain", "cotal-seat-*"]);
  return listed?.status === 0 ? listed.stdout.split("\n").map((row) => row.trim().split(/\s+/)[0] ?? "").filter(Boolean) : undefined;
};
const unitActive = (unit: string): boolean => {
  const shown = userctl(["show", "--property=ActiveState", "--value", unit]);
  return shown?.status === 0 && shown.stdout.trim() === "active";
};

const own = cgroupOf("self");
const inUserUnit = own !== undefined && /\/user@\d+\.service\//.test(own) && /\.(scope|service)$/.test(own);
const unitsBefore = seatUnits();
if (live) {
  if (!inUserUnit || unitsBefore === undefined) {
    console.log(`REFUSED no user service manager answers here {"inUserUnit":${inUserUnit},"listed":${unitsBefore !== undefined}}`);
    process.exit(1);
  }
  grade(LIVE[0], true, { inUserUnit });
} else {
  delete process.env.XDG_RUNTIME_DIR;
  delete process.env.DBUS_SESSION_BUS_ADDRESS;
  grade(STAND_IN[0], process.env.XDG_RUNTIME_DIR === undefined && process.env.DBUS_SESSION_BUS_ADDRESS === undefined, { removed: true });
}
/** Units this run recorded by exact name, for the last step only. */
const recordedUnits = new Set<string>();

const scratch = mkdtempSync(join(tmpdir(), "cotal-hosted-custody-handover-"));
const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, COTAL_HOME: process.env.COTAL_HOME, PATH: process.env.PATH, COTAL_SEAT_ROOT: process.env.COTAL_SEAT_ROOT };
const home = join(scratch, "home"), config = join(scratch, "config"), cotalHome = join(scratch, "cotal-home"), seatRoot = join(scratch, "seats");
for (const dir of [home, config, cotalHome, seatRoot]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, COTAL_HOME: cotalHome, COTAL_SEAT_ROOT: seatRoot });
process.env.PATH = [piBinDir, saved.PATH ?? ""].join(delimiter);

/** A model that answers every request with one short reply, and records the last user text of each. */
async function startMockModel(): Promise<{ url: string; userTexts: string[]; close(): Promise<void> }> {
  const userTexts: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { raw += chunk; });
    req.on("end", () => {
      const path = (req.url ?? "").replace(/\?.*$/, "");
      if (req.method === "GET" && path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-6.2-sol", object: "model", owned_by: "mock", created: 0 }] }));
        return;
      }
      if (req.method !== "POST" || !path.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
      const messages = ((JSON.parse(raw || "{}") as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? []);
      const text = (content: unknown): string => typeof content === "string" ? content
        : Array.isArray(content) ? content.map((part) => typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : "").join("\n") : "";
      userTexts.push(text(messages.filter((m) => m.role === "user").at(-1)?.content));
      const base = { id: `chatcmpl_${Date.now()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "gpt-6.2-sol" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, userTexts,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

const model = await startMockModel();
const piAgentDir = join(home, ".pi", "agent");
mkdirSync(piAgentDir, { recursive: true, mode: 0o700 });
writeFileSync(join(piAgentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always", compaction: { enabled: false }, retry: { enabled: false } }));
writeFileSync(join(piAgentDir, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: model.url, api: "openai-completions", apiKey: "mock-key",
  compat: { supportsDeveloperRole: false }, models: [{ id: "gpt-6.2-sol", reasoning: true, input: ["text"] }] } } }));

const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
const pair = await generateKeyPair("EdDSA", { extractable: true });
const jwk = { ...(await exportJWK(pair.publicKey)), kid: "hosted-custody-handover-idp", alg: "EdDSA", use: "sig" };
const idp = createServer((q, s) => {
  if (q.url !== "/api/auth/jwks") { s.writeHead(404).end(); return; }
  s.setHeader("content-type", "application/json");
  s.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;

const fx = await startHostedAuthFixture("hosted-custody-handover", 1);
const acc = fx.accounts[0]!;
const name = "handover_seat";
let authService: Awaited<ReturnType<typeof authPkg.startAuthService>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let ctlMgr: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let first: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let second: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let firstStopped = false, secondStopped = false;
let callerNc: NatsConnection | undefined;
let sender: CotalEndpoint | undefined;
let fatal = false;
type Held = { id: string; lifecycleUid: string; handle: AgentHandle & { reference?: { kind: string; id: string }; custody?: () => Promise<{ protocol: number; gen?: number }> } };
const agentsOf = (m: { manager: unknown }) => (m.manager as unknown as { agents: Map<string, Held> }).agents;

try {
  writeFileSync(join(acc.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });
  const userRoot = realpathSync(mkdtempSync(join(scratch, "ws-user-")));
  const controlRoot = realpathSync(mkdtempSync(join(scratch, "ws-ctl-")));
  mkdirSync(join(userRoot, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(userRoot, ".cotal", "agents", `${name}.md`),
    `---\nname: ${name}\nmodel: mock/gpt-6.2-sol\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nYou are ${name}. Reply concisely.\n`);
  const ownerSecret = (await authPkg.loadOwnerSecret(acc.store, acc.space))!;
  const owner = authPkg.deriveOwnerForIdpSubject(ownerSecret, origin, "owner");
  authPkg.grantActor(acc.stateDir, { owner, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise"], allowSubscribe: ["general"], allowPublish: ["general"] });
  authPkg.grantActor(acc.stateDir, { owner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"] });
  const idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject("owner").setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);
  const remoteAuthority = await import("../src/remote-authority.js");
  const controlState = remoteAuthority.loadOrCreateRemoteManagerIdentity(controlRoot, acc.space);
  const assignment = { v: 1 as const, space: acc.space, accountPublicKey: acc.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };

  await setupSpaceStreams({ space: acc.space, servers: fx.servers, creds: await mintCreds(acc.auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space: acc.space, servers: fx.servers, auth: acc.auth, reloadStoreIdentity: acc.store.identity });
  authService = await authPkg.startAuthService({
    context: { accountPublicKey: acc.accountPublicKey, lifecycleUid: mintLifecycleUid() },
    space: acc.space, servers: fx.servers, stateDir: acc.stateDir, store: acc.store, storeIdentity: acc.store.identity,
    publicFace: { port: 0, trustedProxy: false },
    platformControl: { observeAssignment: async () => assignment },
  });
  authPkg.saveAuthServiceInfo(acc.stateDir, { url: authService.url, cap: authService.cap, pid: process.pid });
  const service = authService;
  const humanCall = async (request: any) => {
    const res = await fetch(`${service.publicUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }) });
    const body = await res.json() as any;
    if (!res.ok) throw new Error(`authority refused ${request.kind}`);
    return body;
  };
  const controlCall = (request: any) =>
    service.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: acc.space, accountPublicKey: acc.accountPublicKey, assignmentRevision: 1, request });
  const hosted = async () => {
    const m = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: userRoot, exchangeUrl: service.publicUrl!, execution: "runtime", hostedCustody: true, call: humanCall });
    Object.assign(m.remote, remoteAuthority.remotePresenceKeeperAuthority({ state: m.state, owner: m.owner, call: humanCall, maintain: humanCall }));
    return m;
  };
  ctlMgr = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: controlRoot, exchangeUrl: service.publicUrl!, execution: "none", call: controlCall });
  first = await hosted();
  const m1 = first;

  const res = await fetch(`${service.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ idpToken, actor: "launcher", view: "manager-caller", managerInstanceId: m1.state.instanceId }) });
  const launcherToken = (await res.json() as { token: string }).token;
  const ncOpts = standaloneConnectOpts({ bearer: launcherToken, sentinelCreds: acc.sentinelCreds, tls: false });
  callerNc = await connect({ servers: fx.servers, ...ncOpts });
  const nc = callerNc;
  const epCaller = await issuedUserCaller(nc, acc.space, String(ncOpts.name), { owner, actor: "launcher", uid: (decodeJwt(launcherToken) as any).act.lifecycleUid });
  const svc = await resolveService(nc, acc.space, "manager", epCaller, { instanceId: m1.state.instanceId });
  // The direct message's sender: an operator endpoint of this account, with no presence, consumer or watch.
  sender = new CotalEndpoint({ space: acc.space, servers: fx.servers, creds: await mintCreds(acc.auth, newIdentity(), "operator"),
    channels: [], consume: false, registerPresence: false, watchPresence: false, card: { name: "sender", kind: "endpoint" } });
  sender.on("error", () => {});
  await sender.start();

  // Idle presence can precede the launch record. The Manager writes it before settling the spawn goal.
  const spawned = await submitAndFollowGoal(nc, acc.space, "manager", epCaller, 45_000,
    (signal) => invokeCommand(nc, acc.space, svc, "spawn", { name, agent: "pi", model: "mock/gpt-6.2-sol", events: false }, { deadlineMs: 30_000, signal }));
  const idle = spawned.reply.ok === true && await until(() => agentsOf(m1).get(name)?.handle.status() === "running" &&
    m1.manager["ep"].getRoster().some((p: Presence) => p.card.name === name && p.status === "idle"), 30_000);
  grade(LIVE[1], idle, { spawned: spawned.reply.ok === true, idle });
  if (!idle) throw Object.assign(new Error("idle"), { code: "SEAT_NOT_IDLE" });

  const held = agentsOf(m1).get(name)!;
  const pid = held.handle.pid!;
  const start = processStartToken(pid);
  const parent = Number(processStatFields(pid)?.[1]);
  const reference = held.handle.reference;
  const unit = reference ? `cotal-seat-${held.lifecycleUid}-${reference.id}.scope` : undefined;
  if (unit) recordedUnits.add(unit);

  if (!live) {
    await m1.manager.stop();
    firstStopped = true;
    const ended = start !== undefined && await until(() => processStartToken(pid) !== start, 15_000);
    grade(STAND_IN[1], reference === undefined && parent === process.pid && ended, { reference: reference !== undefined, parentIsManager: parent === process.pid, ended });
  } else {
    grade(LIVE[2], reference !== undefined && parent > 1 && parent !== process.pid && unit !== undefined && unitActive(unit),
      { reference: reference !== undefined, parentIsManager: parent === process.pid, active: unit !== undefined && unitActive(unit) });
    const recordFile = seatRecordPath(userRoot, acc.space, name);
    const record = readSeatRecord(userRoot, acc.space, name);
    const mode = existsSync(recordFile) ? statSync(recordFile).mode & 0o777 : null;
    grade(LIVE[3], record !== undefined && mode === 0o600 && record.instanceId === m1.state.instanceId && record.agent.identity.lifecycleUid === held.lifecycleUid,
      { record: record !== undefined, mode: mode === null ? null : mode.toString(8) });

    if (passed(LIVE[2])) {
      await m1.manager.stop();
      firstStopped = true;
      const stoppedAt = Date.now();
      const released = readReleasedSeatReference(userRoot, acc.space, name);
      const alive = start !== undefined && processStartToken(pid) === start;
      grade(LIVE[4], alive && unitActive(unit!) && released?.id === reference!.id && released.lifecycleUid === held.lifecycleUid,
        { alive, active: unitActive(unit!), released: released !== undefined });

      if (passed(LIVE[4])) {
        const census = await drainSeats(seatRoot);
        const entry = census.find((e) => e.id === reference!.id);
        const sameHold = entry?.instanceId === m1.state.instanceId && entry.lifecycleUid === held.lifecycleUid;
        grade(LIVE[5], entry?.state === "held" && sameHold && entry.childPid === pid && entry.custodianPid === parent,
          { listed: entry !== undefined, state: entry?.state ?? null, sameHold });

        const token = `handover-${randomBytes(6).toString("hex")}`;
        await sender.unicastAttributed(held.id, `${token} reply ack`);

        second = await hosted();
        const m2 = second;
        const adopted = await until(() => agentsOf(m2).get(name) !== undefined, 30_000) ? agentsOf(m2).get(name)! : undefined;
        console.log(`INFO gap from the first Manager's stop to the next Manager holding the seat: ${Date.now() - stoppedAt} ms`);
        const claim = adopted?.handle.custody ? await adopted.handle.custody().catch(() => undefined) : undefined;
        const same = adopted?.handle.pid === pid && processStartToken(pid) === start && adopted.lifecycleUid === held.lifecycleUid;
        grade(LIVE[6], same && claim?.protocol === 2 && unitActive(unit!), { held: adopted !== undefined, same, protocol: claim?.protocol ?? null, active: unitActive(unit!) });

        if (passed(LIVE[6])) {
          await until(() => model.userTexts.some((text) => text.includes(token)), 90_000);
          await wait(5_000);
          const seen = model.userTexts.filter((text) => text.includes(token)).length;
          grade(LIVE[7], seen === 1, { seen });

          const svc2 = await resolveService(nc, acc.space, "manager", epCaller, { instanceId: m2.state.instanceId });
          const r = await invokeCommand(nc, acc.space, svc2, "despawn", { graceful: true }, { deadlineMs: 60_000, target: { mode: "owner", owner, actor: name, lifecycleUid: held.lifecycleUid } });
          const ended = start !== undefined && await until(() => processStartToken(pid) !== start, 30_000);
          const unitGone = await until(() => !(seatUnits() ?? [unit!]).includes(unit!), 15_000);
          // The record and released reference go when the retirement is confirmed, which can follow the reply.
          const filesGone = await until(() => !existsSync(seatRecordPath(userRoot, acc.space, name)) && readReleasedSeatReference(userRoot, acc.space, name) === undefined, 30_000);
          const recordLeft = !filesGone && existsSync(seatRecordPath(userRoot, acc.space, name));
          const refLeft = !filesGone && readReleasedSeatReference(userRoot, acc.space, name) !== undefined;
          grade(LIVE[8], r.reply.ok === true && ended && unitGone && !recordLeft && !refLeft, { despawned: r.reply.ok === true, ended, unitGone, recordLeft, refLeft });
        }
      }
    }
  }
} catch (error) {
  fatal = true;
  const code = (error as { code?: unknown } | undefined)?.code;
  console.log(`FATAL ${error instanceof Error ? error.name : "error"} code=${typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : "none"}`);
} finally {
  await sender?.stop().catch(() => {});
  await callerNc?.drain().catch(() => callerNc?.close());
  if (second && !secondStopped) { await second.manager.stop({ withAgents: true }).catch(() => {}); secondStopped = true; }
  if (first && !firstStopped) await first.manager.stop({ withAgents: true }).catch(() => {});
  await ctlMgr?.manager.stop({ withAgents: true }).catch(() => {});
  await authService?.close().catch(() => {});
  await delivery?.stop().catch(() => {});
  await fx.close().catch(() => {});
  await new Promise<void>((r) => idp.close(() => r()));
  await model.close().catch(() => {});
  // Last step: a unit this run recorded by exact name that is still listed is stopped through the user
  // service manager. Nothing else is touched.
  let unitsStopped = 0;
  for (const unit of recordedUnits) {
    if (!(seatUnits() ?? []).includes(unit)) continue;
    if (userctl(["stop", unit])?.status === 0) unitsStopped++;
  }
  console.log(`INFO cotal-seat units this run stopped by exact name after every Manager stopped: ${unitsStopped}`);
  rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}

const guard = LIVE[9];
if (unitsBefore !== undefined) {
  const unitsAfter = seatUnits();
  grade(guard, unitsAfter !== undefined && unitsAfter.length === unitsBefore.length, { before: unitsBefore.length, after: unitsAfter?.length ?? null });
}

let ok = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const value = graded.get(line);
  if (value === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
  else if (value) ok++;
  else failed++;
}
console.log(`hosted-custody-handover (${live ? "live" : "stand-in"}): ${ok} passed, ${failed} failed, ${notReached} not reached`);
process.exit(failed === 0 && notReached === 0 && !fatal ? 0 : 1);
