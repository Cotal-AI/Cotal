/** Signing an agent app in and out on a computer and giving it an API key, as its owner asks for it from a signed-in client (SPEC 13.22) and the
 *  background service runs it: who sees the link and the code, what ends a sign-in, where a key goes, what a sign-out asks, stops and leaves. The app, its provider and the agents
 *  are stand-ins in a private home, so no real app, account or agent is touched. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CompactEncrypt, importJWK } from "jose";
import { namedSeatHomeDir } from "@cotal-ai/core/seat-store";
import { managerBrowserContractSource } from "@cotal-ai/manager";
import { createSuite, skipSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { agentAppsFromCloud, APP_START_HOLD_MS, appStartsHeld, cloudAppChanges, holdAppStarts, recordMesh } from "@cotal-ai/workspace";
import { AppChangeRunning, withAppChange } from "../daemon/agent-app-admission.js";
import { daemonPathsFor, ensureStateDir } from "../daemon/endpoint.js";
import type { AppSignOutManager } from "../daemon/manager-admission.js";
import type { HostedAgent, HostedAgents } from "../daemon/protocol.js";
import { APP_ACCOUNT_REFUSALS, isAppAccountAnswer, parseHostedAccountRequest, SIGN_OUT_GAPS, type AppAccountAnswer, type AppAccountRefusal, type AppAccountRequest, type AppAccountStart, type AppAccountView, type AppApproval, type AppSealKey, type AppUse, type HostedAccountRequest } from "../daemon/remote-agent-app-account-contract.js";
import { APP_CONFIRMATION_MS } from "../daemon/remote-agent-app-contract.js";
import type { HostedAppChanges } from "../daemon/remote-agent-app-host.js";
import { appOperationJournalFile, type AppOperationBinding, type AppOperationEnd, type AppOperationStart } from "../daemon/remote-agent-app-journal.js";
import { endLeftSignIns, endOpenSignIns, manageAgentApp, type AppLook, type AppManagementService, type AppSignInWait } from "../daemon/remote-agent-app-service.js";

if (process.platform === "win32") skipSuite("daemon-agent-app-account: the stand-in app and the killed service are for Linux and macOS");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

const { check, finish } = createSuite();
async function cell(name: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); check(name, true); }
  catch (error) { check(name, false, error instanceof Error ? error.stack : error); }
}
async function until(what: string, holds: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !holds(); await delay(20)) if (Date.now() > end) throw new Error(`waited too long for ${what}`);
}

const binding: AppOperationBinding = { space: "s", computer: "c", instance: "i", owner: "u_me", actor: "a", lifecycle: "l" };
const LINK = "https://auth.openai.com/codex/device", CODE = "ABCD-1234";
const operationId = () => `${Date.now()}-${randomBytes(16).toString("hex")}`;
const start = (action: AppAccountStart["action"], name = "codex"): AppAccountStart => ({ op: "start", action, name, operationId: operationId() });
const read = (id: string) => ({ op: "read", operationId: id }) as const;
const cancel = (id: string) => ({ op: "cancel", operationId: id }) as const;
const pending = (id: string): AppAccountView => ({ operationId: id, phase: "pending" });
const refused = (id: string, reason: AppAccountRefusal): AppAccountView => ({ operationId: id, phase: "refused", reason });
const unconfirmed = (id: string): AppAccountView => ({ operationId: id, phase: "unknown", reason: "unconfirmed" });
const succeeded = (id: string, result: "signed-in" | "key-set" | "signed-out"): AppAccountView => ({ operationId: id, phase: "succeeded", result });
const incomplete = (id: string, ...reasons: typeof SIGN_OUT_GAPS[number][]): AppAccountView => ({ operationId: id, phase: "incomplete", reasons });
const short = (view: AppAccountView) => view.phase === "refused" || view.phase === "unknown" || view.phase === "needs-user" ? `${view.phase}/${view.reason}` : view.phase;

type Ask = (request: HostedAccountRequest, as?: AppOperationBinding) => Promise<AppAccountAnswer>;
/** Ask, and say what the Manager says once the caller may still ask. */
const through = (ask: Ask) => async (request: AppAccountRequest, as = binding): Promise<AppAccountView> => {
  const { view, ask: word } = await ask(request, as);
  return word === undefined ? view : (await ask({ op: "go", operationId: request.operationId, ask: word }, as)).view;
};
const isOpen = (view: AppAccountView) => view.phase === "pending" || view.phase === "needs-user" && view.reason !== "confirmation-required";
const ended = (ask: Ask) => async (id: string): Promise<AppAccountView> => {
  for (const end = Date.now() + 60_000; ; await delay(50)) {
    const { view } = await ask(read(id));
    if (!isOpen(view)) return view;
    if (Date.now() > end) throw new Error(`the operation ${id} never ended`);
  }
};
const approvalOf = (view: AppAccountView): AppApproval => {
  if (view.phase !== "needs-user" || view.reason !== "approval-required") throw new Error(JSON.stringify(view));
  return view.approval;
};
const sealOf = (view: AppAccountView): AppSealKey => {
  if (view.phase !== "needs-user" || view.reason !== "key-required") throw new Error(JSON.stringify(view));
  assert.ok(view.seal.expiresAt > Date.now() && view.seal.expiresAt <= Date.now() + 10 * 60_000, String(view.seal.expiresAt));
  return view.seal.key;
};
/** What the person's own client does with their key. */
async function sealKey(to: AppSealKey, id: string, text: string, { instance = binding.instance, enc = "A256GCM" } = {}): Promise<string> {
  const bytes = new TextEncoder();
  return new CompactEncrypt(bytes.encode(text)).setProtectedHeader({ alg: "ECDH-ES", enc }).setKeyManagementParameters({ apu: bytes.encode(id), apv: bytes.encode(instance) })
    .encrypt(await importJWK({ ...to }, "ECDH-ES"));
}
const madeUpKey = () => `sk-made-up-${randomBytes(24).toString("base64url")}`;
const questionOf = (view: AppAccountView): { confirmation: string; agents: number; use?: AppUse } => {
  if (view.phase !== "needs-user" || view.reason !== "confirmation-required") throw new Error(JSON.stringify(view));
  return view;
};

/** Every file below a folder that holds one of these words. */
function filesWith(folder: string, ...words: string[]): { read: number; found: string[] } {
  const found: string[] = [];
  let count = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    count++;
    const file = join(entry.parentPath, entry.name), bytes = readFileSync(file);
    if (words.some(word => bytes.includes(word))) found.push(file);
  }
  return { read: count, found };
}

/** A computer of its own, with an app that is only said to be signed in and out. */
function computer(home: string, over: Partial<AppManagementService> = {}) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  process.env.COTAL_HOME = home;
  const paths = daemonPathsFor(home);
  ensureStateDir(paths);
  const self = {
    home, paths, effects: 0, allowed: true, shift: 0, signal: undefined as AbortSignal | undefined,
    look: async (_confirmed?: string): Promise<AppLook> => ({}),
    change: async (_start: AppOperationStart, _wait: AppSignInWait): Promise<AppOperationEnd> => ({ phase: "succeeded", account: "signed-in" }),
  };
  const service: AppManagementService = {
    state: paths.state, allowed: () => self.allowed, current: async () => true,
    look: async (_start, confirmed) => self.look(confirmed),
    change: async (request, _work, wait) => { self.effects++; self.signal = wait.signal; return self.change(request, wait); },
    withAppChange: (app, run) => withAppChange(paths, app, run),
    background: () => {}, now: () => Date.now() + self.shift, goMs: 30_000, answerMs: 5_000, tickMs: 20, ...over,
  };
  const ask: Ask = (request, as = binding) => manageAgentApp(service, "account", as, request);
  return Object.assign(self, { service, ask, run: through(ask), ended: ended(ask) });
}
type Computer = ReturnType<typeof computer>;

/** A provider's page that the test answers. The app ends its sign-in when it is told to. */
function provider(c: Computer): (end: AppOperationEnd) => void {
  let say!: (end: AppOperationEnd) => void;
  c.change = (_start, wait) => new Promise(resolve => {
    say = resolve;
    wait.signal.addEventListener("abort", () => resolve({ phase: "refused", reason: "sign-in-failed" }), { once: true });
    wait.approve({ url: LINK, userCode: CODE });
  });
  return end => say(end);
}

async function contract(): Promise<void> {
  await cell("the service and the Manager's contract name the same reasons", () => {
    const output = managerBrowserContractSource().roots.find(root => JSON.stringify(root).includes("\"approval-required\"")) as
      { oneOf: { properties: { phase: { const: string }; reason?: { enum?: string[] }; reasons?: { items: { enum?: string[] } } } }[] };
    const rows = (phase: string) => output.oneOf.filter(row => row.properties.phase.const === phase);
    assert.deepEqual(rows("refused").flatMap(row => row.properties.reason?.enum ?? []), [...APP_ACCOUNT_REFUSALS]);
    assert.deepEqual(rows("incomplete").flatMap(row => row.properties.reasons?.items.enum ?? []), [...SIGN_OUT_GAPS]);
  });
  await cell("a caller can't send an address, an account, a key, a token or a code", () => {
    const good = start("sign-in"), id = good.operationId, word = "A".repeat(22);
    for (const request of [good, start("sign-out"), start("set-key"), read(id), cancel(id), { op: "confirm", operationId: id, confirmation: word }, { op: "go", operationId: id, ask: word }])
      assert.deepEqual(parseHostedAccountRequest(request), request);
    for (const more of [{ url: LINK }, { account: "x" }, { key: "x" }, { token: "x" }, { code: CODE }, { userCode: CODE }, { precondition: { state: "missing" } }])
      for (const request of [good, read(id), cancel(id)]) assert.equal(parseHostedAccountRequest({ ...request, ...more }), undefined, JSON.stringify(more));
    for (const sealed of ["sk-made-up", "a.b.c.d.e", `${"a".repeat(1100)}..${"b".repeat(16)}.c.${"d".repeat(22)}`, undefined]) assert.equal(parseHostedAccountRequest({ op: "seal", operationId: id, sealed }), undefined, sealed);
    for (const request of [{ ...good, action: "install" }, { ...good, action: "switch" }, { ...good, name: "../codex" }, { op: "cancel" }, undefined])
      assert.equal(parseHostedAccountRequest(request), undefined, JSON.stringify(request));
  });
  await cell("an answer that carries more than the contract, or another kind of address, is not passed on", () => {
    const id = operationId(), approval = { url: LINK, userCode: CODE, expiresAt: 1 }, view = { operationId: id, phase: "needs-user", reason: "approval-required", approval };
    assert.equal(isAppAccountAnswer({ view }, id), true);
    for (const bad of [{ ...view, account: "x" }, { ...view, approval: { ...approval, token: "x" } }, { ...view, approval: { ...approval, url: "http://auth.openai.com/codex/device" } },
      { ...view, approval: { ...approval, url: `${LINK}?code=x` } }, { ...view, approval: { ...approval, userCode: "abcd 1234" } }, { ...view, operationId: operationId() }])
      assert.equal(isAppAccountAnswer({ view: bad }, id), false, JSON.stringify(bad));
    const point = "A".repeat(43), key = { kty: "EC", crv: "P-256", x: point, y: point }, asks = { operationId: id, phase: "needs-user", reason: "key-required", seal: { key, expiresAt: 1 } };
    assert.equal(isAppAccountAnswer({ view: asks }, id), true);
    for (const seal of [{ key: { ...key, d: point }, expiresAt: 1 }, { key: { ...key, crv: "P-521" }, expiresAt: 1 }, { key }, { key, expiresAt: 1, apiKey: "x" }])
      assert.equal(isAppAccountAnswer({ view: { ...asks, seal } }, id), false, JSON.stringify(seal));
  });
}

async function signIns(root: string): Promise<void> {
  await cell("the link and the code reach only the caller that began the sign-in, and stand in no file", async () => {
    const c = computer(join(root, "approval")), approve = provider(c), request = start("sign-in"), id = request.operationId;
    const first = await c.ask(request);
    assert.deepEqual([first.view, c.effects], [pending(id), 0], "nothing starts before the Manager says that its caller still may");
    const shown = (await c.ask({ op: "go", operationId: id, ask: first.ask! })).view, approval = approvalOf(shown);
    assert.deepEqual([approval.url, approval.userCode], [LINK, CODE]);
    assert.ok(approval.expiresAt > Date.now() && approval.expiresAt <= Date.now() + 10 * 60_000, String(approval.expiresAt));
    assert.deepEqual([(await c.ask(read(id))).view, (await c.ask(request)).view], [shown, shown]);
    for (const other of [{ lifecycle: "x" }, { actor: "x" }, { owner: "x" }, { instance: "x" }, { space: "x" }, { computer: "x" }])
      assert.deepEqual((await c.ask(read(id), { ...binding, ...other })).view, unconfirmed(id), JSON.stringify(other));
    assert.deepEqual((await manageAgentApp(c.service, "manage", binding, read(id))).view, unconfirmed(id), "the right to change apps doesn't read a sign-in");
    const install = { op: "start", action: "install", name: "codex", operationId: id, precondition: { state: "missing" } } as const;
    assert.deepEqual((await manageAgentApp(c.service, "manage", binding, install)).view, refused(id, "conflict"));
    const files = filesWith(c.home, CODE, LINK);
    assert.deepEqual(files.found, []);
    assert.ok(files.read >= 2, `only ${files.read} files were looked at`);
    approve({ phase: "succeeded", account: "signed-in" });
    assert.deepEqual(await c.ended(id), succeeded(id, "signed-in"));
    assert.deepEqual([await c.run(request), c.effects], [succeeded(id, "signed-in"), 1]);
    assert.deepEqual(filesWith(c.home, CODE, LINK).found, []);
    assert.deepEqual(cloudAppChanges()?.map(({ id: of, app, action, result }) => ({ of, app, action, result })), [{ of: id, app: "codex", action: "sign-in", result: "done" }]);
  });
  await cell("only its own caller takes a sign-in back, and its code is never shown again", async () => {
    const c = computer(join(root, "cancel")), request = start("sign-in"), id = request.operationId;
    provider(c);
    const shown = await c.run(request);
    approvalOf(shown);
    assert.deepEqual((await c.ask(cancel(id), { ...binding, actor: "x" })).view, unconfirmed(id));
    assert.deepEqual([(await c.ask(read(id))).view, c.signal?.aborted], [shown, false]);
    assert.deepEqual((await c.ask(cancel(id))).view, refused(id, "cancelled"));
    assert.equal(c.signal?.aborted, true);
    assert.deepEqual([(await c.ask(read(id))).view, await c.run(request), c.effects], [refused(id, "cancelled"), refused(id, "cancelled"), 1]);
    assert.equal(cloudAppChanges()?.at(-1)?.result, "not-changed");
  });
  await cell("a sign-in that is taken back before it began starts nothing", async () => {
    const c = computer(join(root, "early")), request = start("sign-in"), id = request.operationId, { ask: word } = await c.ask(request);
    assert.deepEqual((await c.ask(cancel(id))).view, refused(id, "cancelled"));
    assert.deepEqual([(await c.ask({ op: "go", operationId: id, ask: word! })).view, c.effects], [refused(id, "cancelled"), 0]);
  });
  await cell("a yes at the provider that comes in the same moment is told, whoever ended the sign-in", async () => {
    const c = computer(join(root, "same-moment")), request = start("sign-in");
    c.change = (_start, wait) => new Promise(resolve => {
      wait.signal.addEventListener("abort", () => resolve({ phase: "succeeded", account: "signed-in" }), { once: true });
      wait.approve({ url: LINK, userCode: CODE });
    });
    approvalOf(await c.run(request));
    assert.deepEqual((await c.ask(cancel(request.operationId))).view, succeeded(request.operationId, "signed-in"));
  });
  const ends: [string, (c: Computer) => void, AppAccountRefusal][] = [
    ["the computer's switch", c => { c.allowed = false; }, "switched-off"],
    ["five minutes in which nobody vouched for its caller", c => { c.shift = 5 * 60_000 + 1_000; }, "not-authorized"],
    ["its ten minutes", c => { c.shift = 10 * 60_000; }, "approval-expired"],
  ];
  for (const [what, act, reason] of ends) await cell(`${what} ends an open sign-in`, async () => {
    const c = computer(join(root, `ends-${reason}`)), request = start("sign-in");
    provider(c);
    approvalOf(await c.run(request));
    act(c);
    await until("the end of the sign-in", () => c.signal!.aborted);
    assert.deepEqual(await c.ended(request.operationId), refused(request.operationId, reason));
  });
  await cell("a caller that the Manager goes on vouching for keeps its ten minutes", async () => {
    const c = computer(join(root, "vouched")), request = start("sign-in");
    provider(c);
    const shown = await c.run(request);
    for (const minutes of [4, 8]) {
      c.shift = minutes * 60_000;
      assert.deepEqual((await c.ask(read(request.operationId))).view, shown);
      await delay(100);
    }
    assert.equal(c.signal!.aborted, false);
    await c.ask(cancel(request.operationId));
  });
  await cell("a service that stops ends its open sign-ins", async () => {
    const c = computer(join(root, "stops")), request = start("sign-in");
    provider(c);
    approvalOf(await c.run(request));
    await endOpenSignIns();
    assert.deepEqual((await c.ask(read(request.operationId))).view, refused(request.operationId, "interrupted"));
  });
  await cell("one sign-in of an app runs at a time, one that was begun on the computer included", async () => {
    const c = computer(join(root, "one")), request = start("sign-in"), second = start("sign-in"), third = start("sign-in");
    provider(c);
    approvalOf(await c.run(request));
    await Promise.all([assert.rejects(withAppChange(c.paths, "codex", async () => assert.fail("a local sign-in ran beside it")), AppChangeRunning),
      c.run(second).then(view => assert.deepEqual(view, refused(second.operationId, "busy")))]);
    await c.ask(cancel(request.operationId));
    let over!: () => void;
    const local = withAppChange(c.paths, "codex", () => new Promise<void>(resolve => { over = resolve; }));
    assert.deepEqual(await c.run(third), refused(third.operationId, "busy"));
    over(); await local;
    assert.equal(c.effects, 1);
  });
}

async function questions(root: string): Promise<void> {
  const signOut = (c: Computer, agents: number) => {
    c.look = async () => ({ copy: JSON.stringify({ runs: Array.from({ length: agents }, (_, n) => ({ space: "s", lifecycleUid: `run-${n}` })) }) });
    c.change = async () => ({ phase: "succeeded", account: "signed-out" });
  };
  await cell("a sign-out asks first, with the number of agents and nothing about them, and one yes does it once", async () => {
    const c = computer(join(root, "question")), request = start("sign-out"), id = request.operationId;
    signOut(c, 3);
    const view = await c.run(request), { confirmation, agents } = questionOf(view);
    assert.deepEqual([Object.keys(view).sort(), agents, c.effects], [["agents", "confirmation", "operationId", "phase", "reason"], 3, 0]);
    assert.deepEqual((await c.ask({ op: "confirm", operationId: id, confirmation }, { ...binding, actor: "x" })).view, unconfirmed(id));
    assert.deepEqual((await manageAgentApp(c.service, "manage", binding, { op: "confirm", operationId: id, confirmation })).view, unconfirmed(id));
    assert.equal(c.effects, 0);
    await c.run({ op: "confirm", operationId: id, confirmation });
    assert.deepEqual(await c.ended(id), succeeded(id, "signed-out"));
    assert.deepEqual([await c.run({ op: "confirm", operationId: id, confirmation }), c.effects], [succeeded(id, "signed-out"), 1]);
  });
  await cell("without a running agent it asks too", async () => {
    const c = computer(join(root, "nobody"));
    signOut(c, 0);
    assert.equal(questionOf(await c.run(start("sign-out"))).agents, 0);
  });
  await cell("a wrong, late or withdrawn yes signs nothing out", async () => {
    const c = computer(join(root, "wrong"));
    signOut(c, 1);
    const asked = async () => { const request = start("sign-out"); return { id: request.operationId, ...questionOf(await c.run(request)) }; };
    const confirm = (id: string, confirmation: string) => c.run({ op: "confirm", operationId: id, confirmation });
    const wrong = await asked(); assert.deepEqual(await confirm(wrong.id, "A".repeat(22)), refused(wrong.id, "confirmation-invalid"));
    assert.deepEqual(await confirm(wrong.id, wrong.confirmation), refused(wrong.id, "confirmation-invalid"));
    const back = await asked(); assert.deepEqual((await c.ask(cancel(back.id))).view, refused(back.id, "cancelled"));
    assert.deepEqual(await confirm(back.id, back.confirmation), refused(back.id, "cancelled"));
    const off = await asked(); c.allowed = false; assert.deepEqual(await confirm(off.id, off.confirmation), refused(off.id, "switched-off")); c.allowed = true;
    const late = await asked(); c.shift = APP_CONFIRMATION_MS + 1_000; assert.deepEqual(await confirm(late.id, late.confirmation), refused(late.id, "confirmation-expired"));
    assert.equal(c.effects, 0);
  });
  await cell("a question that an older version kept is over, whether it is read or answered", async () => {
    const c = computer(join(root, "older"));
    signOut(c, 1);
    for (const answered of [false, true]) {
      const request = start("sign-out"), id = request.operationId, { confirmation } = questionOf(await c.run(request)), db = new DatabaseSync(appOperationJournalFile(c.paths.state));
      try { assert.equal(db.prepare("UPDATE operations SET copy = ? WHERE operation_id = ?").run(JSON.stringify([{ space: "s", lifecycleUid: "run-0" }]), id).changes, 1); } finally { db.close(); }
      assert.deepEqual(await c.run(answered ? { op: "confirm", operationId: id, confirmation } : read(id)), refused(id, "confirmation-expired"));
      assert.deepEqual((await c.ask(read(id))).view, refused(id, "confirmation-expired"));
    }
    assert.equal(c.effects, 0);
  });
  await cell("a sign-out that has begun is answered before it ends, and can't be taken back", async () => {
    const c = computer(join(root, "begun"), { answerMs: 300 }), request = start("sign-out"), id = request.operationId;
    signOut(c, 1);
    let over!: () => void;
    const held = new Promise<void>(resolve => { over = resolve; });
    c.change = async () => { await held; return { phase: "succeeded", gaps: ["agent-profile-copy"] }; };
    const { confirmation } = questionOf(await c.run(request));
    assert.deepEqual(await c.run({ op: "confirm", operationId: id, confirmation }), pending(id));
    await until("the sign-out to begin", () => c.effects === 1);
    assert.deepEqual((await c.ask(cancel(id))).view, pending(id));
    over();
    assert.deepEqual(await c.ended(id), incomplete(id, "agent-profile-copy"));
    assert.equal(cloudAppChanges()?.at(-1)?.result, "incomplete");
  });
}

async function keysAsked(root: string): Promise<void> {
  const point = "A".repeat(43), made: AppSealKey = { kty: "EC", crv: "P-256", x: point, y: point }, sealed = `aaaa..${"b".repeat(16)}.cccc.${"d".repeat(22)}`;
  const seal = (id: string, text = sealed) => ({ op: "seal", operationId: id, sealed: text }) as const;
  const waiting = (c: Computer) => {
    const got: (string | undefined)[] = [];
    c.change = async (_start, wait) => { const text = await wait.sealedKey(made); got.push(text); return text === undefined ? { phase: "refused", reason: "key-not-received" } : { phase: "succeeded", account: "key-set" }; };
    return got;
  };
  await cell("only the caller that began it gives the sealed key, once, and it stands in no file", async () => {
    const c = computer(join(root, "key")), got = waiting(c), request = start("set-key"), id = request.operationId, first = await c.ask(request);
    assert.deepEqual([first.view, c.effects], [pending(id), 0]);
    const shown = (await c.ask({ op: "go", operationId: id, ask: first.ask! })).view;
    assert.deepEqual(sealOf(shown), made);
    assert.deepEqual((await c.ask(seal(id), { ...binding, actor: "x" })).view, unconfirmed(id));
    assert.deepEqual([(await c.ask(read(id))).view, got], [shown, []]);
    assert.deepEqual((await c.ask(seal(id))).view, succeeded(id, "key-set"));
    assert.deepEqual([(await c.ask(seal(id, sealed.replace("cccc", "eeee")))).view, got, c.effects], [succeeded(id, "key-set"), [sealed], 1]);
    assert.deepEqual(filesWith(c.home, sealed).found, []);
    assert.deepEqual(cloudAppChanges()?.map(({ action, result }) => ({ action, result })), [{ action: "set-key", result: "done" }]);
  });
  const ends: [string, (c: Computer, id: string) => unknown, AppAccountRefusal][] = [
    ["taking it back", (c, id) => c.ask(cancel(id)), "cancelled"],
    ["ten minutes without a key", c => { c.shift = 10 * 60_000; }, "key-not-received"],
    ["the computer's switch", c => { c.allowed = false; }, "switched-off"],
    ["a service that stops", () => endOpenSignIns(), "interrupted"],
  ];
  for (const [what, act, reason] of ends) await cell(`${what} ends the wait, and a key that comes later is not taken`, async () => {
    const c = computer(join(root, `key-${reason}`)), got = waiting(c), request = start("set-key"), id = request.operationId;
    sealOf(await c.run(request));
    await act(c, id);
    assert.deepEqual(await c.ended(id), refused(id, reason));
    assert.deepEqual([(await c.ask(seal(id))).view, got], [refused(id, reason), [undefined]]);
  });
}

/** A process that ends in the middle, as a crash would end it. */
async function crashed(what: string, home: string, id: string): Promise<void> {
  if (what === "hold") holdAppStarts("codex");
  else {
    // A program that goes on after its service, as an app's own sign-in could.
    const c = computer(home, what === "program" ? { change: (_start, work, wait) => new Promise(() => {
      work.starting();
      const program = spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" });
      writeFileSync(join(home, "program.pid"), String(program.pid));
      work.started(program.pid!);
      wait.approve({ url: LINK, userCode: CODE });
    }) } : {});
    if (what === "sign-in") provider(c);
    approvalOf(await c.run({ ...start("sign-in"), operationId: id }));
  }
  process.kill(process.pid, "SIGKILL");
}

async function crashes(root: string): Promise<void> {
  const crash = (what: string, home: string, id = operationId()) => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "crash", what, home, id], { timeout: 60_000, encoding: "utf8", env: { ...process.env, COTAL_HOME: home } });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    return id;
  };
  await cell("a sign-in whose service crashed is unconfirmed, and its code is gone", async () => {
    const home = join(root, "crash"), id = crash("sign-in", home), c = computer(home);
    assert.deepEqual((await c.ask(read(id))).view, unconfirmed(id));
    assert.deepEqual(filesWith(home, CODE, LINK).found, []);
    assert.equal((await c.run(start("sign-in"))).phase, "succeeded", "the app can be signed in again");
  });
  const programOf = (home: string) => Number(readFileSync(join(home, "program.pid"), "utf8"));
  const runs = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; } };
  await cell("the next service ends the sign-in program that a killed one left behind, before it answers", async () => {
    const ways: [string, (c: Computer, id: string) => Promise<unknown>][] = [["crash-program", c => endLeftSignIns(c.paths.state)], ["crash-asked", (c, id) => c.ask(read(id))]];
    for (const [name, first] of ways) {
      const home = join(root, name), id = crash("program", home), pid = programOf(home), c = computer(home);
      assert.equal(runs(pid), true, "it goes on after its service");
      await first(c, id);
      assert.equal(runs(pid), false, name);
      assert.deepEqual((await c.ask(read(id))).view, unconfirmed(id));
      assert.equal((await c.run(start("sign-in"))).phase, "succeeded", "the app can be signed in again");
    }
  });
  await cell("a program that only has the same number is left alone", async () => {
    const home = join(root, "crash-number"), id = crash("program", home), pid = programOf(home), c = computer(home);
    try {
      const db = new DatabaseSync(appOperationJournalFile(c.paths.state));
      try { assert.equal(db.prepare("UPDATE operations SET child_birth = 'another start'").run().changes, 1); } finally { db.close(); }
      assert.deepEqual((await c.ask(read(id))).view, unconfirmed(id));
      assert.equal(runs(pid), true);
    } finally { process.kill(-pid, "SIGKILL"); }
  });
  await cell("a hold on new agents is one app's, and ends with its sign-out, with its process and after ten minutes", () => {
    const release = holdAppStarts("claude");
    assert.deepEqual(["claude", "claude-code", "codex"].map(app => appStartsHeld(app)), [true, true, false]);
    assert.throws(() => holdAppStarts("claude"));
    assert.equal(appStartsHeld("claude", Date.now() + APP_START_HOLD_MS + 1_000), false);
    release();
    assert.equal(appStartsHeld("claude"), false);
    crash("hold", join(root, "crash-hold"));
    assert.equal(appStartsHeld("codex"), false);
    holdAppStarts("codex")();
  });
}

/** Codex as far as Cotal sees it: its version, its status, its sign-out, a sign-in that waits for `approve` or `deny`, and one that takes a key. It
 *  writes down what it was given only as a digest. */
const codex = `#!${process.execPath}
const { createHash, randomBytes } = require('node:crypto');
const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const readline = require('node:readline');
const at = name => process.env.HOME + '/' + name;
const mode = existsSync(at('mode')) ? readFileSync(at('mode'), 'utf8') : '';
const [command, sub] = process.argv.slice(2);
if (command === '--version') { console.log(mode === 'old' ? 'codex-cli 0.117.0' : 'codex-cli 0.120.0'); process.exit(0); }
if (command === 'login' && sub === 'status') {
  if (mode === 'waits') { writeFileSync(at('looking'), ''); while (!existsSync(at('go'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
  if (process.env.CODEX_HOME ? existsSync(process.env.CODEX_HOME + '/auth.json') : existsSync(at('signed-in'))) {
    if (!process.env.CODEX_HOME && readFileSync(at('signed-in'), 'utf8') === 'key') console.error('API key configured - sk-made-***12345\\nAuthentication is checked when you send a request.');
    else console.error('Logged in using ChatGPT');
    process.exit(0);
  }
  console.error('Not logged in'); process.exit(1);
}
if (command === 'logout') { appendFileSync(at('order'), 'logout\\n'); if (mode !== 'stays') rmSync(at('signed-in'), { force: true }); process.exit(0); }
if (command === 'login' && sub === '--with-api-key') {
  const key = readFileSync(0, 'utf8').trim();
  const seen = [process.argv, process.env].some(place => JSON.stringify(place).includes(key));
  writeFileSync(at('given'), createHash('sha256').update(key).digest('hex') + (seen ? ' also in the open' : ''));
  console.error('Reading API key from stdin... ' + key);
  if (mode === 'no-keys') process.exit(1);
  writeFileSync(at('signed-in'), 'key'); process.exit(0);
}
if (command !== 'app-server') process.exit(3);
writeFileSync(at('sign-in.pid'), String(process.pid));
const loginId = 'c0de0000-0000-4000-8000-000000000001', send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'account/login/start') {
    if (mode === 'disabled') return send({ id, error: { code: -32600, message: 'device code login is not enabled for this Codex server.' } });
    const raw = randomBytes(4).toString('hex').toUpperCase(), userCode = raw.slice(0, 4) + '-' + raw.slice(4);
    process.stderr.write(userCode + '\\n');
    send({ id, result: { type: 'chatgptDeviceCode', loginId, userCode, verificationUrl: mode === 'wrong-host' ? 'https://other.invalid/codex/device' : 'https://auth.openai.com/codex/device' } });
    setInterval(() => {
      if (existsSync(at('approve'))) { writeFileSync(at('signed-in'), ''); send({ method: 'account/login/completed', params: { loginId, success: true } }); }
      if (existsSync(at('deny'))) send({ method: 'account/login/completed', params: { loginId, success: false } });
    }, 50);
  }
  if (method === 'account/login/cancel') send({ id, result: { status: 'canceled' } });
});
`;
const claude = `#!/bin/sh
case "$1 $2" in
  "--version ") echo '2.1.400 (Claude Code)';;
  "auth status") if [ -e "$HOME/claude-signed-in" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; else echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; fi;;
  "auth logout") echo claude-logout >> "$HOME/order"; rm -f "$HOME/claude-signed-in";;
  *) echo "$*" >> "$HOME/unexpected"; exit 99;;
esac
`;

async function hosted(root: string): Promise<void> {
  const { serveHostedAppAccount } = await import("../daemon/remote-agent-app-host.js");
  const home = join(root, "hosted"), cotalHome = join(home, "cotal"), tools = join(home, "tools"), at = (name: string) => join(home, name);
  for (const dir of [cotalHome, tools]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  Object.assign(process.env, { HOME: home, COTAL_HOME: cotalHome, PATH: `${tools}:/usr/bin:/bin`, COTAL_DAEMON_NATIVE_SERVICE: "1" });
  for (const key of ["ZDOTDIR", "BASH_ENV", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", ...Object.keys(process.env).filter(key => /^(?:ANTHROPIC|CLAUDE|OPENAI|CODEX)_/.test(key))]) delete process.env[key];
  for (const profile of [".profile", ".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(at(profile), `export PATH='${process.env.PATH}'\n`);
  writeFileSync(join(tools, "codex"), codex, { mode: 0o700 });
  writeFileSync(join(tools, "claude"), claude, { mode: 0o700 });
  const paths = daemonPathsFor(cotalHome);
  ensureStateDir(paths);

  type Agent = { space: string; uid: string; id?: string; application?: string };
  // One person with two Cloud spaces on this computer, each of which calls them something else. Nobody signs in to the third space.
  const caller: AppOperationBinding = { ...binding, space: "one" }, account = "a".repeat(64), names: Record<string, string> = { one: "u_me", two: "u_there" };
  const mine = (space: string, uid: string): Agent => ({ space, uid, id: `${names[space]}.${uid}` });
  const allManagers = (two?: AppSignOutManager["person"]): AppSignOutManager[] => [{ space: "one", holdsStarts: true, person: { account, owner: names.one! } },
    { space: "two", holdsStarts: true, person: two }, { space: "here", holdsStarts: true }];
  const both = () => allManagers({ account, owner: names.two! });
  let agents: Agent[] | undefined = [], managers: AppSignOutManager[] | undefined = both(), starts = true, onStop: (uid: string) => void = () => {}, heldAtStop: boolean[] = [];
  const order = () => existsSync(at("order")) ? readFileSync(at("order"), "utf8").trim().split("\n") : [];
  const host: HostedAppChanges = {
    paths, current: async () => true, background: () => {},
    withStartsHeld: async run => starts ? run() : undefined,
    managers: async () => { if (!managers) throw new Error("made up"); return managers; },
    agents: {
      home: cotalHome,
      async inventory(): Promise<HostedAgents[]> {
        if (!agents) throw new Error("made up");
        const row = ({ uid, id, application = "codex" }: Agent): HostedAgent => ({ name: uid, application, state: "running", cwd: home, startedAt: new Date().toISOString(), lifecycleUid: uid, ...(id ? { id } : {}) });
        return ["one", "two", "here"].map(space => ({ space, observedAt: new Date().toISOString(), state: "read" as const, agents: agents!.filter(agent => agent.space === space).map(row) }));
      },
      async stop(space, uid) {
        heldAtStop.push(appStartsHeld("codex") && !appStartsHeld("claude"));
        writeFileSync(at("order"), `${[...order(), `stop ${space} ${uid}`].join("\n")}\n`);
        onStop(uid);
        agents = agents?.filter(agent => agent.uid !== uid);
      },
    },
  };
  const ask: Ask = (request, as = caller) => serveHostedAppAccount(host, as, request);
  /** The first answer that says more than that it runs: the link and the code, a question, or the end. */
  const run = async (request: AppAccountRequest): Promise<AppAccountView> => {
    let view = await through(ask)(request, caller);
    for (const end = Date.now() + 60_000; view.phase === "pending" && Date.now() < end; await delay(50)) view = (await ask(read(request.operationId))).view;
    return view;
  };
  const fresh = (mode = "", signedIn: boolean | "key" = false) => {
    for (const name of ["approve", "deny", "signed-in", "sign-in.pid", "given", "order", "looking", "go"]) rmSync(at(name), { force: true });
    writeFileSync(at("mode"), mode);
    if (signedIn) writeFileSync(at("signed-in"), signedIn === "key" ? "key" : "");
    agents = []; managers = both(); starts = true; onStop = () => {}; heldAtStop = [];
  };
  const programGone = () => { try { process.kill(Number(readFileSync(at("sign-in.pid"), "utf8")), 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } };

  await cell("the app's own sign-in is shown, approved at its provider, and confirmed by the app", async () => {
    fresh();
    const request = start("sign-in"), { url, userCode } = approvalOf(await run(request));
    assert.equal(url, LINK);
    assert.match(userCode, /^[A-F0-9]{4}-[A-F0-9]{4}$/);
    assert.deepEqual(filesWith(home, userCode).found, [], "the code stands in no file, also not what the app printed");
    writeFileSync(at("approve"), "");
    assert.deepEqual(await ended(ask)(request.operationId), succeeded(request.operationId, "signed-in"));
    assert.equal(programGone(), true);
    assert.deepEqual(filesWith(home, userCode).found, []);
    assert.equal(short(await run(start("sign-in"))), "refused/already-signed-in");
  });
  await cell("a sign-in that is taken back ends the app's own program, and the app says that nobody was signed in", async () => {
    fresh();
    const request = start("sign-in");
    approvalOf(await run(request));
    await ask(cancel(request.operationId));
    assert.deepEqual(await ended(ask)(request.operationId), refused(request.operationId, "cancelled"));
    assert.deepEqual([programGone(), existsSync(at("signed-in"))], [true, false]);
  });
  await cell("a no at the provider, a provider that doesn't allow it, an older app and another address each have their reason", async () => {
    fresh();
    const denied = start("sign-in");
    approvalOf(await run(denied));
    writeFileSync(at("deny"), "");
    assert.deepEqual(await ended(ask)(denied.operationId), refused(denied.operationId, "sign-in-failed"));
    for (const [mode, reason] of [["disabled", "device-approval-disabled"], ["old", "app-update-needed"], ["wrong-host", "approval-invalid"]] as const) {
      fresh(mode);
      assert.equal(short(await run(start("sign-in"))), `refused/${reason}`);
    }
  });
  await cell("an app without such a sign-in, an unknown one and one that isn't installed start nothing", async () => {
    fresh();
    for (const name of ["claude", "opencode", "nothing"]) assert.equal(short(await run(start("sign-in", name))), "refused/not-available", name);
    rmSync(join(tools, "codex"));
    assert.deepEqual([short(await run(start("sign-in"))), short(await run(start("sign-out")))], ["refused/not-installed", "refused/not-installed"]);
    writeFileSync(join(tools, "codex"), codex, { mode: 0o700 });
    assert.equal(existsSync(at("sign-in.pid")), false);
  });

  const given = () => existsSync(at("given")) ? readFileSync(at("given"), "utf8") : undefined;
  const giveKey = async (key: string, over: { id?: string; instance?: string; enc?: string } = {}): Promise<AppAccountView> => {
    const request = start("set-key"), id = request.operationId, to = sealOf(await run(request));
    await ask({ op: "seal", operationId: id, sealed: await sealKey(to, over.id ?? id, key, over) });
    return ended(ask)(id);
  };
  await cell("a sealed key goes to Codex on its standard input and stands nowhere else", async () => {
    fresh();
    const key = madeUpKey(), request = start("set-key"), id = request.operationId, sealed = await sealKey(sealOf(await run(request)), id, key);
    assert.equal(given(), undefined, "Codex is not started before the key is there");
    await ask({ op: "seal", operationId: id, sealed });
    assert.deepEqual(await ended(ask)(id), succeeded(id, "key-set"));
    assert.equal(given(), createHash("sha256").update(key).digest("hex"), "the whole key, and in no argument or variable");
    const files = filesWith(home, key, sealed);
    assert.deepEqual(files.found, []);
    assert.ok(files.read >= 5, `only ${files.read} files were looked at`);
    assert.deepEqual([short(await run(start("set-key"))), short(await run(start("sign-in")))], ["refused/already-has-key", "refused/already-has-key"]);
  });
  await cell("a key for another operation or Manager, one that is sealed otherwise, and a text that is no key change nothing", async () => {
    fresh();
    const cases: [string, string, Parameters<typeof giveKey>[1]?][] = [["another operation", madeUpKey(), { id: operationId() }], ["another Manager", madeUpKey(), { instance: "other" }], ["another cipher", madeUpKey(), { enc: "A128GCM" }],
      ["two lines", "sk-one\nsk-two"], ["a space", "sk-one two"], ["nothing", ""], ["another alphabet", "sk-\u00e9"]];
    for (const [what, key, over] of cases) assert.equal(short(await giveKey(key, over)), "refused/key-invalid", what);
    assert.deepEqual([given(), existsSync(at("signed-in"))], [undefined, false]);
  });
  await cell("a key never replaces a sign-in, also not one that somebody made meanwhile on the computer, and an app that takes none says so", async () => {
    fresh("", true);
    assert.equal(short(await run(start("set-key"))), "refused/already-signed-in");
    fresh();
    const request = start("set-key"), id = request.operationId, to = sealOf(await run(request));
    writeFileSync(at("signed-in"), "");
    await ask({ op: "seal", operationId: id, sealed: await sealKey(to, id, madeUpKey()) });
    assert.deepEqual([await ended(ask)(id), given()], [refused(id, "already-signed-in"), undefined]);
    assert.deepEqual([short(await run(start("set-key", "claude"))), short(await run(start("set-key", "opencode"))), short(await run(start("set-key", "nothing")))], ["refused/unsupported", "refused/unsupported", "refused/not-available"]);
    fresh("no-keys");
    assert.equal(short(await giveKey(madeUpKey())), "refused/sign-in-failed");
  });
  await cell("a key that is taken back, or overtaken by a sign-in on the computer, while the service looks for the last time never reaches the app", async () => {
    const cases: [AppAccountRefusal, (id: string) => void][] = [["cancelled", id => { void ask(cancel(id)); }], ["already-signed-in", () => writeFileSync(at("signed-in"), "")]];
    for (const [reason, meanwhile] of cases) {
      fresh();
      const request = start("set-key"), id = request.operationId, sealed = await sealKey(sealOf(await run(request)), id, madeUpKey());
      writeFileSync(at("mode"), "waits");
      const sent = ask({ op: "seal", operationId: id, sealed });
      await until("the last look", () => existsSync(at("looking")));
      meanwhile(id);
      writeFileSync(at("go"), "");
      await sent;
      assert.deepEqual([await ended(ask)(id), given()], [refused(id, reason), undefined]);
    }
  });

  const signOut = async (name = "codex"): Promise<{ id: string; confirmation: string; agents: number; use?: AppUse }> => { const request = start("sign-out", name); return { id: request.operationId, ...questionOf(await run(request)) }; };
  const confirm = async ({ id, confirmation }: { id: string; confirmation: string }): Promise<AppAccountView> => run({ op: "confirm", operationId: id, confirmation });
  await cell("a sign-out counts the person's agents in every space, whatever a space calls them, stops them after the yes, and signs out last", async () => {
    fresh("", true);
    agents = [mine("one", "first"), mine("two", "second"), { space: "here", uid: "local", id: "local.local" }, { ...mine("two", "other-app"), application: "claude" }];
    const question = await signOut();
    assert.deepEqual([question.agents, order()], [3, []]);
    assert.deepEqual(await confirm(question), succeeded(question.id, "signed-out"));
    assert.deepEqual(order(), ["stop one first", "stop two second", "stop here local", "logout"]);
    assert.deepEqual([heldAtStop, appStartsHeld("codex"), agents?.map(agent => agent.uid)], [[true, true, true], false, ["other-app"]]);
    assert.equal(short(await run(start("sign-out"))), "refused/already-signed-out");
  });
  await cell("the question says whether an account or a key goes, and the yes counts for that one", async () => {
    fresh("", true);
    const account = await signOut();
    writeFileSync(at("signed-in"), "key");
    assert.deepEqual([account.use, await confirm(account), order()], ["account", refused(account.id, "sign-in-changed"), []]);
    const key = await signOut();
    assert.deepEqual([key.use, await confirm(key), existsSync(at("signed-in"))], ["key", succeeded(key.id, "signed-out"), false]);
  });
  await cell("an agent that started after the question keeps everything as it is, one that ended by itself does not", async () => {
    fresh("", true);
    agents = [mine("one", "first"), mine("one", "second")];
    const changed = await signOut();
    agents.push(mine("two", "new"));
    assert.deepEqual([await confirm(changed), order()], [refused(changed.id, "agents-changed"), []]);
    agents = [mine("one", "first"), mine("one", "second")];
    const fewer = await signOut();
    agents.shift();
    assert.deepEqual([await confirm(fewer), order()], [succeeded(fewer.id, "signed-out"), ["stop one second", "logout"]]);
  });
  await cell("an agent whose end isn't seen keeps the app signed in, and new agents may start again", async () => {
    for (const [why, stop] of [["the Stop failed", () => { throw new Error("made up"); }], ["it still runs", (uid: string) => { agents = [{ ...agents![0]!, uid: `${uid}-again` }]; }],
      ["the list can't be read any more", () => { agents = undefined; }]] as const) {
      fresh("", true);
      agents = [mine("one", "first")];
      const question = await signOut();
      onStop = stop;
      assert.deepEqual(await confirm(question), incomplete(question.id, "agent-end-unconfirmed"), why);
      assert.deepEqual([order(), existsSync(at("signed-in")), appStartsHeld("codex")], [["stop one first"], true, false], why);
    }
  });
  await cell("another person's agent keeps the app signed in, whichever space it is in", async () => {
    fresh("", true);
    const theirs = (space: string, owner: string): Agent => ({ space, uid: "theirs", id: `${owner}.theirs` }), another = { account: "b".repeat(64), owner: names.two! };
    for (const [why, agent, there] of [["another name in the caller's space", theirs("one", "u_other"), both()], ["the name of another space", theirs("one", names.two!), both()],
      ["another name in the other space", theirs("two", "u_other"), both()], ["the caller's name, but of their own space", theirs("two", names.one!), both()],
      ["a space of another account of this computer", mine("two", "second"), allManagers(another)]] as const) {
      agents = [mine("one", "first"), agent]; managers = there;
      const other = await run(start("sign-out"));
      assert.deepEqual([short(other), "agents" in other], ["refused/other-owner", false], why);
    }
    assert.deepEqual([order(), existsSync(at("signed-in"))], [[], true]);
  });
  await cell("an agent whose person can't be told keeps the app signed in too, also when that is so only after the question", async () => {
    fresh("", true);
    agents = [mine("one", "first"), mine("two", "second")];
    const question = await signOut(), unsigned = both().map(row => row.space === "one" ? { ...row, person: undefined } : row);
    for (const [why, there] of [["the account of the other space is not known", allManagers()], ["the caller's own space has none", unsigned],
      ["the caller's Manager runs for somebody else", both().map(row => row.space === "one" ? { ...row, person: { account, owner: "u_other" } } : row)],
      ["the other space's Manager is gone", both().filter(row => row.space !== "two")], ["no Manager answers", undefined]] as const) {
      managers = there && [...there];
      assert.equal(short(await run(start("sign-out"))), "refused/agents-unconfirmed", why);
    }
    managers = allManagers();
    assert.equal(short(await confirm(question)), "refused/agents-unconfirmed");
    assert.deepEqual([order(), existsSync(at("signed-in")), appStartsHeld("codex")], [[], true, false]);
    agents = [mine("one", "first")]; managers = unsigned;
    assert.equal((await signOut()).agents, 1, "the caller's own space needs no other account");
  });
  await cell("a list that can't be read, an older Manager and a held computer stop nothing", async () => {
    fresh("", true);
    agents = [{ space: "one", uid: "nameless" }]; assert.equal(short(await run(start("sign-out"))), "refused/agents-unconfirmed");
    agents = undefined; assert.equal(short(await run(start("sign-out"))), "refused/agents-unconfirmed");
    agents = []; managers = [...both(), { space: "old", holdsStarts: false }]; assert.equal(short(await run(start("sign-out"))), "refused/manager-update-needed");
    managers = both();
    const question = await signOut();
    starts = false;
    assert.equal(short(await confirm(question)), "refused/busy");
    assert.deepEqual([order(), existsSync(at("signed-in")), appStartsHeld("codex")], [[], true, false]);
  });
  await cell("a copy in an agent's profile, a sign-in from the environment and a sign-out that changed nothing are said", async () => {
    fresh("", true);
    recordMesh({ space: "one", root: home, server: "nats://127.0.0.1:4222", mode: "open", ts: new Date().toISOString() });
    const profile = namedSeatHomeDir(home, "codex", "one", "old");
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    writeFileSync(join(profile, "auth.json"), "stand-in only");
    const copy = await signOut();
    assert.deepEqual(await confirm(copy), incomplete(copy.id, "agent-profile-copy"));
    rmSync(join(profile, "auth.json"));
    fresh("stays", true);
    assert.equal(short(await confirm(await signOut())), "unknown/change-failed");
    writeFileSync(at("claude-signed-in"), "");
    process.env.ANTHROPIC_API_KEY = "stand-in only";
    try {
      const environment = await signOut("claude");
      assert.deepEqual(await confirm(environment), incomplete(environment.id, "environment-sign-in"));
    } finally { delete process.env.ANTHROPIC_API_KEY; }
  });
  await cell("this computer's own switch refuses a sign-in and a sign-out, also after its question", async () => {
    fresh("", true);
    const question = await signOut();
    agentAppsFromCloud.set(false);
    assert.deepEqual([short(await run(start("sign-in"))), short(await run(start("sign-out"))), short(await confirm(question))], ["refused/switched-off", "refused/switched-off", "refused/switched-off"]);
    agentAppsFromCloud.set(true);
    assert.deepEqual([order(), existsSync(at("signed-in")), existsSync(at("unexpected"))], [[], true, false]);
  });
}

if (process.argv[2] === "crash") await crashed(process.argv[3]!, process.argv[4]!, process.argv[5]!);
else {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-app-account-")));
  // A unix socket path is short, so the runtime directory is too, whatever TMPDIR says.
  const runtime = realpathSync(mkdtempSync("/tmp/aaa-"));
  Object.assign(process.env, { HOME: root, XDG_RUNTIME_DIR: runtime, ...smokeTelemetryOff });
  // The service waits with timers that keep no process up, because its socket does that. Here this one does.
  const up = setInterval(() => {}, 60_000);
  try {
    await contract();
    await signIns(root);
    await questions(root);
    await keysAsked(root);
    await crashes(root);
    await hosted(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
    rmSync(runtime, { force: true, recursive: true });
    clearInterval(up);
  }
  finish();
}
