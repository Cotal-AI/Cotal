/**
 * One run's program identity from native `run-status`, against the real manager and the real
 * runtime host on an owned static-auth broker.
 *
 * Three seatless runs each log the `programHash` their own `run()` reports. The status hash of each
 * must equal that value and its full `run-ps` row. Then one run's program record is deleted and
 * another's is garbled, each through that run's own `run-driver` row. The missing record yields no
 * hash in the list or the status. The garbled one breaks the full list, which parses every run's
 * program, while the status of an unrelated run still answers with its unchanged hash, and the
 * garbled run's own status reports `programUnreadable` with its journal intact.
 *
 * A fourth run has steps, a branch and a choice, and is read while it waits in them. Its status carries the program's outline only when
 * the read asks for it, and that outline lists what the recorded source writes. A
 * run with no readable program has none, and a recorded program this Manager's validator refuses is
 * reported as `outlineUnreadable` beside its hash.
 *
 * Both reads also carry `startedBy`, the run admission's caller (SPEC 14.8). The reader that started
 * a run is told its four members and no other admitted member; a second owner, in the derived owner
 * form and holding the same read grant, is told nothing, with no key in any answer; and a run with
 * no admission record, or one whose record carries no caller, has none while the same answer still
 * carries it for a started run.
 *
 * A diagnostic inventory page carries the field inside what the page measures, and so does a journal
 * page: the rows a reader of the run's owner is answered are the rows that fit with the field
 * present, and a single row that fits without it and not with it is refused `resource-exhausted`, as
 * a row that fits neither already is. The page also counts what that field costs it: every call the
 * starter issues, the one that opens the admission store included. A record that also names a
 * `starter`, in either entity form, is readable and answers its caller; one whose starter is
 * malformed is unreadable and answers nothing, while the listing itself still answers.
 *
 * Lives under bin/smoke because it composes the manager AND the runtime.
 * Needs nats-server on PATH. Run: pnpm smoke:run-status-program-identity
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, headers } from "@nats-io/transport-node";
import { jetstream } from "@nats-io/jetstream";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

const home = mkdtempSync(join(tmpdir(), "cotal-run-identity-home-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = home;
process.env.COTAL_SKIP_CONNECTOR_SEED = "1";

const core = await import("@cotal-ai/core");
const workspace = await import("@cotal-ai/workspace");
const { Manager } = await import("@cotal-ai/manager");
// Importing the runtime is what registers the `cotal-lang` run host the manager resolves.
await import("@cotal-ai/runtime");
const { bootDeliveryDaemon } = await import("../../implementations/manager/smoke/_boot-delivery.js");
type RunStatusView = import("@cotal-ai/core").RunStatusView;
type RunListRow = import("@cotal-ai/core").RunListRow;
type RunListPage = import("@cotal-ai/core").RunListPage;
type RunListPageRow = import("@cotal-ai/core").RunListPageRow;
type EpCaller = import("@cotal-ai/core").EpCaller;
type EndpointReply = import("@cotal-ai/core").EndpointReply;

let failed = 0;
const c = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) console.log(`  ✓ ${name}`);
  else { failed++; console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? JSON.stringify(extra) : ""); }
};

// The manager writes each hosted log line to stderr as `run <id>: log <text>`.
const reported = new Map<string, string>();
const realError = console.error;
console.error = (...a: unknown[]) => {
  const line = a.map(String).join(" ");
  const m = /^run (\S+): log program (\S+)$/.exec(line);
  if (m) reported.set(m[1]!, m[2]!);
  realError(...a);
};

const program = (tag: string) => `const r = run();\nlog("program", r.programHash);\nlog("tag", "${tag}");\n`;
const SOURCES = { a: program("a"), b: program("b"), c: program("c") };
const STEPS = `${program("d")}const first = await race({
  quick: () => sleep("1s", { name: "quick" }),
  slow: () => sleep("1h", { name: "slow" }),
}, { name: "first" });
if (first.index === "slow") {
  await sleep("1s", { name: "never" });
}
`;
const REFUSED = `await turn(nobody, { name: "x" });\n`;

const space = `runidentity${core.mintLifecycleUid().slice(0, 8)}`;
const auth = await core.createSpaceAuth(space);
const root = mkdtempSync(join(tmpdir(), "cotal-run-identity-project-"));
mkdirSync(join(root, ".cotal"));
workspace.saveSpaceAuth(workspace.authDir(root), auth);
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const store = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(store, "server.conf"), core.serverConfig(auth, [auth], {
  transport: { kind: "plaintext" }, host: "127.0.0.1", port, storeDir: join(store, "js"),
}), { mode: 0o600 });
const broker = spawn("nats-server", ["-c", join(store, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker);
let manager: InstanceType<typeof Manager> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let nc: Awaited<ReturnType<typeof connect>> | undefined;
let otherNc: Awaited<ReturnType<typeof connect>> | undefined;
try {
  await awaitBrokerReady(() => core.isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await core.setupSpaceStreams({ servers, space, creds: await core.mintCreds(auth, core.newIdentity(), "provisioner") });
  workspace.recordMesh({ space, server: servers, root, mode: "auth", ts: new Date().toISOString() });
  delivery = await bootDeliveryDaemon({ space, servers, auth, reloadStoreIdentity: workspace.workspaceSecretStore(root).identity });
  manager = new Manager({ space, servers, runtime: "pty", workspaceRoot: root });
  await manager.start();

  const identity = core.newIdentity();
  const uid = core.mintLifecycleUid();
  const issued = { generation: core.mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: core.mintAcceptedToken() };
  const caller = { owner: core.DEV_OWNER, actor: identity.id, uid, generation: issued.generation } as EpCaller;
  const creds = await core.withIssuerSession({ servers, space, auth, tls: false }, (session) => core.mintCreds(auth, identity, "agent", {
    lifecycleUid: uid, capabilities: ["run"], expiresInSeconds: 600, issued,
    issuance: { mode: "issue", store: session.store, accepted: session.accepted, sources: [] },
  }));
  nc = await connect({ servers, ...core.standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  const service = await core.resolveService(nc, space, "manager", caller, { deadlineMs: 10_000 });
  const call = async (command: string, args: Record<string, unknown>): Promise<EndpointReply> =>
    (await core.invokeCommand(nc!, space, service, command, args, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
  const status = async (runId: string, extra: Record<string, unknown> = {}): Promise<RunStatusView> => {
    const r = await call("run-status", { runId, ...extra });
    if (!r.ok) throw new Error(`run-status ${runId}: ${JSON.stringify(r.error)}`);
    return r.data as RunStatusView;
  };
  const list = async (): Promise<Map<string, RunListRow>> => {
    const r = await call("run-ps", {});
    if (!r.ok) throw new Error(`run-ps: ${JSON.stringify(r.error)}`);
    return new Map((r.data as RunListRow[]).map((row) => [row.runId, row]));
  };

  console.log("1. three seatless runs complete, each logging the programHash its run() reports");
  const runs: Record<keyof typeof SOURCES, string> = { a: "", b: "", c: "" };
  for (const [name, source] of Object.entries(SOURCES) as [keyof typeof SOURCES, string][]) {
    const started = await call("run-start", { source, file: `${name}.cotal.js` });
    if (!started.ok) throw new Error(`run-start ${name}: ${JSON.stringify(started.error)}`);
    runs[name] = (started.data as { runId: string }).runId;
  }
  const done = async (runId: string): Promise<RunStatusView> => {
    for (let i = 0; i < 100; i++) {
      const view = await status(runId);
      if (view.status?.state === "completed" && reported.has(runId)) return view;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`run ${runId} did not complete with a logged programHash`);
  };
  const before = { a: await done(runs.a), b: await done(runs.b), c: await done(runs.c) };
  c("every run completed and its program reported a distinct programHash",
    new Set(Object.values(runs).map((id) => reported.get(id))).size === 3, Object.fromEntries(reported));

  console.log("2. the status hash is the hash the program reports and the one its full run-ps row carries");
  const rows = await list();
  for (const name of ["a", "b", "c"] as const) {
    const id = runs[name];
    c(`run ${name}: run-status programHash === run() programHash === run-ps programHash`,
      before[name].programHash !== undefined && before[name].programHash === reported.get(id) && before[name].programHash === rows.get(id)?.programHash
        && before[name].programUnreadable === undefined,
      { status: before[name].programHash, reported: reported.get(id), row: rows.get(id)?.programHash });
  }
  const paged = await status(runs.a, { journal: { offset: 0 } });
  c("a journal page carries the same programHash beside journalTotal",
    paged.programHash === before.a.programHash && paged.journalTotal === before.a.journal.length, { programHash: paged.programHash, journalTotal: paged.journalTotal });

  console.log("3. a run's status carries its program's outline when the read asks, and only then");
  const startedSteps = await call("run-start", { source: STEPS, file: "d.cotal.js" });
  if (!startedSteps.ok) throw new Error(`run-start d: ${JSON.stringify(startedSteps.error)}`);
  const stepsRun = (startedSteps.data as { runId: string }).runId;
  // The run stays inside its race for this suite's life: an outline is of the program, not of a
  // finished run. It is read once the race and both branches are journalled and nothing moves.
  const reached = async (): Promise<RunStatusView> => {
    for (let i = 0; i < 100; i++) {
      const view = await status(stepsRun);
      if (view.journal.filter((row) => row.kind === "step").length === 3) return view;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`run ${stepsRun} did not journal its race and both branches`);
  };
  const plain = await reached();
  const asked = await status(stepsRun, { outline: true });
  c("a read that does not ask has no outline", !("outline" in plain) && !("outlineUnreadable" in plain) && !("outline" in before.a), Object.keys(plain));
  c("a read that asks has an outline and no outlineUnreadable", Array.isArray(asked.outline) && asked.outline.length === 2 && asked.outlineUnreadable === undefined, asked.outline);
  const written = JSON.stringify((asked.outline ?? []).map(function shape(step: object): unknown {
    const { kind, name, branches } = step as { kind: string; name: string; branches?: { key: string | null; steps: object[] }[] };
    return branches === undefined ? `${kind}:${name}` : { [`${kind}:${name}`]: branches.map((b) => ({ [String(b.key)]: b.steps.map(shape) })) };
  }));
  c("it lists the race with both branches and the arm of the choice the run did not take",
    written === JSON.stringify([{ "race:first": [{ quick: ["sleep:quick"] }, { slow: ["sleep:slow"] }] }, { 'choice:first.index === "slow"': [{ then: ["sleep:never"] }] }]), written);
  c("every step the run journalled is a step the outline lists",
    asked.journal.length > 0 && asked.journal.every((row) => row.kind !== "step" || written.includes(`"${row.effect}:${row.name}"`)), asked.journal.map((row) => (row.kind === "step" ? row.step : row.kind)));
  c("the rest of the view is the view without it", JSON.stringify((({ outline: _o, ...rest }) => rest)(asked)) === JSON.stringify(plain));
  const askedPage = await status(stepsRun, { outline: true, journal: { offset: 0 } });
  c("a journal page that asks carries it beside journalTotal",
    JSON.stringify(askedPage.outline) === JSON.stringify(asked.outline) && askedPage.journalTotal === plain.journal.length, askedPage.journalTotal);
  c("a program with no step has an empty outline, not an absent one", JSON.stringify((await status(runs.a, { outline: true })).outline) === "[]");

  console.log("4. startedBy is the admission's caller, and only a reader of that owner is told it");
  // Two runs the started ones cannot show: one whose records exist with no admission beside them,
  // and one whose admission carries every other member and no caller. Each is written through the
  // narrowest credential that may write it, the run's own driver row and its one-shot admitter row.
  const seedRun = async (runId: string, holderPad = ""): Promise<number> => {
    const creds = await core.mintCreds(auth, core.newIdentity(), "run-driver", {
      runDriver: { endpoint: "manager", runId, takeoverId: core.newTakeoverId(), instanceId: service.responder.instanceId, epoch: 1 },
    });
    const writer = await connect({ servers, ...core.standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    try {
      const kv = await core.openRecordsBucket(writer, space);
      const at = Date.now();
      const observedSpecRevision = await core.createRunSpec(kv, "manager", runId, {
        pins: { seed: runId, startedAt: at, yieldEvery: 1, stepBudget: 1, effectCeiling: 1, languageVersion: "1" }, createdAt: at,
      });
      await core.writeRunStatus(kv, "manager", runId, { observedSpecRevision, state: "completed", holder: `fixture.${runId}${holderPad}`, epoch: 1, fencingToken: 1, journalHigh: 1, at });
      // The spec record's own revision, which is its sequence in the store the inventory walks.
      return observedSpecRevision;
    } finally { await writer.close(); }
  };
  // Published as raw bytes on purpose: createRunAdmission validates the record it is handed, and a
  // record with no caller is one of the states under test.
  const admitRaw = async (runId: string, extra: Record<string, unknown>): Promise<void> => {
    const admitCreds = await core.mintCreds(auth, core.newIdentity(), "run-admitter", { runAdmitter: { endpoint: "manager", runId } });
    const admitNc = await connect({ servers, ...core.standaloneConnectOpts({ creds: admitCreds, tls: false }), maxReconnectAttempts: 0 });
    try {
      const h = headers();
      h.set("Nats-Expected-Last-Subject-Sequence", "0");
      const body = JSON.stringify({
        version: 1, space, endpoint: "manager", runId, instanceId: service.responder.instanceId,
        ceiling: { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } },
        provenance: { kind: "operator", by: "run-status-program-identity.smoke", reason: "an admission fixture" },
        admittedAt: Date.now(), ...extra,
      });
      await jetstream(admitNc).publish(`$KV.${core.admissionBucket(space)}.${core.admissionKey("manager", runId)}`, new TextEncoder().encode(body), { headers: h });
    } finally { await admitNc.drain(); }
  };
  const unadmitted = "runnoadmission";
  const callerless = "runnocaller";
  await seedRun(unadmitted);
  await seedRun(callerless);
  await admitRaw(callerless, {});

  const mine = await status(runs.a);
  const myRows = await list();
  const admitted = { owner: caller.owner, actor: caller.actor, uid: caller.uid, generation: issued.generation };
  const same = (seen: unknown): boolean => JSON.stringify(seen) === JSON.stringify(admitted);
  c("a: run-status and the run-ps row of a run this reader started both carry the admitted caller's four members",
    same(mine.startedBy) && same(myRows.get(runs.a)?.startedBy), { status: mine.startedBy, row: myRows.get(runs.a)?.startedBy, admitted });

  const withheld = ["ceiling", "delegation", "provenance", "spawnExempt"];
  const keysAt = (value: unknown): string[] => (value === null || typeof value !== "object" ? [] : Object.keys(value as object));
  c("b: neither answer carries ceiling, delegation, provenance or spawnExempt, beside startedBy or inside it",
    withheld.every((field) => !JSON.stringify([mine, myRows.get(runs.a)]).includes(`"${field}"`))
      && keysAt(mine.startedBy).every((k) => ["owner", "actor", "uid", "generation"].includes(k))
      && keysAt(myRows.get(runs.a)?.startedBy).every((k) => ["owner", "actor", "uid", "generation"].includes(k)),
    { statusKeys: Object.keys(mine), rowKeys: Object.keys(myRows.get(runs.a) ?? {}), startedBy: keysAt(mine.startedBy) });

  // A second owner on this same mesh, in the derived owner form the wire contract fixes (SPEC 2),
  // holding the `run` capability and nothing more, so it reaches every read under its own
  // broker-attested triple. Nothing below is conditional on it: a fixture that cannot mint this
  // reader has not shown the audience rule, so it fails the suite instead of skipping its cells.
  const otherOwner = `u_${"c".repeat(26)}`;
  const otherIdentity = core.newIdentity();
  const otherUid = core.mintLifecycleUid();
  const otherIssued = { generation: core.mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: core.mintAcceptedToken() };
  const otherCaller = { owner: otherOwner, actor: otherIdentity.id, uid: otherUid, generation: otherIssued.generation } as EpCaller;
  const otherCreds = await core.withIssuerSession({ servers, space, auth, tls: false }, (session) => core.mintCreds(auth, otherIdentity, "agent", {
    principal: { owner: otherOwner, actor: otherIdentity.id },
    lifecycleUid: otherUid, capabilities: ["run"], expiresInSeconds: 600, issued: otherIssued,
    issuance: { mode: "issue", store: session.store, accepted: session.accepted, sources: [] },
  }));
  otherNc = await connect({ servers, ...core.standaloneConnectOpts({ creds: otherCreds, tls: false }), maxReconnectAttempts: 0 });
  const reader = otherNc;
  const otherService = await core.resolveService(reader, space, "manager", otherCaller, { deadlineMs: 10_000 });
  const otherCall = async (command: string, args: Record<string, unknown>): Promise<EndpointReply> =>
    (await core.invokeCommand(reader, space, otherService, command, args, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
  const otherStatus = await otherCall("run-status", { runId: runs.a });
  const otherPs = await otherCall("run-ps", {});
  const otherRow = otherPs.ok ? (otherPs.data as RunListRow[]).find((row) => row.runId === runs.a) : undefined;
  c("c: a reader of another owner holding the same read grant gets both answers with no startedBy key at all",
    core.isDerivedOwner(otherOwner) && otherOwner !== caller.owner
      && otherStatus.ok && otherPs.ok && otherRow !== undefined
      && !("startedBy" in (otherStatus.data as object)) && !("startedBy" in otherRow),
    { reader: otherOwner, status: otherStatus.ok ? Object.keys(otherStatus.data as object) : otherStatus.error, row: otherRow });

  const seeded = await list();
  c("d: a run with no admission record and a run whose record has no caller both have no startedBy, while the same answer still carries it for the run this reader started",
    seeded.has(unadmitted) && !("startedBy" in seeded.get(unadmitted)!)
      && seeded.has(callerless) && !("startedBy" in seeded.get(callerless)!)
      && same(seeded.get(runs.a)?.startedBy)
      && !("startedBy" in (await status(unadmitted))) && !("startedBy" in (await status(callerless))),
    { unadmitted: seeded.get(unadmitted), callerless: seeded.get(callerless), control: seeded.get(runs.a)?.startedBy });

  const baseStatusFields = ["runId", "endpoint", "spec", "status", "journal", "programHash"];
  const baseRowFields = ["runId", "endpoint", "state", "holder", "epoch", "journalHigh", "startedAt", "programHash"];
  const startedRow = myRows.get(runs.a)!;
  c("e: every field both answers carried before this one is still there with its own value",
    baseStatusFields.every((f) => f in mine) && baseRowFields.every((f) => f in startedRow)
      && mine.runId === runs.a && mine.endpoint === "manager" && mine.programHash === before.a.programHash
      && JSON.stringify(mine.spec) === JSON.stringify(before.a.spec) && JSON.stringify(mine.journal) === JSON.stringify(before.a.journal)
      && startedRow.state === "completed" && startedRow.programHash === before.a.programHash && typeof startedRow.startedAt === "number"
      && Object.keys(mine).filter((k) => !baseStatusFields.includes(k)).join() === "startedBy"
      && Object.keys(startedRow).filter((k) => !baseRowFields.includes(k)).join() === "startedBy",
    { statusKeys: Object.keys(mine), rowKeys: Object.keys(startedRow) });

  console.log("5. a diagnostic inventory page carries the same field, inside what the page measures");
  // Rows wide enough that the page stops on bytes well before its row limit, each admitted to this
  // reader, so the field rides every row the fit weighs rather than being added after it.
  const fatRuns: string[] = [];
  for (let i = 0; i < 6; i++) {
    const runId = `runinventory${i}`;
    await seedRun(runId, "p".repeat(15_000));
    await admitRaw(runId, { caller: admitted });
    fatRuns.push(runId);
  }
  const PAGE_CEILING = 65_536;
  const bytesOf = (reply: unknown): number => Buffer.byteLength(JSON.stringify(reply));
  const pageOf = async (invoke: typeof call, cursor?: string): Promise<EndpointReply> =>
    await invoke("run-ps", { page: { limit: 16, ...(cursor !== undefined ? { cursor } : {}) } });
  const myPageReply = await pageOf(call);
  const myPage = myPageReply.ok ? (myPageReply.data as RunListPage) : undefined;
  const itemOf = (p: RunListPage | undefined, runId: string): RunListPageRow | undefined => p?.items.find((row) => row.runId === runId);
  c("f: a page item of a run this reader started carries the startedBy its full-listing row carries, and a run with no admission record carries none",
    myPage !== undefined && same(itemOf(myPage, runs.a)?.startedBy)
      && JSON.stringify(itemOf(myPage, runs.a)?.startedBy) === JSON.stringify(myRows.get(runs.a)?.startedBy)
      && itemOf(myPage, unadmitted) !== undefined && !("startedBy" in itemOf(myPage, unadmitted)!)
      && itemOf(myPage, callerless) !== undefined && !("startedBy" in itemOf(myPage, callerless)!),
    { item: itemOf(myPage, runs.a)?.startedBy, row: myRows.get(runs.a)?.startedBy, unadmitted: itemOf(myPage, unadmitted) });

  const nextReply = myPage?.nextCursor === undefined ? undefined : await pageOf(call, myPage.nextCursor);
  const nextItem = nextReply?.ok === true ? (nextReply.data as RunListPage).items[0] : undefined;
  const withOneMore = myPage === undefined || nextItem === undefined
    ? undefined
    : bytesOf({ ...myPageReply, data: { ...myPage, items: [...myPage.items, nextItem] } });
  const fatItems = myPage === undefined ? [] : myPage.items.filter((row) => fatRuns.includes(row.runId));
  c("g: the page holds the rows from its offset that fit WITH the field, and keeps at least one while rows remain",
    myPageReply.ok && myPage !== undefined && myPage.stopReason === "bytes" && myPage.endObserved === false
      && myPage.nextCursor !== undefined && myPage.items.length >= 1
      && bytesOf(myPageReply) <= PAGE_CEILING && withOneMore !== undefined && withOneMore > PAGE_CEILING
      && fatItems.length >= 1 && fatItems.every((row) => same(row.startedBy)),
    { stopReason: myPage?.stopReason, items: myPage?.items.length, fat: fatItems.length, bytes: bytesOf(myPageReply), withOneMore });

  const otherPageReply = await pageOf(otherCall);
  const otherPage = otherPageReply.ok ? (otherPageReply.data as RunListPage) : undefined;
  c("h: the same page asked by a reader of another owner carries no startedBy on any item, and holds at least as many rows",
    otherPage !== undefined && otherPage.items.length >= 1 && otherPage.items.every((row) => !("startedBy" in row))
      && otherPage.items.length >= (myPage?.items.length ?? 0) && bytesOf(otherPageReply) <= PAGE_CEILING,
    { mine: myPage?.items.length, other: otherPage?.items.length, bytes: bytesOf(otherPageReply) });

  console.log("6. an admission that also names a starter still answers its caller, and a malformed one answers nothing");
  // The two entity forms the admission reader accepts, in the shapes its own cells use, and an
  // agent kind over a person key, which makes the whole record unreadable.
  const goodAgent = `ag_${"a".repeat(26)}`;
  const goodPerson = `u_${"b".repeat(26)}`;
  const starterRuns = { agent: "runadmitsagent", person: "runadmitsperson", malformed: "runadmitsbadentity" };
  const starters: Record<string, { kind: string; id: string }> = {
    [starterRuns.agent]: { kind: "agent", id: goodAgent },
    [starterRuns.person]: { kind: "person", id: goodPerson },
    [starterRuns.malformed]: { kind: "agent", id: goodPerson },
  };
  for (const [runId, starter] of Object.entries(starters)) {
    await seedRun(runId);
    await admitRaw(runId, { caller: admitted, starter });
  }
  // Every page of the inventory, since these runs are recorded after the wide rows above.
  const pageItems = async (invoke: typeof call): Promise<Map<string, RunListPageRow>> => {
    const seen = new Map<string, RunListPageRow>();
    let cursor: string | undefined;
    for (let i = 0; i < 16 && (i === 0 || cursor !== undefined); i++) {
      const reply = await pageOf(invoke, cursor);
      if (!reply.ok) throw new Error(`run-ps page: ${JSON.stringify(reply.error)}`);
      const page = reply.data as RunListPage;
      for (const row of page.items) seen.set(row.runId, row);
      if (page.endObserved) return seen;
      cursor = page.nextCursor;
    }
    throw new Error("the inventory walk did not reach its cut");
  };
  const starterRows = await list();
  const starterItems = await pageItems(call);
  const threeReads = async (runId: string): Promise<{ row: unknown; item: unknown; view: unknown }> => ({
    row: starterRows.get(runId)?.startedBy, item: starterItems.get(runId)?.startedBy, view: (await status(runId)).startedBy,
  });
  const carried = (r: { row: unknown; item: unknown; view: unknown }): boolean => same(r.row) && same(r.item) && same(r.view);
  const none = (r: { row: unknown; item: unknown; view: unknown }): boolean => r.row === undefined && r.item === undefined && r.view === undefined;
  const agentRead = await threeReads(starterRuns.agent);
  const personRead = await threeReads(starterRuns.person);
  const malformedRead = await threeReads(starterRuns.malformed);
  c("i: a record naming an agent starter is readable, so the run-ps row, the page item and the run-status view all carry its caller, while the record whose starter is malformed carries none in the same three answers",
    carried(agentRead) && none(malformedRead) && starterRows.has(starterRuns.malformed) && starterItems.has(starterRuns.malformed),
    { agent: agentRead, malformed: malformedRead, listed: starterRows.has(starterRuns.malformed) });
  const personAnswers = JSON.stringify([starterRows.get(starterRuns.person), starterItems.get(starterRuns.person), await status(starterRuns.person)]);
  c("j: a record naming a person starter answers the same way, and none of the three answers carries the starter itself",
    carried(personRead) && none(malformedRead) && !personAnswers.includes(`"starter"`) && !personAnswers.includes(goodPerson),
    { person: personRead, malformed: malformedRead });

  const otherRowsReply = await otherCall("run-ps", {});
  const otherStatusReply = await otherCall("run-status", { runId: starterRuns.agent });
  const otherItems = await pageItems(otherCall);
  const otherRows = otherRowsReply.ok ? (otherRowsReply.data as RunListRow[]) : [];
  const hidden = [starterRuns.agent, starterRuns.person].map((runId) => ({ runId, row: otherRows.find((r) => r.runId === runId), item: otherItems.get(runId) }));
  c("k: a reader of another owner gets those same two records with no startedBy in any of the three answers, while this reader's own answers carried it",
    otherRowsReply.ok && otherStatusReply.ok
      && hidden.every(({ row, item }) => row !== undefined && !("startedBy" in row) && item !== undefined && !("startedBy" in item))
      && !("startedBy" in (otherStatusReply.data as object)) && carried(agentRead) && carried(personRead),
    { status: otherStatusReply.ok ? Object.keys(otherStatusReply.data as object) : otherStatusReply.error, hidden });

  console.log("7. one row that fits without the field and not with it is refused, as one that fits neither already is");
  // Selected by a cursor pinned to that row, with the cut one sequence past it. Cursors are unsigned
  // continuation coordinates, so this names the row to read and claims nothing about the rows before
  // it. The cut sits past the row because a page whose cut IS the row ends its walk there and answers
  // with no continuation, while the host measures a row inside a page that carries one; calibrating
  // on the shorter shape sizes the row about two hundred bytes small. Last of the page cells, because
  // a walk that reaches this row refuses rather than passing it.
  const walkCursor = myPage?.nextCursor;
  if (walkCursor === undefined) throw new Error("the first inventory page returned no cursor to pin one row with");
  const pinnedCursor = (revision: number): string => {
    const fields = JSON.parse(Buffer.from(walkCursor, "base64url").toString("utf8")) as Record<string, unknown>;
    return Buffer.from(JSON.stringify({ ...fields, cutSeq: revision + 1, nextSeq: revision })).toString("base64url");
  };
  const onlyRow = async (invoke: typeof call, revision: number): Promise<EndpointReply> =>
    await invoke("run-ps", { page: { limit: 1, cursor: pinnedCursor(revision) } });
  // The field's own bytes, and the page's own bytes around one row without it, both measured on a row
  // already there and in that same shape.
  const wideRevision = starterItems.get(fatRuns[0]!)?.specRevision ?? 0;
  const wideMine = await onlyRow(call, wideRevision);
  const wideOther = await onlyRow(otherCall, wideRevision);
  const fieldBytes = bytesOf(wideMine) - bytesOf(wideOther);
  const pageOverhead = bytesOf(wideOther) - 15_000;
  // Half a field under the ceiling without it, so half a field over the ceiling with it.
  const boundaryRevision = await seedRun("runboundaryrow", "p".repeat(PAGE_CEILING - pageOverhead - Math.floor(fieldBytes / 2)));
  await admitRaw("runboundaryrow", { caller: admitted });
  const refusedRow = await onlyRow(call, boundaryRevision);
  const servedRow = await onlyRow(otherCall, boundaryRevision);
  const servedPage = servedRow.ok ? (servedRow.data as RunListPage) : undefined;
  c("l: the reader it is answered to is refused resource-exhausted for that single row, while the reader it is withheld from is answered the same row",
    fieldBytes > 0 && wideMine.ok && wideOther.ok
      && refusedRow.ok === false && refusedRow.error?.code === "resource-exhausted"
      && servedPage !== undefined && servedPage.items.length === 1 && servedPage.items[0]?.runId === "runboundaryrow"
      && !("startedBy" in (servedPage.items[0] ?? {})) && bytesOf(servedRow) <= PAGE_CEILING,
    { refused: refusedRow.ok ? "ok" : refusedRow.error, served: servedRow.ok ? bytesOf(servedRow) : servedRow.error, items: servedPage?.items.length, fieldBytes, pageOverhead });

  console.log("8. every storage call the starter makes is counted, the store it opens included");
  // A row costs its spec, its status, its revocation marker and one starter point read. The first row
  // of a request pays one more, for the open the starter does once, and a page that takes its own cut
  // pays one before any row. The walked page is the one cell g weighed: it stopped on bytes, so it
  // also read the row it then refused to carry.
  const ROW_CALLS = 4;
  const pinnedReads = wideMine.ok ? (wideMine.data as RunListPage).storageReads : undefined;
  c("m: a page of one row counts the open beside that row's four calls, and the walked page counts four for every row it read plus its cut and that open",
    pinnedReads === ROW_CALLS + 1 && myPage !== undefined
      && myPage.storageReads === ROW_CALLS * (myPage.items.length + 1) + 2,
    { pinned: pinnedReads, walked: myPage?.storageReads, served: myPage?.items.length });

  // Each record is rewritten through that run's own driver row, the narrowest credential that can
  // write it; the manager's instance id pins it as it pins a real drive.
  const asDriver = async <T>(runId: string, view: RunStatusView, fn: (kv: Awaited<ReturnType<typeof core.openRecordsBucket>>, key: string) => Promise<T>): Promise<T> => {
    const driver = core.newIdentity();
    const driverCreds = await core.mintCreds(auth, driver, "run-driver", {
      runDriver: { endpoint: "manager", runId, takeoverId: core.newTakeoverId(), instanceId: service.responder.instanceId, epoch: view.status?.epoch ?? 0 },
    });
    const dnc = await connect({ servers, ...core.standaloneConnectOpts({ creds: driverCreds, tls: false }), maxReconnectAttempts: 0 });
    try {
      return await fn(await core.openRecordsBucket(dnc, space), core.recordAtomicKey(core.RECORD_KINDS.program!, ["manager", runId]));
    } finally { await dnc.close(); }
  };

  console.log("9. a run whose program record is gone has no programHash, in the list or the status");
  await asDriver(runs.c, before.c, (kv, key) => kv.delete(key));
  const missing = await status(runs.c);
  const rowsAfterDelete = await list();
  c("run c: status has neither programHash nor programUnreadable, and its run-ps row has no programHash",
    !("programHash" in missing) && !("programUnreadable" in missing) && rowsAfterDelete.has(runs.c) && !("programHash" in rowsAfterDelete.get(runs.c)!),
    { status: missing.programHash, unreadable: missing.programUnreadable, row: rowsAfterDelete.get(runs.c) });
  c("run c: the rest of its view is unchanged", JSON.stringify({ ...missing }) === JSON.stringify((({ programHash: _h, ...rest }) => rest)(before.c)), { missing, before: before.c });

  console.log("10. a garbled program record breaks the full list, but no other run's status reads it");
  await asDriver(runs.b, before.b, (kv, key) => kv.put(key, new TextEncoder().encode(JSON.stringify({ v: 1, run: runs.b, source: SOURCES.b, at: 1, extra: true }))));
  const ps = await call("run-ps", {});
  c("run-ps, which parses every run's program, now refuses internal on run b's record",
    ps.ok === false && ps.error?.code === "internal" && String(ps.error?.message).includes("unknown field"), ps.ok ? "ok" : ps.error);
  const unrelated = await status(runs.a);
  c("run a: status still answers with the same programHash and the same view, so it read nothing of run b",
    JSON.stringify(unrelated) === JSON.stringify(before.a), { after: unrelated.programHash, before: before.a.programHash });
  const garbled = await status(runs.b);
  c("run b: status reports programUnreadable with the parse refusal and no programHash",
    !("programHash" in garbled) && typeof garbled.programUnreadable === "string" && garbled.programUnreadable.includes("unknown field"), garbled.programUnreadable);
  c("run b: endpoint, spec, status, revocation and journal are unchanged",
    garbled.endpoint === "manager" && JSON.stringify(garbled.spec) === JSON.stringify(before.b.spec) && JSON.stringify(garbled.status) === JSON.stringify(before.b.status)
      && garbled.revoked === undefined && garbled.revocationUnreadable === undefined && JSON.stringify(garbled.journal) === JSON.stringify(before.b.journal));

  console.log("11. no readable program, no outline; a program this Manager refuses is reported as such");
  const missingAsked = await status(runs.c, { outline: true });
  c("run c, whose program record is gone: neither outline nor outlineUnreadable", !("outline" in missingAsked) && !("outlineUnreadable" in missingAsked), Object.keys(missingAsked));
  const garbledAsked = await status(runs.b, { outline: true });
  c("run b, whose program record is garbled: programUnreadable, and neither outline nor outlineUnreadable",
    typeof garbledAsked.programUnreadable === "string" && !("outline" in garbledAsked) && !("outlineUnreadable" in garbledAsked), Object.keys(garbledAsked));
  await asDriver(stepsRun, plain, (kv, key) => kv.put(key, new TextEncoder().encode(JSON.stringify({ v: 1, run: stepsRun, source: REFUSED, at: 1 }))));
  const refused = await status(stepsRun, { outline: true });
  c("run d, rewritten to a program the validator refuses: its hash, outlineUnreadable naming the refusal, and no outline",
    /^sha256:/.test(refused.programHash ?? "") && refused.programHash !== plain.programHash && !("outline" in refused) && typeof refused.outlineUnreadable === "string" && refused.outlineUnreadable.length > 0
      && refused.programUnreadable === undefined && JSON.stringify(refused.journal) === JSON.stringify(plain.journal), { hash: refused.programHash, unreadable: refused.outlineUnreadable });

  // Last, because the padded record below is larger than one reply: every unpaged read of this run,
  // and the full listing that carries its holder, is over the broker's limit from here on.
  console.log("12. a journal page measures the field too, so its owner's reader is answered a smaller page, not a refusal");
  const SLEEPS = `${program("e")}${Array.from({ length: 6 }, (_, i) => `await sleep("1ms", { name: "s${i}" });\n`).join("")}`;
  const startedSleeps = await call("run-start", { source: SLEEPS, file: "e.cotal.js" });
  if (!startedSleeps.ok) throw new Error(`run-start e: ${JSON.stringify(startedSleeps.error)}`);
  const sleepRun = (startedSleeps.data as { runId: string }).runId;
  await done(sleepRun);
  const journalPageOf = async (invoke: typeof call): Promise<EndpointReply> => await invoke("run-status", { runId: sleepRun, journal: { offset: 0 } });
  const minePre = await journalPageOf(call);
  const otherPre = await journalPageOf(otherCall);
  const basis = minePre.ok ? (minePre.data as RunStatusView) : undefined;
  // The field's own byte cost, as the two readers' replies differ by it and by nothing else. The
  // record is then padded to sit that much more than half a field under the ceiling, so the rows
  // that fit without it are one more than the rows that fit with it.
  const field = !otherPre.ok || !minePre.ok ? undefined : bytesOf(minePre) - bytesOf(otherPre);
  const ceiling = Math.min(1_048_576, nc?.info?.max_payload ?? 0);
  const smallestRow = basis === undefined ? 0 : Math.min(...basis.journal.map((row) => bytesOf(row)));
  const recorded = basis?.status;
  if (field === undefined || basis === undefined || recorded === undefined)
    console.log("  cell n is not reached: one of the two paged reads was refused, or this run records no status");
  else if (basis.journal.length < 2 || field <= 0 || smallestRow < field - Math.floor(field / 2) || ceiling <= bytesOf(otherPre))
    console.log(`  cell n is not reached: ${JSON.stringify({ rows: basis.journal.length, field, smallestRow, ceiling, replyBytes: bytesOf(otherPre) })}`);
  else {
    const pad = ceiling - Math.floor(field / 2) - bytesOf(otherPre);
    // Written through this run's own driver row, as the program records above are, and written
    // whole rather than read back first: that row may write its records, not read the store.
    const driverCreds = await core.mintCreds(auth, core.newIdentity(), "run-driver", {
      runDriver: { endpoint: "manager", runId: sleepRun, takeoverId: core.newTakeoverId(), instanceId: service.responder.instanceId, epoch: recorded.epoch },
    });
    const dnc = await connect({ servers, ...core.standaloneConnectOpts({ creds: driverCreds, tls: false }), maxReconnectAttempts: 0 });
    try {
      const kv = await core.openRecordsBucket(dnc, space);
      const key = core.recordStatusKey(core.RECORD_KINDS.run, ["manager", sleepRun]);
      await kv.put(key, new TextEncoder().encode(JSON.stringify({ ...recorded, holder: `${recorded.holder}${"p".repeat(pad)}` })));
    } finally { await dnc.close(); }
    const minePage = await journalPageOf(call);
    const otherPage = await journalPageOf(otherCall);
    const mineView = minePage.ok ? (minePage.data as RunStatusView) : undefined;
    const otherView = otherPage.ok ? (otherPage.data as RunStatusView) : undefined;
    const oneRowMore = mineView === undefined
      ? undefined
      : bytesOf({ ...minePage, data: { ...mineView, journal: basis.journal.slice(0, mineView.journal.length + 1) } });
    c("n: the owner's reader is answered the rows that fit WITH the field, not a refusal, while the other owner's reply has no field and holds one row more",
      minePage.ok && otherPage.ok && mineView !== undefined && otherView !== undefined
        && same(mineView.startedBy) && !("startedBy" in otherView)
        && mineView.journal.length >= 1 && otherView.journal.length === mineView.journal.length + 1
        && mineView.journalTotal === otherView.journalTotal && mineView.journalTotal === basis.journal.length
        && bytesOf(minePage) <= ceiling && oneRowMore !== undefined && oneRowMore > ceiling,
      { mine: mineView?.journal.length, other: otherView?.journal.length, mineBytes: bytesOf(minePage), otherBytes: bytesOf(otherPage), oneRowMore, ceiling, field, pad,
        error: minePage.ok ? undefined : minePage.error });
  }
} catch (e) {
  failed++;
  console.log("  ✗ FAIL: the suite threw", (e as Error).stack ?? String(e));
} finally {
  console.error = realError;
  const cleanupErrors: unknown[] = [];
  for (const stop of [() => nc?.close(), () => otherNc?.close(), () => manager?.stop({ withAgents: true }), () => delivery?.stop(), () => killAndAwaitExit(broker)]) {
    try { await stop(); } catch (error) { cleanupErrors.push(error); }
  }
  releaseBroker();
  // The scratch is this suite's own, and nothing runs in it once the broker and manager are down.
  if (cleanupErrors.length === 0) for (const dir of [home, root, store]) rmSync(dir, { recursive: true, force: true });
  if (cleanupErrors.length) { failed++; console.log("  ✗ FAIL: owned fixture cleanup", cleanupErrors.map(String)); }
  console.log(JSON.stringify({ cleanup: cleanupErrors.length === 0 ? "complete" : "failed", brokerExitCode: broker.exitCode, brokerSignal: broker.signalCode, retainedScratch: cleanupErrors.length === 0 ? [] : [home, root, store] }));
}
console.log(failed === 0 ? "\nrun-status program identity: all cells passed" : `\nrun-status program identity: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
