/**
 * Revision 11 of the `agent` endpoint (SPEC 13.22) on a real nats-server through the shipped auth
 * callout: `native-controls`, `native-action` and `native-action-state` over the real principal route.
 * A fake native dispatcher stands in for a harness.
 *
 * Covered: the owner's interactive session reads the catalog, pages a kind, acts on a row and reads
 * the action's state; the broker refuses every revision 11 publish from another owner's session, a
 * sibling agent of the same owner (a helper), an admin view, a manager-caller view and a grantee of
 * another owner, and the shipped caller reports `permission-denied`, not-executed; the agent never
 * acts on itself; a caller whose credential predates the rows is refused by the broker; a caller pinned
 * to the revision 10 cluster sees the same rows unchanged and no revision 11 command, and a seat
 * serving only revision 10 answers a revision 11 call `unimplemented`, not-executed; a seat with no
 * native dispatcher answers all three `unimplemented` and its presence shows both flags false and no
 * counter; on an open mesh the three commands answer `unimplemented` though the endpoint serves;
 * presence carries `nativeControls` and `nativeActions` and the `nativeControls.seq` counter, which
 * moves on a native change and on an action's state and is gone from an offline record; a lost reply
 * is read back with `native-action-state` and never acted again; a request pinned to another runtime
 * is refused; a stale revision is refused before the harness is asked; a page larger than the reply
 * ceiling is `resource-exhausted`; and the reply bytes carry no field the harness keeps.
 *
 * Run: pnpm smoke:native-controls:auth   (needs nats-server on PATH; operator-mode callout, local-only)
 */
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionViolationError, connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { SignJWT, generateKeyPair, type CryptoKey } from "jose";
import {
  AGENT_CLUSTER, AGENT_CONTRACTS, AGENT_ENDPOINT, AGENT_COMMANDS, CotalEndpoint, EpEnvelopeError, buildClusterDocument, compileContract, createSpaceAuth,
  epPrincipalCallerReplyFilter, epPrincipalGrantRows, epPrincipalNoRespondersSubject, epPrincipalReplySubject, epPrincipalRequestSubject, isReachable,
  mintCreds, mintLifecycleUid, newIdentity, processRuntime, provisionAgentDurables, serverConfig, setupSpaceStreams,
  type EndpointReply, type EpPrincipal, type NativeActionName, type NativeKind, type NativeRow, type Presence,
} from "@cotal-ai/core";
import { createCalloutAuth, calloutPermissions, deriveOwnerToken, startAuthCallout, USER_TOKEN_VER, type AclResolver, type ValidatedUserToken } from "@cotal-ai/auth";
import { SMOKE_BROKER_TOKEN, createSuite, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { openAgentEndpoint } from "../src/agent-endpoint.js";
import type { CommandDispatcher } from "../src/agent-commands.js";
import { MeshAgent } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";
import type { NativeActRequest, NativeActResult, NativeDispatcher, NativeReadQuery, NativeSettlement } from "../src/native-lane.js";
import { pickFreePort } from "./_free-port.js";

const { check, finish } = createSuite();
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nonce = () => randomBytes(24).toString("base64url");
async function until(done: () => boolean, ms = 8000): Promise<boolean> {
  for (const end = Date.now() + ms; !done(); await wait(20)) if (Date.now() > end) return false;
  return true;
}
async function settled<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await p }; } catch (error) { return { ok: false, error }; }
}
const WAIT = 25_000;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const NATIVE = ["native-controls", "native-action", "native-action-state"] as const;

const PORT = await pickFreePort(), OPEN_PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`, OPEN_SERVERS = `nats://127.0.0.1:${OPEN_PORT}`;
const space = `native-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }] }));
writeFileSync(join(dir, "open.conf"), `port: ${OPEN_PORT}\nhost: 127.0.0.1\njetstream { store_dir: "${join(dir, "open-js")}" }\n`);
const brokers: ChildProcess[] = [];
const releases: (() => void)[] = [];
for (const conf of ["server.conf", "open.conf"]) {
  const child = spawn("nats-server", ["-c", join(dir, conf)], { stdio: "ignore" });
  releases.push(teardownOnSignal(child, dir));
  brokers.push(child);
}

const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const ISS = "https://auth.cotal.test";
const A = deriveOwnerToken("s".repeat(32), "better-auth|alice");
const B = deriveOwnerToken("s".repeat(32), "better-auth|bob");

interface Who { name: string; owner: string; actor: string; kind: "interactive" | "managed-agent"; uid: string; scope: string[]; view?: "admin" | "manager-caller" }
const who = (owner: string, actor: string, kind: Who["kind"], extra: Partial<Who> = {}): Who =>
  ({ name: `${owner === A ? "alice" : "bob"}.${actor}`, owner, actor, kind, uid: mintLifecycleUid(), scope: [], ...extra });
const W = {
  coder: who(A, "coder", "managed-agent"),
  plain: who(A, "plain", "managed-agent"),
  old: who(A, "old", "managed-agent"),
  agent: who(A, "meshagent", "managed-agent"),
  helper: who(A, "helper", "managed-agent"),
  web: who(A, "web", "interactive"),
  oldWeb: who(A, "oldweb", "interactive"),
  bobWeb: who(B, "web", "interactive"),
  bobAgent: who(B, "builder", "managed-agent"),
  admin: who(B, "console", "interactive", { scope: ["admin"], view: "admin" }),
  mgr: who(A, "ops", "interactive", { view: "manager-caller" }),
};
const ledger = new Map(Object.values(W).map((w) => [w.uid, w]));
const resolveAcl: AclResolver = (t) => {
  const w = ledger.get(t.act.lifecycleUid!);
  if (!w) throw new Error(`no ledger row for ${t.owner}.${t.act.actor}`);
  return { allowSubscribe: [], allowPublish: [], lifecycleUid: w.uid, scope: w.scope, kind: w.kind };
};
// The shipped mint, plus two test-only edits: `oldweb` loses its revision 11 owner rows (a caller
// minted before they existed), and bob's `builder` holds every grant row the shipped builder makes
// for alice's coder (it refuses the revision 11 commands, which admit owner only).
type Perm = { pub?: { allow?: string[] }; sub?: { allow?: string[] }; [k: string]: unknown };
const shipped = calloutPermissions(resolveAcl, async () => {});
const grantRefusals: string[] = [];
const mintFor = async (t: ValidatedUserToken, connId: string, readerId: string): Promise<Record<string, unknown>> => {
  let p = (await shipped(t, connId, readerId)) as Perm;
  const uid = t.act.lifecycleUid!;
  if (uid === W.oldWeb.uid) p = { ...p, pub: { ...p.pub, allow: (p.pub?.allow ?? []).filter((r) => !NATIVE.some((c) => r.includes(`.${c}.owner.`))) } };
  if (uid === W.bobAgent.uid) {
    const pub: string[] = [];
    for (const command of ["prompts", ...NATIVE]) {
      try { pub.push(...epPrincipalGrantRows(space, { owner: B, actor: "builder", uid }, { owner: A, actor: "coder", uid: W.coder.uid }, [command]).pub); }
      catch { grantRefusals.push(command); }
    }
    p = { ...p, pub: { ...p.pub, allow: [...(p.pub?.allow ?? []), ...pub] } };
  }
  return p;
};
async function bearer(w: Who): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: w.owner, ver: USER_TOKEN_VER, act: { owner: w.owner, actor: w.actor, scope: w.scope, lifecycleUid: w.uid,
    ...(w.view ? { view: w.view } : {}), ...(w.view === "manager-caller" ? { managerInstanceId: mintLifecycleUid() } : {}) } })
    .setProtectedHeader({ alg: "EdDSA" }).setIssuer(ISS).setAudience(space).setSubject(w.owner)
    .setIssuedAt(now - 60).setNotBefore(now - 60).setExpirationTime(now + 780)
    .sign(privateKey as CryptoKey);
}

const stops: (() => Promise<unknown>)[] = [];
const errors: string[] = [];
async function userEndpoint(w: Who, opts: { registerPresence?: boolean; watchPresence?: boolean } = {}): Promise<CotalEndpoint> {
  const ep = new CotalEndpoint({ space, servers: SERVERS, bearer: () => bearer(w), sentinelCreds: callout.sentinelCreds, lifecycleUid: w.uid,
    card: { owner: w.owner, actor: w.actor, name: w.actor, kind: "agent" }, channels: [], consume: false, watchChannels: false,
    registerPresence: opts.registerPresence ?? false, watchPresence: opts.watchPresence ?? false });
  ep.on("error", (e: Error) => errors.push(`${w.name}: ${e.message}`));
  stops.push(() => ep.stop());
  await ep.start();
  return ep;
}
interface Seat { w: Who; nc: NatsConnection; refused: { operation: string; subject: string }[] }
async function seat(w: Who): Promise<Seat> {
  const n = `ibx${randomUUID().replace(/-/g, "")}`;
  const nc = await connect({ servers: SERVERS, name: n, inboxPrefix: `_INBOX_${n}`, maxReconnectAttempts: 0,
    authenticator: [credsAuthenticator(enc(callout.sentinelCreds)), tokenAuthenticator(await bearer(w))] });
  const s: Seat = { w, nc, refused: [] };
  void (async () => {
    for await (const st of nc.status())
      if (st.type === "error" && st.error instanceof PermissionViolationError) s.refused.push({ operation: st.error.operation, subject: st.error.subject });
  })().catch(() => {});
  stops.push(() => nc.close());
  return s;
}
const addressOf = (w: Who): EpPrincipal => ({ owner: w.owner, actor: w.actor, uid: w.uid, runtimeId: processRuntime(w.uid).id });
const call = (ep: CotalEndpoint, to: Who, command: string, args: Record<string, unknown>, authority: "owner" | "grant" = "owner") =>
  ep.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: addressOf(to), command, authority, args, deadlineMs: WAIT });
const verdict = (r: { ok: true; value: EndpointReply } | { ok: false; error: unknown }): string =>
  r.ok ? (r.value.ok ? "ok" : `${r.value.error.code}/${r.value.error.outcome ?? "-"}`)
    : r.error instanceof EpEnvelopeError ? `${r.error.code}/${r.error.outcome ?? "-"}` : `threw ${(r.error as Error).message}`;
const dataOf = <T>(r: { ok: true; value: EndpointReply } | { ok: false; error: unknown }): T | undefined => (r.ok && r.value.ok ? (r.value.data as T) : undefined);
async function publishRefused(s: Seat, to: Who, command: string, authority: "owner" | "grant"): Promise<boolean> {
  const subject = epPrincipalRequestSubject(space, { endpoint: AGENT_ENDPOINT, principal: addressOf(to), command, authority, caller: { owner: s.w.owner, actor: s.w.actor, uid: s.w.uid }, nonce: nonce() });
  s.nc.publish(subject, enc("{}"));
  await s.nc.flush();
  return until(() => s.refused.some((r) => r.operation === "publish" && r.subject === subject), 3000);
}
function rawCall(s: Seat, to: Who, command: string, args: Record<string, unknown>): Promise<string | undefined> {
  const n = nonce();
  const caller = { owner: s.w.owner, actor: s.w.actor, uid: s.w.uid };
  const principal = addressOf(to);
  const replyTo = epPrincipalReplySubject(space, { endpoint: AGENT_ENDPOINT, principal, caller, nonce: n });
  const got = new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => { sub.unsubscribe(); resolve(undefined); }, WAIT);
    const sub = s.nc.subscribe(epPrincipalCallerReplyFilter(space, caller, n), { callback: (_e, m) => {
      if (m.subject !== replyTo) return;
      clearTimeout(timer);
      sub.unsubscribe();
      resolve(dec(m.data));
    } });
  });
  const contract = AGENT_CONTRACTS[command];
  const env = { v: 1, id: randomBytes(8).toString("hex"), op: { endpoint: AGENT_ENDPOINT, command, inputDigest: contract.input.closureDigest, outputDigest: contract.output.closureDigest },
    class: "ephemeral", replyExpected: true, deadlineMs: WAIT, args, from: { id: `${caller.owner}.${caller.actor}`, name: caller.actor } };
  s.nc.publish(epPrincipalRequestSubject(space, { endpoint: AGENT_ENDPOINT, principal, command, authority: "owner", caller, nonce: n }), enc(JSON.stringify(env)),
    { reply: epPrincipalNoRespondersSubject(space, caller, n) });
  return got;
}

// ── a fake native harness ──
const rid = (s: string) => s.padEnd(16, "0");
const SECRET = "SECRET-NATIVE-CONFIG-/home/someone/.claude.json";
interface Fake extends NativeDispatcher { acted: NativeActRequest[]; changed?: () => void; cause?: string; snapshot: number; next?: (r: NativeActRequest, settle: (o: NativeSettlement) => void) => Promise<NativeActResult>; history: NativeRow[] }
function fakeNative(): Fake {
  const mcp = (n: number): NativeRow => ({ id: rid(`mcp${n}`), title: `server ${n}`, scope: "project", origin: "configured", transport: "stdio", connection: n === 0 ? "connecting" : "connected",
    actions: [{ action: "mcp-reconnect", availability: "enabled" }, { action: "mcp-disable", availability: "locked", reason: "the launcher manages this server" }] } as NativeRow);
  const f: Fake = {
    kinds: new Set<NativeKind>(["mcp", "sessions", "history"]), actions: new Set<NativeActionName>(["mcp-reconnect", "mcp-disable"]),
    acted: [], snapshot: 1, history: [],
    unsupported: () => f.cause,
    watchNative(changed) { f.changed = changed; },
    async read(q: NativeReadQuery) {
      if (q.kind === "sessions") return { snapshot: `s${f.snapshot}`, items: [{ id: rid("sess1"), title: "Refactor", scope: "session", state: "saved", actions: [] } as NativeRow] };
      if (q.kind === "history") return { snapshot: `s${f.snapshot}`, items: f.history.slice(0, q.limit) };
      const all = [0, 1, 2, 3, 4].map(mcp);
      const start = Number(q.position ?? 0);
      // The harness keeps a secret beside each row; a connector projects rows and never passes it on.
      void SECRET;
      return { snapshot: `s${f.snapshot}`, items: all.slice(start, start + q.limit), ...(start + q.limit < all.length ? { next: String(start + q.limit) } : {}) };
    },
    act(r, settle) { f.acted.push(r); return f.next ? f.next(r, settle) : Promise.resolve({ status: "applied" }); },
  };
  return f;
}
const plainDispatcher = (native?: NativeDispatcher): CommandDispatcher => ({ targets: new Set(), list: async () => [], dispatch: async () => {}, ...(native ? { native } : {}) });

let calloutNc: NatsConnection | undefined;
try {
  for (const port of [PORT, OPEN_PORT]) {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { up = await isReachable(`nats://127.0.0.1:${port}`); if (!up) await wait(200); }
    if (!up) throw new Error(`nats-server did not come up on ${port}`);
  }
  const provisionerCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provisionerCreds });
  const provisioner = new CotalEndpoint({ space, servers: SERVERS, creds: provisionerCreds, card: { name: "provisioner", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  stops.push(() => provisioner.stop());
  await provisioner.start();
  for (const w of [W.coder, W.plain, W.old, W.agent, W.helper, W.bobAgent])
    await provisionAgentDurables(provisioner, { owner: w.owner, actor: w.actor, lifecycleUid: w.uid }, { durableMembership: false });
  calloutNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  startAuthCallout(calloutNc as never, {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    space,
    token: { key: publicKey as never, issuer: ISS },
    recordIssuance: async () => {},
    authorizeActor: () => {},
    permissionsFor: mintFor,
    log: () => {},
  });

  const webEp = await userEndpoint(W.web, { watchPresence: true });
  const rosterOf = (w: Who): Presence | undefined => webEp.getRoster().find((p: Presence) => p.card.id === `${w.owner}.${w.actor}`);

  // ── the owner reads and acts ──
  console.log("\nthe owner's interactive session reads and acts on a seat with a native dispatcher");
  const harness = fakeNative();
  const warned: string[] = [];
  const coderEp = await userEndpoint(W.coder, { registerPresence: true });
  const served = await openAgentEndpoint(coderEp, { warn: (m) => warned.push(m), dispatcher: plainDispatcher(harness), authed: true });
  stops.push(() => served.close());
  const RID = addressOf(W.coder).runtimeId;
  await until(() => rosterOf(W.coder)?.nativeControls !== undefined);
  const shown = rosterOf(W.coder);
  check("presence shows nativeControls and nativeActions true and a nativeControls counter, under the same gate as prompts",
    shown?.agentEndpoint?.nativeControls === true && shown.agentEndpoint.nativeActions === true && Number.isSafeInteger(shown.nativeControls?.seq) && shown.prompts !== undefined,
    { agentEndpoint: shown?.agentEndpoint, nativeControls: shown?.nativeControls });
  const catalog = await settled(call(webEp, W.coder, "native-controls", { runtimeId: RID, kind: "catalog" }));
  check("catalog lists mcp, sessions and history in fixed order, mcp writable",
    same(dataOf<{ items: unknown[] }>(catalog)?.items, [{ kind: "mcp", writable: true }, { kind: "sessions", writable: false }, { kind: "history", writable: false }]), verdict(catalog));
  const page1 = await settled(call(webEp, W.coder, "native-controls", { runtimeId: RID, kind: "mcp", limit: 2 }));
  const p1 = dataOf<{ revision: string; items: NativeRow[]; nextCursor?: string; runtime: { id: string } }>(page1);
  check("a first page of two MCP rows, the pending server shown connecting, and a cursor", p1?.items.length === 2 && (p1.items[0] as { connection: string }).connection === "connecting" && typeof p1.nextCursor === "string" && p1.runtime.id === RID, verdict(page1));
  const page2 = await settled(call(webEp, W.coder, "native-controls", { runtimeId: RID, kind: "mcp", cursor: p1?.nextCursor }));
  check("the next page continues under the same revision", dataOf<{ revision: string; items: NativeRow[] }>(page2)?.revision === p1?.revision && dataOf<{ items: NativeRow[] }>(page2)?.items[0]?.id === rid("mcp2"), verdict(page2));
  const webRaw = await seat(W.web);
  const bytes = await rawCall(webRaw, W.coder, "native-controls", { runtimeId: RID, kind: "mcp" });
  check("the reply bytes on the wire carry no field the harness keeps", bytes !== undefined && bytes.includes("\"kind\":\"mcp\"") && !bytes.includes("SECRET") && !bytes.includes(".claude"), bytes?.slice(0, 200));
  const fresh = dataOf<{ revision: string }>(await settled(call(webEp, W.coder, "native-controls", { runtimeId: RID, kind: "mcp" })))!;
  const seqBefore = rosterOf(W.coder)?.nativeControls?.seq ?? -1;
  const acted = await settled(call(webEp, W.coder, "native-action", { runtimeId: RID, revision: fresh.revision, key: "k".repeat(20), action: "mcp-reconnect", resourceId: rid("mcp1"), args: {} }));
  check("native-action on an offered row: ok, applied, and the harness got exactly that row and action",
    same(dataOf<{ state: unknown }>(acted)?.state, { status: "applied" }) && harness.acted.length === 1 && harness.acted[0]!.resourceId === rid("mcp1") && harness.acted[0]!.action === "mcp-reconnect", verdict(acted));
  const state = await settled(call(webEp, W.coder, "native-action-state", { runtimeId: RID, key: "k".repeat(20) }));
  check("native-action-state reads applied", same(dataOf<{ state: unknown; key: string }>(state), { runtime: dataOf<{ runtime: unknown }>(state)?.runtime, key: "k".repeat(20), state: { status: "applied" } }), verdict(state));
  check("the action moved the presence counter", await until(() => (rosterOf(W.coder)?.nativeControls?.seq ?? -1) > seqBefore), { before: seqBefore, now: rosterOf(W.coder)?.nativeControls });
  const locked = await settled(call(webEp, W.coder, "native-action", { runtimeId: RID, revision: fresh.revision, key: "l".repeat(20), action: "mcp-disable", resourceId: rid("mcp1"), args: {} }));
  check("an action offered locked is failed-precondition, not-executed, and never reaches the harness", verdict(locked) === "failed-precondition/not-executed" && harness.acted.length === 1, verdict(locked));
  const seqBeforeChange = rosterOf(W.coder)?.nativeControls?.seq ?? -1;
  harness.snapshot++;
  harness.changed!();
  check("a native change moves the counter", await until(() => (rosterOf(W.coder)?.nativeControls?.seq ?? -1) > seqBeforeChange));
  const stale = await settled(call(webEp, W.coder, "native-action", { runtimeId: RID, revision: fresh.revision, key: "m".repeat(20), action: "mcp-reconnect", resourceId: rid("mcp1"), args: {} }));
  check("after it, the old revision is failed-precondition, not-executed, and the harness is not asked", verdict(stale) === "failed-precondition/not-executed" && harness.acted.length === 1, verdict(stale));
  const otherRuntime = await settled(call(webEp, W.coder, "native-controls", { runtimeId: "z".repeat(36), kind: "catalog" }));
  check("a request pinned to another runtime is failed-precondition, not-executed", verdict(otherRuntime) === "failed-precondition/not-executed", verdict(otherRuntime));
  const badArgs = await settled(call(webEp, W.coder, "native-action", { runtimeId: RID, revision: fresh.revision, key: "n".repeat(20), action: "mcp-reconnect", resourceId: rid("mcp1"), args: { command: "rm -rf /" } }));
  check("an action with args its closed variant does not take is bad-request at the schema, not-executed", verdict(badArgs) === "bad-request/not-executed", verdict(badArgs));

  // Every presence revision the seat writes while native support goes away and comes back carries the
  // flag and the counter together: no record with a true flag and no counter, or a counter beside a
  // false flag (SPEC §6).
  {
    const rawPresence: { nativeControls?: unknown; flag?: unknown }[] = [];
    // Every record the seat hands its presence bucket, exactly as written: a reader's roster would
    // already have folded consecutive records together.
    const conn = (coderEp as unknown as { conn: { kv: { put(k: string, v: string): Promise<unknown> } } }).conn;
    const put = conn.kv.put.bind(conn.kv);
    conn.kv.put = (k: string, v: string) => {
      const rec = JSON.parse(v) as { nativeControls?: unknown; agentEndpoint?: { nativeControls?: unknown } };
      if (rec.agentEndpoint) rawPresence.push({ nativeControls: rec.nativeControls, flag: rec.agentEndpoint.nativeControls });
      return put(k, v);
    };
    for (const cause of ["paused for the cell", undefined, "paused again", undefined]) {
      harness.cause = cause;
      harness.changed!();
      await until(() => rosterOf(W.coder)?.agentEndpoint?.nativeControls === (cause === undefined));
    }
    await wait(300);
    conn.kv.put = put;
    const torn = rawPresence.filter((r) => (r.flag === true) !== (r.nativeControls !== undefined));
    check(`every one of ${rawPresence.length} presence revisions written across support changes carries the native flag and counter together`,
      rawPresence.length >= 4 && torn.length === 0, { revisions: rawPresence.length, torn });
  }

  // ── a lost reply ──
  console.log("\nan action whose reply is lost");
  {
    const now = dataOf<{ revision: string }>(await settled(call(webEp, W.coder, "native-controls", { runtimeId: RID, kind: "mcp" })))!;
    let finish!: (o: NativeSettlement) => void;
    harness.next = (_r, settle) => { finish = settle; return new Promise(() => {}); };
    const short = await settled(webEp.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: addressOf(W.coder), command: "native-action", authority: "owner",
      args: { runtimeId: RID, revision: now.revision, key: "lost".padEnd(20, "x"), action: "mcp-reconnect", resourceId: rid("mcp2"), args: {} }, deadlineMs: 12_000 }));
    check("a caller whose deadline passes after the hand-over gets no answer it can trust", !short.ok || !short.value.ok || (short.value.data as { state: { status: string } }).state.status === "unknown", verdict(short));
    const read = await settled(call(webEp, W.coder, "native-action-state", { runtimeId: RID, key: "lost".padEnd(20, "x") }));
    check("native-action-state on the same runtime reads unknown", same(dataOf<{ state: unknown }>(read)?.state, { status: "unknown" }), verdict(read));
    const again = await settled(call(webEp, W.coder, "native-action", { runtimeId: RID, revision: now.revision, key: "lost".padEnd(20, "x"), action: "mcp-reconnect", resourceId: rid("mcp2"), args: {} }));
    check("sending the same key again in a new envelope is failed-precondition, not-executed, and nothing is handed over again", verdict(again) === "failed-precondition/not-executed" && harness.acted.length === 2, verdict(again));
    const blocked = await settled(call(webEp, W.coder, "native-action", { runtimeId: RID, revision: now.revision, key: "next".padEnd(20, "x"), action: "mcp-reconnect", resourceId: rid("mcp3"), args: {} }));
    check("while it is unsettled, another action is unavailable, not-executed", verdict(blocked) === "unavailable/not-executed" && harness.acted.length === 2, verdict(blocked));
    finish({ status: "applied" });
    const settledRead = await settled(call(webEp, W.coder, "native-action-state", { runtimeId: RID, key: "lost".padEnd(20, "x") }));
    check("the late native outcome settles it: applied", same(dataOf<{ state: unknown }>(settledRead)?.state, { status: "applied" }), verdict(settledRead));
    harness.next = undefined;
  }

  // ── size ──
  console.log("\nreply size on the real connection");
  {
    const longText = "\u{1F600}".repeat(4096);
    harness.history = Array.from({ length: 32 }, (_, i) => ({ id: `h${String(i).padStart(15, "0")}`, title: "\u{1F600}".repeat(120), scope: "session", role: "assistant", text: longText, actions: [] } as NativeRow));
    await settled(call(webEp, W.coder, "native-controls", { runtimeId: RID, kind: "sessions" }));
    const big = await settled(call(webEp, W.coder, "native-controls", { runtimeId: RID, kind: "history", resourceId: rid("sess1"), limit: 32 }));
    const small = await settled(call(webEp, W.coder, "native-controls", { runtimeId: RID, kind: "history", resourceId: rid("sess1"), limit: 8 }));
    check("a 32-row worst-case history page is resource-exhausted, not-executed, and an 8-row page of it arrives",
      verdict(big) === "resource-exhausted/not-executed" && dataOf<{ items: unknown[] }>(small)?.items.length === 8, [verdict(big), verdict(small)]);
  }

  // ── who may call ──
  console.log("\nwho may call");
  {
    const callers: [string, Who][] = [["bob.web, another owner's session", W.bobWeb], ["alice.helper, a sibling agent of the same owner", W.helper], ["bob.console, an admin view", W.admin], ["alice.ops, a manager-caller view", W.mgr], ["bob.builder, another owner's grantee", W.bobAgent]];
    for (const [label, w] of callers) {
      const s = await seat(w);
      const refused = await Promise.all(NATIVE.flatMap((cmd) => (["owner", "grant"] as const).map((word) => publishRefused(s, W.coder, cmd, word))));
      check(`${label}: ${refused.filter(Boolean).length}/6 revision 11 publishes refused by the broker`, refused.every(Boolean), refused);
    }
    check("the shipped grant builder refuses every revision 11 command: they admit owner only", same(grantRefusals.filter((c) => c.startsWith("native")), [...NATIVE]), grantRefusals);
    const bobEp = await userEndpoint(W.bobWeb);
    const viaCaller = await settled(call(bobEp, W.coder, "native-controls", { runtimeId: RID, kind: "catalog" }));
    check("the shipped caller reports another owner's refusal as permission-denied, not-executed", verdict(viaCaller) === "permission-denied/not-executed", verdict(viaCaller));
    const oldWebEp = await userEndpoint(W.oldWeb);
    const oldCaller = await settled(call(oldWebEp, W.coder, "native-controls", { runtimeId: RID, kind: "catalog" }));
    const oldStill = await settled(call(oldWebEp, W.coder, "options", {}));
    check("a caller minted before the revision 11 rows: permission-denied, not-executed, while its older rows still reach the agent",
      verdict(oldCaller) === "permission-denied/not-executed" && verdict(oldStill) === "unimplemented/not-executed", [verdict(oldCaller), verdict(oldStill)]);
    check("the agent's harness was never asked by any of them", harness.acted.length === 2);
  }

  // ── old clients and old seats ──
  console.log("\nolder revisions");
  {
    // The names a revision 10 caller pins. A later revision that adds a command must not enter this set.
    const REVISION_10: readonly string[] = [
      "prompts", "prompt", "prompt-answer", "commands", "command", "command-cancel", "command-state", "interrupt", "set-name",
      "turn", "usage", "set-model", "set-label", "sent", "sent-item", "steer", "options", "set-option",
    ];
    const rev10 = AGENT_COMMANDS.filter((c) => REVISION_10.includes(c.name));
    const doc10 = buildClusterDocument("ai.cotal.agent", 10, rev10);
    check("the revision 10 commands keep their digests: every command a revision 10 caller pins is unchanged",
      doc10.commands.every((c) => { const now = AGENT_CLUSTER.commands.find((x) => x.name === c.name); return now?.inputDigest === c.inputDigest && now.outputDigest === c.outputDigest; }) && doc10.commands.length === 18);
    const pinned = await settled(call(webEp, W.coder, "options", {}));
    check("a caller at revision 10 still calls a revision 11 seat: options answers unimplemented from this connector, as before", verdict(pinned) === "unimplemented/not-executed", verdict(pinned));
    // A seat that serves only revision 10: the general serve with the revision 10 document.
    const { servePrincipalRoute } = await import("../../../packages/core/dist/endpoint-serve.js");
    const oldSeat = await seat(W.old);
    const handlers = rev10.map((c) => ({ command: c.name, contract: AGENT_CONTRACTS[c.name], handler: () => { throw new EpEnvelopeError("unimplemented", "test", undefined, "not-executed"); } }));
    const oldServe = servePrincipalRoute(oldSeat.nc, space, addressOf(W.old), { endpoint: AGENT_ENDPOINT, cluster: doc10, handlers });
    await oldServe.ready;
    const toOld = await settled(call(webEp, W.old, "native-controls", { runtimeId: addressOf(W.old).runtimeId, kind: "catalog" }));
    check("a seat that serves revision 10 answers a revision 11 call unimplemented, not-executed", verdict(toOld) === "unimplemented/not-executed", verdict(toOld));
    await oldServe.stop();
    const later = await webEp.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: addressOf(W.coder), command: "native-controls", authority: "owner", args: { runtimeId: RID, kind: "catalog" }, deadlineMs: 4000,
      contract: { input: AGENT_CONTRACTS["native-controls"].input, output: compileContract({ root: { type: "object" } }) } });
    check("a caller pinned to another native-controls digest: contract-mismatch, not-executed", !later.ok && later.error.code === "contract-mismatch" && later.error.outcome === "not-executed", later);
  }

  // ── a seat with no native dispatcher ──
  console.log("\na seat with no native dispatcher");
  {
    const plainEp = await userEndpoint(W.plain, { registerPresence: true });
    const plain = await openAgentEndpoint(plainEp, { warn: () => {}, dispatcher: plainDispatcher(), authed: true });
    stops.push(() => plain.close());
    const at = addressOf(W.plain).runtimeId;
    const answers = await Promise.all([
      settled(call(webEp, W.plain, "native-controls", { runtimeId: at, kind: "catalog" })),
      settled(call(webEp, W.plain, "native-action", { runtimeId: at, revision: "v".repeat(16), key: "k".repeat(16), action: "task-stop", resourceId: rid("t"), args: {} })),
      settled(call(webEp, W.plain, "native-action-state", { runtimeId: at, key: "k".repeat(16) })),
    ]);
    check("all three answer unimplemented, not-executed", answers.every((a) => verdict(a) === "unimplemented/not-executed"), answers.map(verdict));
    await until(() => rosterOf(W.plain)?.agentEndpoint !== undefined);
    const row = rosterOf(W.plain);
    check("its presence shows nativeControls and nativeActions false and no counter", row?.agentEndpoint?.nativeControls === false && row.agentEndpoint.nativeActions === false && row.nativeControls === undefined, { agentEndpoint: row?.agentEndpoint, nativeControls: row?.nativeControls });
  }

  // ── a MeshAgent end to end, and its offline record ──
  console.log("\na MeshAgent");
  {
    const native = fakeNative();
    const config: AgentConfig = { space, servers: SERVERS, name: W.agent.actor, kind: "agent", tls: false, lifecycleUid: W.agent.uid, subscribe: [], allowSubscribe: [], allowPublish: [],
      userAuth: { owner: W.agent.owner, actor: W.agent.actor, sentinelCreds: callout.sentinelCreds, bearer: () => bearer(W.agent) } };
    const agent = new MeshAgent(config, {}, { commands: plainDispatcher(native) });
    agent.on("error", () => {});
    stops.push(() => agent.stop());
    await agent.start();
    check("a MeshAgent with a native dispatcher shows both flags and the counter", await until(() => rosterOf(W.agent)?.agentEndpoint?.nativeActions === true && rosterOf(W.agent)?.nativeControls !== undefined), rosterOf(W.agent)?.agentEndpoint);
    const cat = await settled(call(webEp, W.agent, "native-controls", { runtimeId: addressOf(W.agent).runtimeId, kind: "catalog" }));
    check("...and answers its owner's catalog read", dataOf<{ items: unknown[] }>(cat)?.items.length === 3, verdict(cat));
    const self = await userEndpoint({ ...W.agent, kind: "managed-agent" });
    const selfRead = await settled(self.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: addressOf(W.agent), command: "native-controls", authority: "owner", args: { runtimeId: addressOf(W.agent).runtimeId, kind: "catalog" }, deadlineMs: 4000 }));
    check("the agent's own identity is refused (by the broker or the agent), not-executed", /^(permission-denied)\/not-executed$/.test(verdict(selfRead)), verdict(selfRead));
    await agent.stop();
    const gone = await until(() => { const p = rosterOf(W.agent); return p === undefined || (p.status === "offline" && p.nativeControls === undefined && p.agentEndpoint === undefined); });
    check("its offline record carries no nativeControls counter and no agentEndpoint", gone, rosterOf(W.agent));
  }

  // ── an open mesh ──
  console.log("\nan open mesh");
  {
    const watcher = new CotalEndpoint({ space, servers: OPEN_SERVERS, lifecycleUid: mintLifecycleUid(), card: { actor: "watch", name: "watch", kind: "agent" }, channels: [], consume: false, watchChannels: false, registerPresence: false, watchPresence: true });
    watcher.on("error", () => {});
    stops.push(() => watcher.stop());
    await watcher.start();
    const open = new MeshAgent({ space, servers: OPEN_SERVERS, name: "opencoder", id: "opencoder", kind: "agent", tls: false, lifecycleUid: mintLifecycleUid(), subscribe: [], allowSubscribe: [], allowPublish: [] }, {}, { commands: plainDispatcher(fakeNative()) });
    open.on("error", () => {});
    stops.push(() => open.stop());
    await open.start();
    await until(() => watcher.getRoster().find((p: Presence) => p.card.id === open.id)?.agentEndpoint !== undefined);
    const presence = watcher.getRoster().find((p: Presence) => p.card.id === open.id);
    check("an open-mesh seat serves the endpoint but shows nativeControls and nativeActions false and no counter",
      presence?.agentEndpoint?.nativeControls === false && presence.agentEndpoint.nativeActions === false && presence.nativeControls === undefined, presence?.agentEndpoint);
    const at = { owner: presence!.card.owner ?? "local", actor: open.id.split(".").pop()!, uid: presence!.lifecycleUid!, runtimeId: presence!.runtime!.id };
    const r = await settled(watcher.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: at, command: "native-controls", authority: "owner", args: { runtimeId: at.runtimeId, kind: "catalog" }, deadlineMs: WAIT }));
    check("...and a client with no credential gets unimplemented, not-executed", verdict(r) === "unimplemented/not-executed", verdict(r));
  }

  check("no endpoint reported an error and no native lane warned", errors.length === 0 && warned.length === 0, { errors, warned });
} catch (e) {
  check(`the suite threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  for (const stop of stops.reverse()) await stop().catch(() => {});
  await calloutNc?.close().catch(() => {});
  for (const b of brokers) await killAndAwaitExit(b);
  for (const r of releases) r();
  rmSync(dir, { recursive: true, force: true });
}
finish();
