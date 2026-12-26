import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { mintLifecycleUid, newIdentity, type AgentHandle, type RemoteRetainedAgentValidationRequest } from "@cotal-ai/core";
import { privateUserHome } from "@cotal-ai/smoke-kit";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { saveIdpSession } from "../../auth/src/login.js";
import { pinManagerAuthorityRoute } from "../../auth/src/manager-authority-route.js";
import { cotalAuthProvider } from "../../auth/src/provider.js";
import { withIdpSessionDir } from "../../auth/src/session-context.js";
import { Manager, type ManagerOptions } from "../src/manager.js";
import { preservationOf } from "../src/preservation.js";
import { remoteRetainedAgentValidationRequest, retainedAgentAuthority } from "../src/remote-authority.js";
import { retainedRetry } from "../src/released-adoption-retry.js";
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
  }
}

async function seed(root: string, instanceId: string, name: string) {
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
  // There is no custodian record or exit proof for this reference.
  writeReleasedSeatReference(root, space, name, { version: "cotal-released-seat/v1", lifecycleUid, kind: "pty", id: "c".repeat(32) });
}

type Mode = "host 403" | "unreadable 403" | "host 403 then 429" | "429 with Retry-After" | "429 without Retry-After" | "valid 200" | "overlapping valid 200" | "a call during each scan" | "503" | "no answer" | "sign-in 403" | "sign-in 429 until a date" | "refused for good";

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
    if (mode === "refused for good") {
      const { space, actor, instanceId, managerLifecycleUid, requestId, registrationProof, serveEpoch, target } = request;
      return Response.json({ v: 1, kind: "manager-retained-agent-refusal", space, owner, actor, instanceId, managerLifecycleUid,
        requestId, registrationProof, serveEpoch, target, reason: actor === "one" ? "retired" : "superseded" });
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
  const retired: string[] = [];
  const remoteAuthority = {
    ...state, owner, agentBearerExchangeUrl: `${url}/exchange`,
    validateRetainedAgent: async ({ owner, actor, lifecycleUid, actorToken, sentinelCreds }) => {
      const request = remoteRetainedAgentValidationRequest(state, "cli", proof, 1, { owner, actor, lifecycleUid }, actorToken, sentinelCreds);
      const result = await withIdpSessionDir(root, () => cotalAuthProvider.validateRemoteRetainedAgent!({ store, dir, request }));
      return retainedAgentAuthority(result, request);
    },
    prepareAgentRetirement: async ({ target }) => {
      retired.push(`${target.actor} ${target.lifecycleUid}`);
      throw new Error("the fixture's service ends here");
    },
  } satisfies Pick<NonNullable<ManagerOptions["remoteAuthority"]>, "owner" | "agentBearerExchangeUrl" | "validateRetainedAgent" | "prepareAgentRetirement"> & typeof state;
  const manager = new ReleasedSeatManager({ space, servers: "nats://127.0.0.1:4222", runtime: "pty", workspaceRoot: root,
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
  let claims = 0, stops = 0;
  const adopt = (reference: { kind: "pty"; id: string }): AgentHandle => {
    claims++;
    if (mode !== "refused for good") throw new Error("fixture cannot prove the process is gone");
    let running = true;
    return { name: "held", kind: "pty", reference, status: () => running ? "running" : "exited", stop: () => { stops++; running = false; },
      waitForExit: async () => {}, interrupt: () => {}, attach: () => { throw new Error("not attachable"); } };
  };
  mock.method(manager as unknown as { runtimeFor(): unknown }, "runtimeFor", () => ({ kind: "pty", adopt }));
  const logs: string[] = [];
  mock.method(console, "error", (...args: unknown[]) => logs.push(args.join(" ")));
  // A wait until a date is a fraction of a second when the clock is not on a whole one.
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: mode === "sign-in 429 until a date" ? startTime + 432 : startTime });
  try {
    pinManagerAuthorityRoute(store, dir, space, { endpoint: `${url}/manager-service-authority`, idpUrl });
    saveIdpSession(root, idpUrl, { token: "fixture", sub: "fixture", expiresAt: startTime / 1000 + 86_400 });
    const names = ["one", "two"];
    for (const name of names) await seed(root, state.instanceId, name);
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
    if (mode === "refused for good") {
      const lifecycles = names.map((name) => `${name} ${readReleasedSeatReference(root, space, name)!.lifecycleUid}`);
      await manager.reclaimReleasedSeats();
      const kept = names.filter((name) => readSeatRecord(root, space, name) || readReleasedSeatReference(root, space, name));
      const atStart = requests.length;
      for (let minute = 1; minute <= 60; minute++) { mock.timers.tick(60_000); await Promise.all(scans.splice(0)); }
      console.log(`${mode}: ${atStart} at start, ${requests.length} after an hour; runtime claims=${claims} stops=${stops} kept=${kept.length}`);
      assert.deepEqual({ stops, kept, retired }, { stops: 2, kept: [], retired: lifecycles }, "an agent the service refuses for good is stopped and retired, and its record is removed");
      return { counts: [atStart, atStart, requests.length], claims };
    }
    const first = manager.reclaimReleasedSeats();
    if (mode === "overlapping valid 200") {
      const overlap = manager.reclaimReleasedSeats();
      assert.equal(overlap, first, "overlapping requests join the active scan");
    }
    await first;
    const atStart = requests.length;
    const tick = async (ms: number) => {
      mock.timers.tick(ms);
      await Promise.all(scans.splice(0));
    };
    let atMinute = 0;
    for (let second = 1; second <= 600; second++) {
      await tick(1_000);
      if (second === 10 && (mode.includes("429") || mode === "host 403")) await manager.reclaimReleasedSeats();
      if (second === 60) atMinute = requests.length;
    }
    const atTenMinutes = requests.length;
    for (const name of names) {
      assert(readSeatRecord(root, space, name), "the seat's record stays");
      assert(readReleasedSeatReference(root, space, name));
    }
    if (mode === "host 403") {
      for (const wait of [600, 1_800, 3_600, 3_599, 1]) await tick(wait * 1_000);
      assert.deepEqual(requests.filter(({ actor }) => actor === "one").map(({ at }) => at / 1000), [0, 300, 1_200, 3_000, 6_600, 10_200]);
      assert.equal(logs.filter((line) => line.includes("then respawn it with `cotal spawn` if needed")).length, 2);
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
  }
}

export async function releasedSeatRetries(): Promise<void> {
  const home = privateUserHome();
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home.dir;
  const counts: readonly [Mode, number, number, number, number][] = [
    ["host 403", 2, 2, 4, 0],
    ["unreadable 403", 2, 12, 18, 0],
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
    ["refused for good", 2, 2, 2, 2],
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
