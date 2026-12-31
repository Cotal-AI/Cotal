import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock } from "node:test";
import { mintLifecycleUid, newIdentity, type AgentHandle, type RemoteRetainedAgentValidationRequest } from "@cotal-ai/core";
import { launchSeat } from "@cotal-ai/seat";
import { makeSeatRoot, privateUserHome } from "@cotal-ai/smoke-kit";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { saveIdpSession } from "../../auth/src/login.js";
import { pinManagerAuthorityRoute } from "../../auth/src/manager-authority-route.js";
import { cotalAuthProvider } from "../../auth/src/provider.js";
import { withIdpSessionDir } from "../../auth/src/session-context.js";
import { Manager, type ManagedAgent, type ManagerOptions } from "../src/manager.js";
import { preservationOf } from "../src/preservation.js";
import { remoteRetainedAgentValidationRequest, retainedAgentAuthority } from "../src/remote-authority.js";
import { retainedRetry } from "../src/released-adoption-retry.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";
import { readReleasedSeatReference, readSeatRecord, removeReleasedSeatReference, writeReleasedSeatReference, writeSeatRecord } from "../src/resume.js";

const space = "released-retries";
const owner = `u_${"a".repeat(26)}`;
const proof = `sha256:${"a".repeat(64)}`;
const startTime = Date.UTC(2026, 11, 26);
const secret = "released-seat-fixture";
const digest = createHash("sha256").update(secret).digest("hex");
const plainRefusal = "agent exchange refused: unknown agent or wrong secret - if this agent should exist, respawn it (`cotal spawn`) to rotate its grant";

class ReleasedSeatManager extends Manager {
  useCurrentRegistration(instanceId: string): void {
    this.userMode = true;
    this.managerInstanceId = instanceId;
    this.managerServeIdentity = newIdentity();
  }
  bindService(epoch: number): void {
    this["servePlane"].serviceServe = { handle: {}, nc: { isClosed: () => false }, grant: { epoch } } as never;
  }
  listed(): Map<string, ManagedAgent> {
    return this.agents;
  }
}

async function seed(root: string, instanceId: string, name: string, id = "c".repeat(32)) {
  const lifecycleUid = mintLifecycleUid();
  const store = workspaceSecretStore(root);
  const paths = agentLifecycleSecretFilePaths(root, space, name, lifecycleUid);
  const configPath = join(root, `${name}.md`);
  writeFileSync(configPath, secret, { mode: 0o600 });
  for (const path of [paths.actorToken, paths.sentinelCreds])
    await store.put(agentSecretKeyForFile(path, space), secret);
  const file = (path: string) => ({ kind: "file" as const, path, sha256: digest });
  writeSeatRecord(root, {
    version: "cotal-seat-record/v1", instanceId, crashes: [], agent: {
      space, name, identity: { mode: "user", owner, actor: name, lifecycleUid,
        actorToken: file(paths.actorToken), sentinelCredential: file(paths.sentinelCreds),
        health: { kind: "file", path: paths.health } },
      launch: { connector: "pi", runtime: "pty", cwd: root,
        source: { kind: "persona", ref: name, configPath, configSha256: digest }, allowSubscribe: [], events: false },
      dependencies: [configPath], spawner: "operator", startedAt: new Date().toISOString(),
    },
  });
  // Unless a case starts a seat of this ID, there is no custodian record or exit proof for the reference.
  writeReleasedSeatReference(root, space, name, { version: "cotal-released-seat/v1", lifecycleUid, kind: "pty", id });
}

type Mode = "host 403" | "unreadable 403" | "host 403 then 429" | "429 with Retry-After" | "429 without Retry-After" | "valid 200" | "overlapping valid 200" | "a call during each scan" | "503" | "no answer" | "sign-in 403" | "sign-in 429 until a date" | "refused for good" | "refused after it ended" | "unknown to the service" | "a reference that cannot be read at first" | "a folder that cannot be read at first" | "a folder above that cannot be read at first";

let port = 9000;
/** Answers the sign-in and Manager requests in this process. An HTTP client's own timers would run on the
 *  fake clock and disturb the Manager's. */
function service(mode: Mode, during: { validation?: (actor: string) => Promise<void> }) {
  const requests: { at: number; actor: string }[] = [];
  // A sign-in is remembered by address, so each case has its own.
  const url = `http://127.0.0.1:${++port}`;
  const answer = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (String(input) === `${url}/api/auth/token`) {
      if (mode.startsWith("sign-in")) {
        requests.push({ at: Date.now() - startTime, actor: "" });
        if (mode === "sign-in 403") return new Response("refused", { status: 403 });
        return new Response("refused", { status: 429, headers: { "Retry-After": new Date(Date.now() + 400_000).toUTCString() } });
      }
      const payload = Buffer.from(JSON.stringify({ sub: "fixture", exp: startTime / 1000 + 86_400 })).toString("base64url");
      return Response.json({ token: `eyJhbGciOiJub25lIn0.${payload}.fixture` });
    }
    assert.equal(String(input), `${url}/manager-service-authority`);
    const { request } = JSON.parse(String(init?.body)) as { request: RemoteRetainedAgentValidationRequest };
    assert.equal(request.kind, "manager-retained-agent-validation");
    assert.equal(request.registrationProof, proof);
    requests.push({ at: Date.now() - startTime, actor: request.target.actor });
    await during.validation?.(request.target.actor);
    if (mode === "unreadable 403") return new Response(plainRefusal, { status: 403 });
    if (mode === "host 403" || mode === "host 403 then 429" && requests.length <= 1) return Response.json({ error: plainRefusal }, { status: 403 });
    if (mode.startsWith("429") || mode === "host 403 then 429") {
      const retryAfter = mode === "429 with Retry-After" ? "120" : mode === "host 403 then 429" ? "60" : undefined;
      return new Response(mode === "429 without Retry-After" ? "too many refused exchanges" : JSON.stringify({ error: "too many refused exchanges" }),
        { status: 429, headers: retryAfter ? { "Retry-After": retryAfter } : {} });
    }
    if (mode === "503") return new Response("unavailable", { status: 503 });
    if (mode.startsWith("refused") || mode === "unknown to the service") {
      const { space, actor, instanceId, managerLifecycleUid, requestId, registrationProof, serveEpoch, target } = request;
      return Response.json({ v: 1, kind: "manager-retained-agent-refusal", space, owner, actor, instanceId, managerLifecycleUid,
        requestId, registrationProof, serveEpoch, target, reason: mode === "unknown to the service" ? "unknown-lifecycle" : target.actor === "two" ? "superseded" : mode === "refused after it ended" ? "revoked" : "retired" });
    }
    if (mode === "no answer") throw new TypeError("fetch failed", { cause: { code: requests.length <= 2 ? "ECONNRESET" : "ECONNREFUSED" } });
    const { space, actor, instanceId, managerLifecycleUid, requestId, registrationProof, serveEpoch, target } = request;
    return Response.json({ v: 1, space, owner, actor, instanceId, managerLifecycleUid, requestId, registrationProof, serveEpoch, target,
      kind: request.kind, authority: { ...target, scope: [], allowSubscribe: [], allowPublish: [] } });
  };
  return { answer, requests, url };
}

async function measure(mode: Mode) {
  const root = mkdtempSync(join(tmpdir(), "cotal-released-retries-"));
  const store = workspaceSecretStore(root);
  const dir = userAuthStateDir(root, space);
  const during: { validation?: (actor: string) => Promise<void> } = {};
  const { answer, url, requests } = service(mode, during);
  mock.method(globalThis, "fetch", answer);
  const idpUrl = `${url}/api/auth`;
  const state = { v: 1 as const, space, instanceId: mintLifecycleUid(), lifecycleUid: mintLifecycleUid(), identities: {
    supervisor: newIdentity(), executor: newIdentity(), serve: newIdentity(), goalWriter: newIdentity(), sessionLedger: newIdentity(),
  } };
  const prepared: string[] = [], asked: string[] = [];
  const remoteAuthority = {
    ...state, owner, agentBearerExchangeUrl: `${url}/exchange`,
    validateRetainedAgent: async ({ owner, actor, lifecycleUid, actorToken, sentinelCreds }) => {
      const request = remoteRetainedAgentValidationRequest(state, "cli", proof, 1, { owner, actor, lifecycleUid }, actorToken, sentinelCreds);
      const result = await withIdpSessionDir(root, () => cotalAuthProvider.validateRemoteRetainedAgent!({ store, dir, request }));
      return retainedAgentAuthority(result, request);
    },
    prepareAgentRetirement: async ({ target }) => {
      prepared.push(target.actor);
      if (prepared.length === 1 || mode === "refused after it ended") throw new Error("the service is restarting");
    },
    actors: { serve: "serve" } as NonNullable<ManagerOptions["remoteAuthority"]>["actors"],
    mintRetirementRequester: async ({ target, serveEpoch }) => {
      asked.push(`${target.actor} ${target.lifecycleUid} ${serveEpoch}`);
      throw new Error("the fixture has no broker to ask on");
    },
  } satisfies Pick<NonNullable<ManagerOptions["remoteAuthority"]>, "owner" | "agentBearerExchangeUrl" | "validateRetainedAgent" | "prepareAgentRetirement" | "actors" | "mintRetirementRequester"> & typeof state;
  const manager = new ReleasedSeatManager({ space, servers: "nats://127.0.0.1:4222", runtime: "pty", workspaceRoot: root, preserveStopTimeoutMs: 5_000,
    remoteAuthority: remoteAuthority as unknown as NonNullable<ManagerOptions["remoteAuthority"]> });
  manager.useCurrentRegistration(state.instanceId);
  const preservation = preservationOf(manager)!;
  const scan = preservation.adoptReleasedSeats.bind(preservation);
  const scans: Promise<void>[] = [];
  preservation.adoptReleasedSeats = (...args) => {
    const task = scan(...args);
    scans.push(task);
    return task;
  };
  let claims = 0;
  const seats = { one: { stops: 0, releases: 0, running: true }, two: { stops: 0, releases: 0, running: true } };
  /** When refused for good, the first stop of "one" fails, and "two" has not exited when its first stop's wait ends. */
  const adopt = (reference: { kind: "pty"; id: string }): AgentHandle => {
    claims++;
    if (mode !== "refused for good" && mode !== "unknown to the service") throw new Error("fixture cannot prove the process is gone");
    const name = requests.at(-1)!.actor as "one" | "two", seat = seats[name];
    return { name, kind: "pty", reference, status: () => seat.running ? "running" : "exited",
      stop: () => {
        if (++seat.stops > 1 || mode === "unknown to the service") seat.running = false;
        else if (name === "one") throw new Error("the custodian refused the stop");
      },
      waitForExit: () => seat.running ? new Promise(() => {}) : Promise.resolve(),
      release: () => { seat.releases++; }, interrupt: () => {}, attach: () => { throw new Error("not attachable"); } };
  };
  const names = ["one", "two"], seatIds = ["1", "2"].map((digit) => digit.repeat(32));
  const seatRoot = mode === "refused after it ended" ? makeSeatRoot("cotal-released-ended-") : undefined;
  const priorSeatRoot = process.env.COTAL_SEAT_ROOT;
  if (seatRoot) {
    process.env.COTAL_SEAT_ROOT = seatRoot;
    names.forEach((name, i) => launchSeat({ root: seatRoot, id: seatIds[i], name, cwd: root, spec: { command: process.execPath, args: ["-e", ""], env: {} } }));
    for (let turn = 0; turn < 500 && !seatIds.every((id) => existsSync(join(seatRoot, id, "exit.json"))); turn++) await new Promise((done) => setTimeout(done, 20));
  }
  const runtime = seatRoot ? new CustodialPtyRuntime(seatRoot) : { kind: "pty", adopt };
  mock.method(manager as unknown as { runtimeFor(): unknown }, "runtimeFor", () => runtime);
  const logs: string[] = [];
  mock.method(console, "error", (...args: unknown[]) => logs.push(args.join(" ")));
  // A wait until a date is a fraction of a second when the clock is not on a whole one.
  // Proving a real seat gone waits on the real clock.
  mock.timers.enable({ apis: seatRoot ? ["Date"] : ["setTimeout", "Date"], now: mode === "sign-in 429 until a date" ? startTime + 432 : startTime });
  try {
    pinManagerAuthorityRoute(store, dir, space, { endpoint: `${url}/manager-service-authority`, idpUrl });
    saveIdpSession(root, idpUrl, { token: "fixture", sub: "fixture", expiresAt: startTime / 1000 + 86_400 });
    for (const [i, name] of names.entries()) await seed(root, state.instanceId, name, seatRoot && seatIds[i]);
    if (mode === "a call during each scan") {
      // No retry is left to hide a call the scans missed.
      preservation.stopReleasedAdoptionRetry();
      const calls: Promise<void>[] = [];
      during.validation = async (actor) => {
        const added = { two: "three", three: "four" }[actor];
        if (!added) return;
        await seed(root, state.instanceId, added);
        calls.push(manager.reclaimReleasedSeats().then(() => assert(requests.some((r) => r.actor === added), `${added} was read before its call resolved`)));
      };
      await manager.reclaimReleasedSeats();
      await Promise.all(calls);
      assert.deepEqual(requests.map((r) => r.actor), ["one", "two", "three", "four"]);
      return { counts: [requests.length, requests.length, requests.length], claims };
    }
    if (mode === "refused after it ended") {
      const uid = Object.fromEntries(names.map((name) => [name, readReleasedSeatReference(root, space, name)!.lifecycleUid]));
      const left = () => names.filter((name) => {
        const paths = agentLifecycleSecretFilePaths(root, space, name, uid[name]!);
        return existsSync(paths.actorToken) || existsSync(paths.sentinelCreds);
      });
      manager.bindService(7);
      await manager.reclaimReleasedSeats();
      const atStart = requests.length;
      await manager.reclaimReleasedSeats();
      console.log(`${mode}: ${atStart} at start, ${requests.length} after another check`);
      assert.deepEqual({ kept: names.filter((name) => readSeatRecord(root, space, name) || readReleasedSeatReference(root, space, name)),
        custody: readdirSync(seatRoot!), secrets: left(), prepared, asked, records: readdirSync(join(root, ".cotal", "seat-records", space)) },
        { kept: [], custody: [], secrets: [], prepared: names, asked: [], records: [`${uid.one}.retirement`] },
      "an agent that had already ended leaves nothing behind on this computer when the service fails its cleanup, except the retirement a revoked one still needs");
      return { counts: [atStart, atStart, requests.length], claims };
    }
    if (mode === "refused for good") {
      const both = names.flatMap((name) => [`${name} record`, `${name} reference`]);
      const uid = Object.fromEntries(names.map((name) => [name, readReleasedSeatReference(root, space, name)!.lifecycleUid]));
      const newer = { name: "two", lifecycleUid: mintLifecycleUid() } as ManagedAgent;
      manager.listed().set("two", newer);
      const seen = () => ({
        stops: [seats.one.stops, seats.two.stops], releases: [seats.one.releases, seats.two.releases],
        kept: names.flatMap((name) => [...readSeatRecord(root, space, name) ? [`${name} record`] : [], ...readReleasedSeatReference(root, space, name) ? [`${name} reference`] : []]),
        prepared: [...prepared], asked: asked.map((line) => names.reduce((text, name) => text.replace(uid[name]!, "its lifecycle"), line)),
      });
      const next = async (ms: number, exitWait = 0) => {
        mock.timers.tick(ms);
        if (exitWait) {
          for (let turn = 0; turn < 10_000 && !seats.two.stops; turn++) await new Promise((done) => setImmediate(done));
          mock.timers.tick(exitWait);
        }
        await Promise.all(scans.splice(0));
        return seen();
      };
      await manager.reclaimReleasedSeats();
      const unbound = seen(), atStart = requests.length;
      manager.bindService(7);
      const unproved = await next(1_000, 5_000), ended = await next(2_000);
      const after = requests.length;
      for (let minute = 1; minute <= 60; minute++) { mock.timers.tick(60_000); await Promise.all(scans.splice(0)); }
      console.log(`${mode}: ${atStart} at start, ${after} until both ended, ${requests.length} after another hour; runtime claims=${claims}`);
      assert.deepEqual({ unbound, unproved, ended, unfinished: logs.filter((line) => line.includes("the service is restarting")).length, listed: [...manager.listed().values()] }, {
        unbound: { stops: [0, 0], releases: [0, 0], kept: both, prepared: [], asked: [] },
        unproved: { stops: [1, 1], releases: [1, 1], kept: both, prepared: [], asked: [] },
        ended: { stops: [2, 2], releases: [1, 1], kept: [], prepared: ["one", "two"], asked: ["two its lifecycle 7"] },
        unfinished: 1,
        listed: [newer],
      }, "a refused agent keeps its record until its exit is proved, and its retirement is asked for once");
      return { counts: [atStart, after, requests.length], claims };
    }
    if (mode.endsWith("cannot be read at first")) {
      const records = join(root, ".cotal", "seat-records", space);
      removeReleasedSeatReference(root, space, "two", readReleasedSeatReference(root, space, "two")!.lifecycleUid);
      // A file with only the ending in its name belongs to no seat.
      writeFileSync(join(records, ".runtime-ref"), "");
      const folder = mode.startsWith("a folder"), aside = join(root, "aside");
      const path = !folder ? join(records, "one.runtime-ref") : mode.includes("above") ? dirname(records) : records;
      renameSync(path, aside);
      // Reading a folder as a file fails, and so does listing a file or a folder below one.
      if (folder) writeFileSync(path, "");
      else mkdirSync(path);
      await manager.reclaimReleasedSeats().catch((e: Error) => logs.push(e.message));
      const atStart = requests.length;
      for (let second = 1; second <= 300; second++) { mock.timers.tick(1_000); await Promise.all(scans.splice(0).map((task) => task.catch(() => {}))); }
      const said = logs.length;
      rmSync(path, { recursive: true });
      renameSync(aside, path);
      for (let second = 1; second <= 300; second++) { mock.timers.tick(1_000); await Promise.all(scans.splice(0)); }
      console.log(`${mode}: ${atStart} at start, ${requests.length} after it could be read; lines=${said}`);
      assert.deepEqual(logs.filter((line) => line.startsWith("! : ")), [], "a file with only the ending in its name is not taken for a seat");
      return { counts: [atStart, said, requests.length], claims };
    }
    if (mode === "unknown to the service") manager.bindService(7);
    const signIn = names.map((name) => agentLifecycleSecretFilePaths(root, space, name, readReleasedSeatReference(root, space, name)!.lifecycleUid));
    const first = manager.reclaimReleasedSeats();
    if (mode === "overlapping valid 200") {
      const overlap = manager.reclaimReleasedSeats();
      assert.equal(overlap, first, "overlapping requests join the active scan");
    }
    await first;
    if (mode === "unknown to the service")
      assert.deepEqual(names.map((name, i) => ({ running: seats[name as "one" | "two"].running, record: readSeatRecord(root, space, name) !== undefined, signIn: existsSync(signIn[i].actorToken) && existsSync(signIn[i].sentinelCreds) })),
        names.map(() => ({ running: true, record: true, signIn: true })), "an agent that the service has no record of keeps running, with its record and its own sign-in files");
    const atStart = requests.length;
    const tick = async (ms: number) => {
      mock.timers.tick(ms);
      await Promise.all(scans.splice(0));
    };
    let atMinute = 0;
    for (let second = 1; second <= 600; second++) {
      await tick(1_000);
      if (second === 10 && (mode.includes("429") || mode === "host 403" || mode === "unreadable 403" || mode === "unknown to the service")) await manager.reclaimReleasedSeats();
      if (second === 60) atMinute = requests.length;
    }
    const atTenMinutes = requests.length;
    for (const [i, name] of names.entries()) {
      assert(readSeatRecord(root, space, name), "the seat's record stays");
      assert(readReleasedSeatReference(root, space, name));
      assert(existsSync(signIn[i].actorToken) && existsSync(signIn[i].sentinelCreds), "the agent's own sign-in files stay");
    }
    if (mode === "unknown to the service") {
      assert.deepEqual({ seats, prepared, listed: manager.listed().size }, { seats: { one: { stops: 0, releases: 0, running: true }, two: { stops: 0, releases: 0, running: true } }, prepared: [], listed: 0 },
        "the later checks do not end or retire it either");
      assert.equal(logs.filter((line) => line.includes("the space does not know this agent")).length, 2);
    }
    if (mode === "host 403" || mode === "unreadable 403" || mode === "unknown to the service") {
      for (const wait of [600, 1_800, 3_600, 3_599, 1]) await tick(wait * 1_000);
      assert.deepEqual(requests.filter(({ actor }) => actor === "one").map(({ at }) => at / 1000), [0, 300, 1_200, 3_000, 6_600, 10_200]);
      if (mode !== "unknown to the service") assert.equal(logs.filter((line) => line.includes("then respawn it with `cotal spawn` if needed")).length, 2);
      preservation.stopReleasedAdoptionRetry();
      await tick(3_600_000);
      assert.equal(requests.length, 12, "stopping clears the retry timer");
    }
    if (mode === "sign-in 429 until a date") assert.deepEqual(requests.map(({ at }) => at / 1000), [0.432, 400.432]);
    else if (mode.includes("429")) {
      const at = requests.map((r) => r.at / 1000);
      const expected = mode === "429 with Retry-After" ? [0, 120, 240, 480]
        : mode === "429 without Retry-After" ? [0, 60, 180, 420] : [0, 0, 60, 180, 420];
      assert.deepEqual(at, expected);
      assert.equal(claims, 0);
    }
    if (mode === "429 without Retry-After") {
      for (const name of names) removeReleasedSeatReference(root, space, name, readReleasedSeatReference(root, space, name)!.lifecycleUid);
      await tick(120_000);
      await seed(root, state.instanceId, "later");
      await manager.reclaimReleasedSeats();
      await tick(60_000);
      assert.deepEqual(requests.slice(4).map((r) => [r.actor, r.at / 1000]), [["later", 720], ["later", 780]], "the pause starts over once no seat is waiting");
    }
    console.log(`${mode}: ${atStart} at start, ${atMinute} at 60 s, ${atTenMinutes} at 600 s; runtime claims=${claims}`);
    return { counts: [atStart, atMinute, atTenMinutes], claims };
  } finally {
    preservation.stopReleasedAdoptionRetry();
    mock.timers.reset();
    mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
    if (seatRoot) {
      if (priorSeatRoot === undefined) delete process.env.COTAL_SEAT_ROOT;
      else process.env.COTAL_SEAT_ROOT = priorSeatRoot;
      rmSync(seatRoot, { recursive: true, force: true });
    }
  }
}

export async function releasedSeatRetries(): Promise<void> {
  const home = privateUserHome();
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home.dir;
  const counts: readonly [Mode, number, number, number, number][] = [
    ["host 403", 2, 2, 4, 0],
    // The host's refusal status governs backoff even without a readable body. It does not authorize a claim.
    ["unreadable 403", 2, 2, 4, 0],
    ["host 403 then 429", 2, 3, 5, 0],
    ["429 with Retry-After", 1, 1, 4, 0],
    ["429 without Retry-After", 1, 2, 4, 0],
    ["valid 200", 2, 12, 18, 18],
    ["overlapping valid 200", 2, 12, 18, 18],
    ["a call during each scan", 4, 4, 4, 4],
    ["503", 2, 12, 18, 0],
    ["no answer", 2, 12, 18, 0],
    ["sign-in 403", 2, 2, 4, 0],
    ["sign-in 429 until a date", 1, 1, 2, 0],
    ["refused for good", 2, 6, 6, 4],
    ["unknown to the service", 2, 2, 4, 0],
    ["a reference that cannot be read at first", 0, 1, 6, 6],
    ["a folder that cannot be read at first", 0, 1, 6, 6],
    // Windows reports a folder below a file as missing.
    ...(process.platform === "win32" ? [] : [["a folder above that cannot be read at first", 0, 1, 6, 6] satisfies [Mode, number, number, number, number]]),
    // Custody of a seat outside the Manager's process exists on Linux only.
    ...(process.platform === "linux" ? [["refused after it ended", 2, 2, 2, 0] satisfies [Mode, number, number, number, number]] : []),
  ];
  for (const [retryAfterSeconds, limitedMs] of [[399.568, 399_568], [1e307, 0], [-1, 0], ["120", 0], [undefined, 0]])
    assert.deepEqual(retainedRetry(new Error("refused", { cause: { status: 429, retryAfterSeconds } }), space), { limitedMs });
  try {
    for (const [mode, ...expected] of counts) {
      const observed = await measure(mode);
      assert.deepEqual([...observed.counts, observed.claims], expected, mode);
    }
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    home.restore();
  }
}
