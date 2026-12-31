/**
 * Who can start an agent that runs without a terminal and without asking (`Connector.needsFullAccess`),
 * for each choice of this computer's user (`cotal host full-access`).
 *
 * The first part gives the decision a stand-in for the Manager, so that every kind of caller meets every
 * choice, also those a small mesh can't show: an open mesh, an agent that is being stopped, a revoked run.
 * The second part is live: a broker with static auth, the real Manager and its served spawn door, a real
 * workflow run and real credentials, one of a person and one of an agent that this Manager runs. Only the
 * agent program is a stand-in, which joins and idles. The wake of a sleeping agent is in
 * `sleep-wake.smoke.ts`, and a resume after an update in `preserve-state.smoke.ts`.
 *
 * Run: pnpm smoke:full-access-start   (needs nats-server and node on PATH; Linux)
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "@nats-io/transport-node";
import {
  createSpaceAuth, mintCreds, newIdentity, mintLifecycleUid, standaloneConnectOpts, setupSpaceStreams, principalKey,
  DEV_OWNER, epCall, invokeCommand, resolveService, readGoalResult, registry,
  type Connector, type EpCaller, type IssuedCaller, type LaunchOpts, type Runtime,
} from "@cotal-ai/core";
import { agentLifecycleSecretFilePaths, authDir, fullAccessChoice, fullAccessPath, recordMesh, saveSpaceAuth, setFullAccess, trustProject, workspaceSecretStore } from "@cotal-ai/workspace";
import "@cotal-ai/runtime";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { decideFullAccess, type LaunchCaller } from "../src/full-access.js";
import { Manager } from "../src/manager.js";
import { MANAGER_CONTRACTS, MANAGER_ENDPOINT } from "../src/manager-service-contract.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { childlessRuntime } from "./_childless-runtime.js";

if (process.platform !== "linux") skipSuite("the restart fixture reads process births from /proc");
const { check, finish } = createSuite();
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), STUB = join(repoRoot, "implementations", "manager", "smoke", "e2e-stub.mjs");
const dir = mkdtempSync(join(tmpdir(), "cotal-full-access-start-")), workspaceRoot = join(dir, "ws"), home = join(dir, "home");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
mkdirSync(home, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(dir, "config");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (done: () => boolean, ms = 30_000): Promise<boolean> => { for (const end = Date.now() + ms; !done(); await wait(50)) if (Date.now() > end) return false; return true; };
const unreadable = (): void => { mkdirSync(dirname(fullAccessPath()), { recursive: true }); writeFileSync(fullAccessPath(), "{ not json"); };

const FULL = { "permission-mode": "bypassPermissions" };
const launches: { name: string; fullAccess: unknown }[] = [];
let asked: (() => void) | undefined, forkRecord: string | undefined;
const connector: Connector = {
  kind: "connector", name: "full-stub", requires: ["node"], supportsResume: true, resumeTranscript: { find: () => { throw new Error("nothing is looked up here"); } },
  // A conversation carried from another computer opens in a terminal, as Claude Code's does on Linux and macOS.
  needsFullAccess: (o) => { asked?.(); return o.launchOptions?.["permission-mode"] === FULL["permission-mode"] && o.carried === undefined; },
  buildLaunch: (o: LaunchOpts) => {
    launches.push({ name: o.name, fullAccess: o.fullAccess });
    return { command: "node", args: [STUB], ...(o.carried ? { resumeRecordPath: forkRecord } : {}), env: { COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_CREDS: String(o.creds), COTAL_ID: String(o.id), COTAL_NAME: o.name, PATH: process.env.PATH ?? "", ...(o.lifecycleUid ? { COTAL_LIFECYCLE_UID: o.lifecycleUid } : {}) } };
  },
};

{
  const id = newIdentity().id, uid = mintLifecycleUid(), caller: EpCaller = { owner: DEV_OWNER, actor: id, uid };
  const agent = { name: "lead", id, lifecycleUid: uid, terminalizing: false, handle: { status: () => "running" } };
  const run = { admission: { runId: "run-1" }, hosted: true }, hosting = (revoked?: object) => ({ admission: async () => ({ revoked }) });
  const mesh = (over: object = {}, seat: object = {}): Manager => ({
    meshMode: "static", agents: new Map([["lead", { ...agent, ...seat }]]), managedPrincipal: (a: { id: string }) => principalKey(DEV_OWNER, a.id).key,
    staticSpawnBound: async () => ({ kind: "bounded" }), spawnRun: async () => undefined, runHosting: undefined, ...over,
  }) as unknown as Manager;
  const other: EpCaller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
  const fails = async (): Promise<never> => { throw new Error("no answer"); };
  const callers: [string, "proven" | "unproven", Manager, LaunchCaller][] = [
    ["an agent this Manager runs", "proven", mesh(), { caller }],
    ["such an agent on a mesh with user sign-in", "proven", mesh({ meshMode: "user", staticSpawnBound: async () => ({ kind: "exempt" }) }), { caller }],
    ["a run this Manager drives", "proven", mesh({ spawnRun: async () => run, runHosting: hosting() }), { caller: other }],
    ["a run that another computer drives, admitted and not revoked", "unproven", mesh({ spawnRun: async () => ({ ...run, hosted: false }), runHosting: hosting() }), { caller: other }],
    ["nobody, as in a recovery", "unproven", mesh(), { caller: undefined }],
    ["a person, or anyone else this Manager doesn't run", "unproven", mesh(), { caller: other }],
    ["an agent on an open mesh", "unproven", mesh({ meshMode: "open" }), { caller }],
    ["an earlier life of an agent", "unproven", mesh(), { caller: { ...caller, uid: mintLifecycleUid() } }],
    ["an agent whose process ended", "unproven", mesh({}, { handle: { status: () => "exited" } }), { caller }],
    ["an agent that is being stopped", "unproven", mesh({}, { terminalizing: true }), { caller }],
    ["an agent that this Manager handed to a runtime on another computer", "unproven", mesh({}, { handedOff: true }), { caller }],
    ["such an agent on a mesh with user sign-in", "unproven", mesh({ meshMode: "user", staticSpawnBound: async () => ({ kind: "exempt" }) }, { handedOff: true }), { caller }],
    ["an agent whose issued rights no longer hold", "unproven", mesh({ staticSpawnBound: async () => ({ kind: "none", reason: "its credential ended" }) }), { caller }],
    ["an agent whose rights can't be read", "unproven", mesh({ staticSpawnBound: fails }), { caller }],
    ["a revoked run", "unproven", mesh({ spawnRun: async () => run, runHosting: hosting({ reason: "stopped" }) }), { caller: other }],
    ["a run whose state can't be read", "unproven", mesh({ spawnRun: async () => run, runHosting: { admission: fails } }), { caller: other }],
    ["a run its host refuses", "unproven", mesh({ spawnRun: async () => ({ refused: "revoked" }) }), { caller: other }],
  ];
  const launch = { name: "full", space: "smoke", launchOptions: FULL } as LaunchOpts;
  const decide = (manager: Manager, asks: LaunchCaller, opts = launch): Promise<string> => decideFullAccess(manager, connector, opts, { ...asks, preflight: true }).then(String, (error: Error) => error.message);
  const choices: [string, () => void, (kind: string) => boolean, RegExp][] = [
    ["nobody decided", () => setFullAccess("undecided"), (kind) => kind === "proven", /^Nobody has allowed Full access/],
    ["it is allowed", () => setFullAccess("allowed"), () => true, /./],
    ["it is set to Never", () => setFullAccess("never"), () => false, /set to Never/],
    ["the choice can't be read", unreadable, () => false, /can't be read/],
  ];
  for (const [when, choose, starts, refusal] of choices) {
    choose();
    for (const [who, kind, manager, asks] of callers) {
      const answer = await decide(manager, asks), may = starts(kind);
      check(`where ${when}, a start by ${who} ${may ? "goes ahead" : "is refused"}`, may ? answer === "true" : refusal.test(answer), answer);
    }
    check(`where ${when}, an agent that asks starts as before`, await decide(mesh(), { caller: undefined }, { ...launch, launchOptions: { "permission-mode": "auto" } }) === "undefined");
  }
  // The choice is read last, so one that changes while the caller is looked up still counts.
  setFullAccess("undecided");
  const late = await decide(mesh({ staticSpawnBound: async () => { setFullAccess("never"); return { kind: "bounded" }; } }), { caller });
  check("a Never that arrives while the caller is looked up counts", /set to Never/.test(late), late);
  setFullAccess("undecided");
}

registry.register(connector);
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
const persona = (name: string, body = "launchOptions:\n  permission-mode: bypassPermissions\n"): void => writeFileSync(join(workspaceRoot, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nagent: full-stub\n${body}---\n`);
persona("lead", "capabilities: [spawn, run]\n");
persona("asks", "");
for (const name of ["one", "two", "three", "flagged", "by_run", "kept", "back", "late", "carried"]) persona(name);
trustProject(workspaceRoot);

const space = `full-${randomUUID().slice(0, 8)}`, auth = await createSpaceAuth(space), broker = await bootBroker(auth);
saveSpaceAuth(authDir(workspaceRoot), auth);
recordMesh({ space, server: broker.servers, root: workspaceRoot, mode: "auth", ts: new Date().toISOString() });
type Nc = Awaited<ReturnType<typeof connect>>;
type Row = { id: string; lifecycleUid: string; handle: { pid?: number; status(): string }; issued?: { generation: string }; restart?: { recovering: boolean; armed: boolean } };
type Reply = { ok?: boolean; data?: Record<string, unknown>; error?: { message?: string } };
const log: string[] = [], print = console.error;
let manager: Manager | undefined, delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined, personNc: Nc | undefined, leadNc: Nc | undefined;
try {
  console.error = (...args: unknown[]) => { log.push(args.map(String).join(" ")); print(...args); };
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(workspaceRoot).identity });
  manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot });
  await manager.start();
  childlessRuntime((manager as unknown as { runtime: Runtime }).runtime, join(dir, "childless"), (spec) => spec.command === "node" && spec.args.length === 1 && spec.args[0] === STUB);
  const agents = (manager as unknown as { agents: Map<string, Row> }).agents;
  const running = (name: string): Promise<boolean> => until(() => agents.get(name)?.handle.status() === "running" && launches.some((l) => l.name === name));

  // A person at a terminal, with an operator's credential.
  const personId = newIdentity(), person: EpCaller = { owner: DEV_OWNER, actor: personId.id, uid: mintLifecycleUid() };
  personNc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, personId, "control-caller-admin", { lifecycleUid: person.uid }), tls: false }), maxReconnectAttempts: 0 });
  const said = (error: unknown): Reply => ({ ok: false, error: { message: (error as Error).message } });
  const args = (name: string, extra: object = {}) => ({ name, cwd: repoRoot, events: false, ...extra });
  const byPerson = (name: string, extra: object = {}, id = randomUUID().replaceAll("-", "").padEnd(43, "p")): Promise<Reply> =>
    epCall(personNc!, space, { mode: "one" }, { endpoint: MANAGER_ENDPOINT, command: "spawn", contract: MANAGER_CONTRACTS.spawn, caller: person, id, args: args(name, extra) }, { deadlineMs: 20_000, currentEpoch: async () => 0 })
      .then((r) => r.reply as Reply, said);

  // An agent of this computer, with the credential its own start gave it.
  const led = await manager.startAgent({ name: "lead", events: false });
  check("control: an agent that asks starts on a computer where nobody decided", led.ok && await running("lead") && launches[0]?.fullAccess === undefined, { led, launches });
  const row = agents.get("lead")!, lead = { owner: DEV_OWNER, actor: row.id, uid: row.lifecycleUid, generation: row.issued!.generation } as IssuedCaller;
  leadNc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: readFileSync(agentLifecycleSecretFilePaths(workspaceRoot, space, "lead", lead.uid).creds, "utf8"), tls: false }), maxReconnectAttempts: 0 });
  const service = await resolveService(leadNc, space, MANAGER_ENDPOINT, lead, { deadlineMs: 8_000 });
  const invoke = (command: string, input: Record<string, unknown>): Promise<Reply> => invokeCommand(leadNc!, space, service, command, input, { deadlineMs: 30_000, currentEpoch: async () => 0 }).then((r) => r.reply as Reply, said);
  const byLead = (name: string, extra: object = {}): Promise<Reply> => invoke("spawn", args(name, extra));

  const refused = async (label: string, reason: RegExp, name: string, start: () => Promise<{ ok?: boolean; error?: unknown }>): Promise<void> => {
    const before = launches.length, reply = await start(), said = typeof reply.error === "string" ? reply.error : (reply.error as { message?: string } | undefined)?.message ?? "";
    check(`${label}, and nothing starts`, reply.ok === false && reason.test(said) && launches.length === before && !agents.has(name), reply);
  };
  const starts = async (label: string, name: string, start: () => Promise<{ ok?: boolean }>): Promise<void> => {
    const reply = await start(), up = reply.ok === true && await running(name);
    check(label, up && launches.find((l) => l.name === name)?.fullAccess === true, { reply, launches });
  };
  const nobody = /Nobody has allowed Full access for Claude Code on this computer yet\. Run `cotal host full-access allow` there once, then start the agent again\. Use the COTAL_HOME of this Manager/;

  check("this computer starts undecided", fullAccessChoice() === "undecided");
  await refused("a person's start is refused with the command to run", nobody, "one", () => byPerson("one"));
  await refused("a flag in the request gives nothing", nobody, "flagged", () => byPerson("flagged", { launchOptions: { ...FULL, fullAccess: true } }));
  await refused("a start nobody asks for, as at boot, is refused", nobody, "one", () => manager!.startAgent({ name: "one", events: false }));
  {
    // Only the receiver of carried conversations and the agent's own record of what it took over are stand-ins. The start before anything is
    // provisioned and the launch itself both hear of the conversation.
    const held = manager as unknown as { transcripts?: object }, before = held.transcripts, claim = { sha256: "0".repeat(64), source: "session-1", sourceHost: "elsewhere", stagedAt: new Date().toISOString(), path: join(dir, "carried.jsonl") };
    let spent = 0;
    forkRecord = join(dir, "fork.json");
    writeFileSync(forkRecord, JSON.stringify({ source: claim.source, transcriptSha256: claim.sha256 }));
    held.transcripts = { peek: () => claim, consume: () => { spent++; return claim; }, stop: () => {} };
    const carried = await manager.startAgent({ name: "carried", events: false, resume: claim.source, resumeClaim: "claim", resumeAgent: connector.name });
    held.transcripts = before;
    check("a carried conversation, which opens in a terminal, needs no yes", carried.ok && await running("carried") && spent === 1 && launches.at(-1)?.fullAccess === undefined, { carried, spent, launches });
  }
  const asks = await byPerson("asks");
  check("control: the same person starts an agent that asks", asks.ok === true && await running("asks") && launches.at(-1)?.fullAccess === undefined, asks);
  await starts("an agent of this computer starts one", "one", () => byLead("one"));
  check("and the Manager's log says who started it and by which rule", log.some((line) => /- one: starts with Full access, started by agent lead, under the automation rule/.test(line)), log.slice(-5));
  await refused("that start gives a person nothing", nobody, "two", () => byPerson("two"));

  const program = 'await spawn("by_run");\n';
  for (const end = Date.now() + 15_000; Date.now() < end; await wait(200)) if (!/unavailable|not ready/i.test(JSON.stringify((await invoke("run-resume", { runId: `run-${"0".repeat(32)}` })).error ?? {}))) break;
  let started: Reply = {};
  await starts("a workflow run of this computer starts one", "by_run", async () => started = await invoke("run-start", { source: program, file: "full.cotal.js" }));
  // The step ends well only once the agent has joined, and the run only after its step.
  let run: { status?: { state?: string }; journal?: { step?: string; state?: string; outcome?: string }[] } | undefined;
  for (const end = Date.now() + 60_000; Date.now() < end && !["completed", "failed"].includes(run?.status?.state ?? ""); await wait(200)) run = (await invoke("run-status", { runId: started.data?.runId })).data;
  check("and its spawn step ends well", run?.status?.state === "completed" && run.journal?.some(({ step, state }) => /by_run/.test(step ?? "") && state === "settled") === true, run);
  const manifest = { apiVersion: "cotal-launch/v1", space, runId: "full-manifest", agents: [{ name: "listed", agent: "full-stub", subscribe: [], allowSubscribe: [], allowPublish: [], hash: "full", launchOptions: FULL }] };
  // This is the method behind the command. It hands on no caller, so whoever asks counts for nothing.
  await refused("the method behind a manifest launch starts none, though it is called in an agent's name", nobody, "listed", () => (manager as unknown as { opLaunch(args: object, caller: string, admin: boolean): Promise<Reply> }).opLaunch({ runId: "full-manifest", name: "listed", spec: manifest }, principalKey(lead.owner, lead.actor).key, false));

  // It crashes. Its parent still runs, and nobody asks for the restart.
  const crash = async (name: string): Promise<{ pid?: number; launched: number; logged: number; armed: boolean }> => {
    const armed = await until(() => agents.get(name)?.restart?.armed === true), pid = agents.get(name)?.handle.pid;
    const at = { pid, launched: launches.length, logged: log.length, armed };
    if (pid) process.kill(pid, "SIGKILL");
    return at;
  };
  await starts("an agent of this computer starts one that is restarted after a crash", "kept", () => byLead("kept", { supervise: { restarts: 3, windowMs: 60_000 } }));
  const kept = await crash("kept"), gone = await until(() => !agents.has("kept"));
  check("where nobody decided, the restart is refused though the agent that started it still runs", kept.armed && gone && launches.length === kept.launched && agents.get("lead")?.handle.status() === "running" && log.slice(kept.logged).some((line) => /^! kept: supervised restart failed/.test(line) && nobody.test(line)), { gone, kept, log: log.slice(kept.logged), launches });

  setFullAccess("never");
  await refused("Never refuses a person", /set to Never/, "two", () => byPerson("two"));
  await refused("Never refuses an agent of this computer", /set to Never/, "two", () => byLead("two"));
  unreadable();
  await refused("a choice that can't be read refuses an agent of this computer", /can't be read/, "two", () => byLead("two"));

  setFullAccess("allowed");
  await starts("once it is allowed, a person starts one", "two", () => byPerson("two"));
  await starts("so does a start nobody asks for", "three", () => manager!.startAgent({ name: "three", events: false }));
  await starts("and one that is restarted after a crash", "back", () => byPerson("back", { supervise: { restarts: 3, windowMs: 60_000 } }));
  const back = await crash("back"), up = await until(() => { const now = agents.get("back"); return now !== undefined && now.handle.pid !== back.pid && now.restart?.recovering === false; });
  check("the restart goes ahead and is decided anew", back.armed && up && launches.length === back.launched + 1 && launches.at(-1)?.fullAccess === true, { up, back, log: log.slice(back.logged), launches });

  // The launch passes its first check, and the person says Never before the program starts.
  const before = launches.length, goalId = randomUUID().replaceAll("-", "").padEnd(43, "l");
  let times = 0;
  asked = () => { if (++times === 2) setFullAccess("never"); };
  const accepted = await byPerson("late", {}, goalId);
  const ctx = (manager as unknown as { goalWriterComponent: { goalWriter: { ctx: Parameters<typeof readGoalResult>[0] } } }).goalWriterComponent.goalWriter.ctx;
  let result: Awaited<ReturnType<typeof readGoalResult>>;
  for (const end = Date.now() + 30_000; accepted.ok && result === undefined && Date.now() < end; await wait(200)) result = await readGoalResult(ctx, { endpoint: MANAGER_ENDPOINT, caller: person, goalId });
  asked = undefined;
  check("a Never that arrives between the check and the start still stops it", times >= 2 && /set to Never/.test(JSON.stringify(accepted.ok ? result : accepted)) && launches.length === before && await until(() => !agents.has("late")), { times, accepted, result });
} finally {
  console.error = print;
  setFullAccess("undecided");
  await leadNc?.drain().catch(() => leadNc?.close());
  await personNc?.drain().catch(() => personNc?.close());
  await manager?.stop({ withAgents: true }).catch(() => {});
  await delivery?.stop().catch(() => {});
  await broker.stop();
  rmSync(dir, { recursive: true, force: true });
}
finish();
