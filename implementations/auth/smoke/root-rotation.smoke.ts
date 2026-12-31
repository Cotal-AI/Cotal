/**
 * Root rotation on reissue (SPEC 10, "Root rotation under 15.5") against a real broker, with the
 * production connect composition of deny-new.smoke.ts: the authority plane, the auth callout, and a
 * registry that holds the sealed ledger scanner. Every cell counts rows in the auth store and reads the
 * lifecycle head, so a cell cannot pass on a message alone.
 *
 *  T1 a reissue writes one fresh active root row and CASes the head to it before it returns
 *  T2 a non-widening reissue revokes every superseded root row of its lifecycle and only those
 *  T3 a pure widening leaves the superseded row active, and a connect under it fails the head check
 *  T4 revocation is deny-new: a live connection stays up, a new connect under the superseded id is refused
 *  T5 two concurrent reissues: one head CAS wins, the head's row stays active, every other row is revoked
 *  T5c the same with a gate-touch retry forced on one of the two
 *  T5d the superseded rows are revoked and read back before the head CAS, with and without a forced retry
 *  T5e a reissue that stages after the winner's head CAS keeps its row active until its own CAS wins or loses
 *  T6d a cleanup that fails after the head CAS releases nothing; the next reissue completes it
 *  T6 a crash after the head CAS re-exports the head's id
 *  T7 a crash after the row write leaves an unstamped active row that head equality denies
 *  T8 control: the ordinary root ensure still refuses to rotate
 *  T5b T6b T6c T8b T9 a stale from, a scanner-less registry, a head update that throws at the CAS, an absent stamp, the agent link
 *  T6e T6f a fault between the older revokes and the head's own revoke, then a non-widening or a pure-widening reissue
 *  T6g a failure before the CAS call revokes the staged row; a failure of the CAS call itself keeps it
 *  T6h a crash orphan left by a failed CAS: the next non-widening reissue revokes it, a pure widening leaves it
 *  T5f two non-widening reissues from the head a widening left beside an older row: no older row survives
 *  T5g the mirror of T5f: the held call is the one staged second, the free call the one staged first
 *  T10 T11 an enabled plugin channel state admits ordinary chat under the isolated bound; an interrupted admission resumes against its stored pin
 *  F  the chat pin check reads the plugin channel state like the connect path
 *  C  a chat session across a parent rotation
 *  P  the chat parent pin (root-rotation-pin.cells.ts)
 *
 * The rotation is loaded by name so that a build without it fails each cell on its own line. The last lines
 * before the sentinel pack every T check as `result PASS|FAIL <id>`, four to a line, and the count is asserted.
 *
 * Run: pnpm smoke:root-rotation   (needs nats-server on PATH; local-only)
 */
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection, type ConnectionOptions } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  canonicalJson, contractDigest, createEndpointStreams, headRotateCurrentRootCredential, kvLifecycleTransport, mintAgentUid, createSpaceAuth, EpEnvelopeError, isReachable, lifecycleHeadKey, mintLifecycleUid, serverConfig, standaloneConnectOpts,
  type LifecycleMapping,
} from "@cotal-ai/core";
import {
  calloutPermissions, createCalloutAuth, createUserTokenIssuer, deriveOwnerToken, generateSigningKey,
  grantActor, grantManagedActor, ledgerAclResolver, newActorToken, openAuthAuthorityPlane, startAuthCallout,
} from "../src/index.js";
import { credRowKey, enumerateAgentFamily, finalizeAgentMint, markLedgerRowRevoked, parseLedgerRow, stageAgentMint, type CredentialLedgerRow } from "../src/credential-ledger.js";
import { makeLedgerScannerOverConnection } from "../src/ledger-scanner.js";
import {
  activateLifecycle, beginHeadRetirementWithinBarrier, completeHeadRetirementWithinBarrier, freezeGate, openLifecycleRegistry, observeGate,
  readLifecycleHeadForOperation, registryStores, retireGate, setCurrentRootCredential, type LifecycleRegistry,
} from "../src/lifecycle-registry.js";
import { openAuthorityClient } from "../src/authority-client.js";
import * as linkAuthority from "../src/agent-link-authority.js";
import { chatHolderHash, openChatSessionAuthority } from "../src/chat-session-authority.js";
import { assertChatListsContained, readChatParentRow } from "../src/chat-parent-pin.js";
import { listChatSessionRowNames, readChatSessionRow } from "../src/chat-session-row.js";
import { openChatAuthorityStore } from "../src/chat-session-store.js";
import { pluginChannelStateResolver } from "../src/callout-authority.js";
import { pluginChannelSpaceStateSubject } from "../../../packages/core/src/plugin-channel-space-state.js";
import { ensureRootCredential, ROOT_CREDENTIAL_TTL_MS } from "../src/root-credential.js";
import { interactiveRootCredential, RENEWAL_WINDOW_MS } from "../src/root-renewal.js";
import { appendRenewalIntent, parseRenewalAuditList, pendingRenewalIntents, renewalIntent, rootRenewalAuditKey } from "../src/root-renewal-audit.js";
import { checkChatPinRotation } from "./root-rotation-pin.cells.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { createSuite, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const enc = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const awaitExit = (proc: ReturnType<typeof spawn>, timeoutMs = 3000): Promise<void> =>
  new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", () => resolve());
    setTimeout(resolve, timeoutMs);
  });
const suite = createSuite();
const { finish } = suite;
/** Each inner check also prints its own PASS or FAIL line, so a receipt that keeps those lines quotes every one. */
const check = (name: string, cond: boolean, extra?: unknown): void => {
  suite.check(name, cond, extra);
  console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
  const id = T_CHECK_ID.exec(name)?.[1];
  if (id !== undefined) tResults.push({ id, ok: cond });
};

/** The id of a packed check is the part of its name before the first space after the dot: `T5.4`, `T5d retry.2`, `C6.1`, `P4.3`. */
const T_CHECK_ID = /^((?:T\d+[a-z]?|C6|P4)(?: (?:plain|retry|win|lose|first|second|pre|mid|narrow|wide))?\.\d+) /;
const tResults: { id: string; ok: boolean }[] = [];
/** Every T check id the smoke defines: the packed print must carry exactly this many. */
const T_CHECK_ID_COUNT = 155;
const PACKED_PER_LINE = 4;
const PACKED_LINE_LIMIT = 300;
const packedLines = (): string[] => {
  const packed = tResults.map(({ id, ok }) => `result ${ok ? "PASS" : "FAIL"} ${id}`);
  const lines: string[] = [];
  for (let i = 0; i < packed.length; i += PACKED_PER_LINE) lines.push(packed.slice(i, i + PACKED_PER_LINE).join("; "));
  return lines;
};
/** The packed lines are the last the smoke prints before its sentinel; the count and the line length are asserted first. */
const finishWithPackedResults = (): void => {
  const lines = packedLines();
  check(`the packed print carries all ${T_CHECK_ID_COUNT} T check ids`, tResults.length === T_CHECK_ID_COUNT, tResults.length);
  check(`every packed line is under ${PACKED_LINE_LIMIT} characters`, lines.every((l) => l.length < PACKED_LINE_LIMIT), lines.map((l) => l.length));
  console.log(`packed T check ids: ${tResults.length} in ${lines.length} lines`);
  for (const line of lines) console.log(line);
  finish();
};

/** `from` is the root id the reissue supersedes, as the caller read it from the head. `now` is the clock the
 *  rotation reads once per staging attempt, so a counting clock counts the attempts a run took. */
type RotateArgs = { owner: string; actor: string; lifecycleUid: string; from: string; widening: boolean; now?: () => number; renewal?: {
  beforeStage: () => Promise<void>;
  beforeHeadCas: (replacementCredentialId: string, headRevision: number) => Promise<void>;
  onHeadLoss: (replacementCredentialId: string, error: EpEnvelopeError) => Promise<void>;
  beforeRelease: (replacementCredentialId: string) => Promise<void>;
} };
type Kv = ReturnType<typeof registryStores>["authKv"];

/** The rotation module, resolved at run time: a build without it fails each cell on its own line. */
const ROTATION_MODULE: string = "../src/root-rotation.js";
const loaded: unknown = await import(ROTATION_MODULE).then((m: unknown) => m, (e: unknown) => {
  if (e instanceof Error && ("code" in e ? e.code === "ERR_MODULE_NOT_FOUND" : /Cannot find module/.test(e.message))) return undefined;
  throw e;
});
const rotateFn: unknown = typeof loaded === "object" && loaded !== null && "rotateRootCredential" in loaded ? loaded.rotateRootCredential : undefined;
async function rotateRaw(reg: LifecycleRegistry, args: Record<string, unknown>): Promise<string> {
  if (typeof rotateFn !== "function") throw new Error("src/root-rotation.ts does not export rotateRootCredential");
  const id: unknown = await rotateFn(reg, args);
  if (typeof id !== "string" || id === "") throw new Error("rotateRootCredential returned no credential id");
  return id;
}
const rotate = (reg: LifecycleRegistry, args: RotateArgs): Promise<string> => rotateRaw(reg, args);
const codeOf = (e: unknown): string => (e instanceof EpEnvelopeError ? e.code : "other");
const outcome = (fn: () => Promise<unknown>): Promise<string> => fn().then(() => "returned", codeOf);
const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};
/** A held call that never reaches its hold point fails its cell here instead of hanging the run. */
const within = <T>(ms: number, p: Promise<T>, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e: unknown) => { clearTimeout(timer); reject(e); });
  });

const withoutStamp = (m: LifecycleMapping): string =>
  canonicalJson(Object.fromEntries(Object.entries(m).filter(([k]) => k !== "currentCredentialId")));

const space = `rootrot-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const tmp = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const dir = join(tmp, "state");
writeFileSync(join(tmp, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(tmp, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }] }));
const srv = spawn("nats-server", ["-c", join(tmp, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, tmp);

const ISS = "https://auth.cotal.test";
const OWNER = deriveOwnerToken("s".repeat(32), "better-auth|human-rotation");
const dataAccount = { pub: auth.account.pub, signingSeed: auth.account.signingSeed };
const quiet = () => {};

/** A user-mode connect through the callout, the enforcement boundary under test. */
async function tryConnect(bearer: string): Promise<"connected" | "denied"> {
  try {
    const nc = await connect({ servers: SERVERS, reconnect: false, ...(standaloneConnectOpts({ bearer, sentinelCreds: callout.sentinelCreds, tls: false }) as Partial<ConnectionOptions>) });
    await nc.close();
    return "connected";
  } catch (e) {
    if (/authorization|authentication/i.test((e as Error)?.message ?? String(e))) return "denied";
    throw e;
  }
}

/** One cell: an unexpected throw is the cell's own failure, so the rest still run and report. */
async function cell(name: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); } catch (e) {
    check(name, false, `threw: ${e instanceof EpEnvelopeError ? `${e.code} ` : ""}${e instanceof Error ? e.message : String(e)}`);
  }
}

let plane: Awaited<ReturnType<typeof openAuthAuthorityPlane>> | undefined;
let calloutNc: NatsConnection | undefined;
let infra: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
let liveNc: NatsConnection | undefined;
try {
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);

  infra = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:smoke-streams:${space}`, grants: (id) => (void id, { publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: quiet });
  await createEndpointStreams(await jetstreamManager(infra.nc), new Kvm(infra.nc), space);
  plane = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: quiet });
  check("setup: the authority plane boots on a virgin space", true);

  const key = await generateSigningKey();
  const issuer = createUserTokenIssuer({ issuer: ISS, key });
  calloutNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  startAuthCallout(calloutNc as never, {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount,
    space,
    token: { key: issuer.localKeySet(), issuer: ISS },
    recordIssuance: (issuance) => plane!.recordIssuance(issuance),
    authorizeActor: plane.authorizeConnect,
    links: plane.links,
    permissionsFor: calloutPermissions(ledgerAclResolver(dir, plane.links)),
    log: quiet,
  });
  await calloutNc.flush();

  // The rotation's own registry holds the sealed ledger scanner over the broad harness connection.
  const reg = await openLifecycleRegistry(infra.nc, space, makeLedgerScannerOverConnection(infra.nc, space));
  const { authKv } = registryStores(reg);
  const authorityNc = infra.nc;

  type Life = { actor: string; uid: string; root: string };
  const life = async (actor: string): Promise<Life> => {
    const uid = mintLifecycleUid();
    grantManagedActor(dir, { custody: { kind: "foreground" }, owner: OWNER, actor, scope: [], allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: uid });
    return { actor, uid, root: await plane!.mintConnectCredential({ owner: OWNER, actor, lifecycleUid: uid }) };
  };
  const bearer = (l: Life, credentialId: string) => issuer.issue({ owner: OWNER, space, actor: l.actor, scope: [], lifecycleUid: l.uid, credentialId });
  const head = async (l: Life) => {
    const read = await readLifecycleHeadForOperation(reg, OWNER, l.actor);
    if (read === undefined) throw new Error(`no lifecycle head for ${l.actor}`);
    return read;
  };
  const rows = async (l: Life) => (await enumerateAgentFamily(reg, l.uid)).map((r) => ({ key: r.key, ...r.row, rev: r.revision }));
  const isRoot = (r: CredentialLedgerRow) => r.sourceChain.length === 1 && r.sourceChain[0] === "root";
  const rootRows = async (l: Life) => (await rows(l)).filter(isRoot);
  const activeIds = (root: CredentialLedgerRow[]) => root.filter((r) => r.state === "active").map((r) => r.credentialId).join();
  const args = (l: Life, from: string, widening: boolean): RotateArgs => ({ owner: OWNER, actor: l.actor, lifecycleUid: l.uid, from, widening });
  const stageRoot = async (l: Life): Promise<string> => {
    const credentialId = mintLifecycleUid();
    await finalizeAgentMint(reg, await stageAgentMint(reg, { lifecycleUid: l.uid, credentialId, holderPrincipal: `${OWNER}.${l.actor}`, sourceChain: ["root"], exp: Date.now() + ROOT_CREDENTIAL_TTL_MS }));
    return credentialId;
  };
  const stateOf = async (l: Life, credentialId: string) => (await rows(l)).find((r) => r.credentialId === credentialId)?.state;
  const renewal = (l: Life, serialize: <T>(owner: string, actor: string, run: () => Promise<T>) => Promise<T> = async (_owner, _actor, run) => run()) =>
    interactiveRootCredential({ dir, mintRegistry: reg, barrierRegistry: reg, serialize }, {
      owner: OWNER, actor: l.actor, lifecycleUid: l.uid, managerInstance: "smoke",
    }, true);
  const setRootExpiry = async (l: Life, exp: number, credentialId = l.root): Promise<void> => {
    const key = credRowKey(l.uid, credentialId), entry = await authKv.get(key);
    if (!entry) throw new Error(`no root row ${key}`);
    const row = parseLedgerRow(entry.value, key);
    await authKv.update(key, enc(JSON.stringify({ ...row, exp })), entry.revision);
  };
  const interactiveLife = async (actor: string): Promise<Life> => {
    const uid = mintLifecycleUid();
    grantActor(dir, { owner: OWNER, actor, scope: [], allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: uid });
    return { actor, uid, root: await plane!.mintConnectCredential({ owner: OWNER, actor, lifecycleUid: uid }) };
  };
  const renewalAudit = async (l: Life): Promise<unknown[]> => {
    const key = rootRenewalAuditKey({ owner: OWNER, actor: l.actor, lifecycleUid: l.uid });
    const entry = await registryStores(reg).recordsKv.get(key);
    if (!entry || entry.operation !== "PUT") return [];
    const value: unknown = JSON.parse(new TextDecoder().decode(entry.value));
    return Array.isArray(value) ? value : [value];
  };

  // Fault injection at the store boundary. A second registry over the same buckets has its own store handles, so
  // a wrapper on them reaches only the calls made through that registry; nothing in shipped code knows of it.
  const registryWithOwnStores = (): Promise<LifecycleRegistry> => openLifecycleRegistry(authorityNc, space, makeLedgerScannerOverConnection(authorityNc, space));
  type Around = (key: string, run: () => Promise<number>) => Promise<number>;
  const wrapUpdate = (kv: Kv, around: Around): void => {
    const real = kv.update.bind(kv);
    kv.update = (...a: Parameters<Kv["update"]>) => around(a[0], () => real(...a));
  };
  const wrapPut = (kv: Kv, around: Around): void => {
    const real = kv.put.bind(kv);
    kv.put = (...a: Parameters<Kv["put"]>) => around(a[0], () => real(...a));
  };
  /** The first root row this registry stages is followed by a sibling's touch of the lifecycle gate, so its finalize loses. */
  const touchGateOnce = (r: LifecycleRegistry, uid: string): void => {
    const kv = registryStores(r).authKv;
    let done = false;
    wrapPut(kv, async (key, run) => {
      const seq = await run();
      if (done || !key.startsWith(`cred.${uid}.`)) return seq;
      done = true;
      const gate = await kv.get(`gate.${uid}`);
      if (!gate) throw new Error(`the gate of ${uid} is absent`);
      await kv.update(`gate.${uid}`, gate.value, gate.revision);
      return seq;
    });
  };
  /** The rotation reads its clock once per staging attempt, so the calls a clock saw are the attempts the run took. */
  const countedClock = (): { now: () => number; attempts: () => number } => {
    let calls = 0;
    return { now: () => { calls += 1; return Date.now(); }, attempts: () => calls };
  };
  const wrapGet = (kv: Kv, around: (key: string, run: () => ReturnType<Kv["get"]>) => ReturnType<Kv["get"]>): void => {
    const real = kv.get.bind(kv);
    kv.get = (...a: Parameters<Kv["get"]>) => around(a[0], () => real(...a));
  };
  const rootKey = (l: Life, id: string): string => `cred.${l.uid}.${id}`;
  const failedWith = (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e: unknown) => e);
  const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const settle = (p: Promise<string>) => p.then((id) => ({ id }), (error: unknown) => ({ error }));
  const split = (settled: PromiseSettledResult<string>[]) => ({
    won: settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : [])),
    lost: settled.flatMap((s): unknown[] => (s.status === "rejected" ? [s.reason] : [])),
  });

  await cell("R renewal rotates only an interactive root inside its threshold and refuses before staging", async () => {
    const far = await interactiveLife("renewfar");
    await setRootExpiry(far, Date.now() + RENEWAL_WINDOW_MS + 60_000);
    const farBefore = await rootRows(far), farId = await renewal(far);
    check("R1.1 a root above the renewal window is returned unchanged", farId === far.root && (await head(far)).mapping.currentCredentialId === far.root);
    check("R1.2 the above-window control stages no row", (await rootRows(far)).length === farBefore.length);
    const frozen = await interactiveLife("renewfrozenfar");
    await setRootExpiry(frozen, Date.now() + RENEWAL_WINDOW_MS + 60_000);
    const open = await observeGate(reg, frozen.uid);
    if (!open) throw new Error("the frozen control has no gate");
    await freezeGate(reg, { lifecycleUid: frozen.uid, revision: open.revision, op: { opId: mintLifecycleUid(), kind: "registration" } });
    const frozenBefore = JSON.stringify({ head: await head(frozen), rows: await rootRows(frozen), gate: await observeGate(reg, frozen.uid) });
    check("R1.3 a root above the renewal window exchanges as before with a frozen gate", await renewal(frozen) === frozen.root);
    check("R1.4 the above-window frozen-gate exchange writes nothing", JSON.stringify({ head: await head(frozen), rows: await rootRows(frozen), gate: await observeGate(reg, frozen.uid) }) === frozenBefore);
    const unreadableFar = await interactiveLife("renewbadauditfar");
    await setRootExpiry(unreadableFar, Date.now() + RENEWAL_WINDOW_MS + 60_000);
    const unreadableKey = rootRenewalAuditKey({ owner: OWNER, actor: unreadableFar.actor, lifecycleUid: unreadableFar.uid });
    await registryStores(reg).recordsKv.put(unreadableKey, enc(JSON.stringify({ not: "a list" })));
    const unreadableBefore = JSON.stringify({ head: await head(unreadableFar), rows: await rootRows(unreadableFar), audit: await registryStores(reg).recordsKv.get(unreadableKey) });
    check("R1.5 a root above the renewal window refuses an unreadable renewal audit", await outcome(() => renewal(unreadableFar)) === "failed-precondition");
    check("R1.6 the above-window unreadable-audit refusal writes nothing", JSON.stringify({ head: await head(unreadableFar), rows: await rootRows(unreadableFar), audit: await registryStores(reg).recordsKv.get(unreadableKey) }) === unreadableBefore);
    check("R1.7 the old root remains usable after the unreadable-audit refusal", await tryConnect(await bearer(unreadableFar, unreadableFar.root)) === "connected");

    const due = await interactiveLife("renewdue");
    await setRootExpiry(due, Date.now() + RENEWAL_WINDOW_MS);
    const dueId = await renewal(due), dueRows = await rootRows(due);
    check("R2.1 a root at the renewal threshold rotates", dueId !== due.root && (await head(due)).mapping.currentCredentialId === dueId);
    check("R2.2 the threshold renewal revokes the old root and leaves one active root", dueRows.find(r => r.credentialId === due.root)?.state === "revoked" && activeIds(dueRows) === dueId);
    const audit1 = await renewalAudit(due);
    check("R2.3 one renewal appends an intent then a committed outcome", audit1.length === 2
      && (audit1[0] as { phase?: string }).phase === "intent" && (audit1[1] as { outcome?: string }).outcome === "committed", audit1);
    await setRootExpiry(due, Date.now() - 1, dueId);
    const dueId2 = await renewal({ ...due, root: dueId });
    const audit2 = await renewalAudit(due);
    check("R2.4 a second renewal appends without rewriting the first pair", dueId2 !== dueId && audit2.length === 4
      && JSON.stringify(audit2.slice(0, 2)) === JSON.stringify(audit1), audit2);

    const expired = await interactiveLife("renewexpired");
    await setRootExpiry(expired, Date.now() - 1);
    const expiredId = await renewal(expired);
    check("R3 an expired interactive root recovers without changing lifecycle", expiredId !== expired.root && (await head(expired)).mapping.lifecycleUid === expired.uid);

    const revoked = await interactiveLife("renewrevoked");
    await setRootExpiry(revoked, Date.now() - 1);
    await markLedgerRowRevoked(authKv, credRowKey(revoked.uid, revoked.root));
    const revokedBefore = await rootRows(revoked), revokedHead = await head(revoked), revokedGate = await authKv.get(`gate.${revoked.uid}`);
    const refused = await outcome(() => renewal(revoked));
    check("R4.1 a revoked current root is refused before staging", refused === "permission-denied", refused);
    check("R4.2 revoked-root refusal leaves rows, head and gate unchanged", JSON.stringify(await rootRows(revoked)) === JSON.stringify(revokedBefore)
      && (await head(revoked)).revision === revokedHead.revision && (await authKv.get(`gate.${revoked.uid}`))?.revision === revokedGate?.revision);

    const managed = await life("renewmanaged");
    await setRootExpiry(managed, Date.now() - 1);
    const managedBefore = await rootRows(managed), managedHead = await head(managed), managedGate = await authKv.get(`gate.${managed.uid}`);
    const managedRefused = await outcome(() => renewal(managed));
    check("R5.1 a managed row never renews as interactive", managedRefused === "permission-denied", managedRefused);
    check("R5.2 managed refusal leaves rows, head and gate unchanged", JSON.stringify(await rootRows(managed)) === JSON.stringify(managedBefore)
      && (await head(managed)).revision === managedHead.revision && (await authKv.get(`gate.${managed.uid}`))?.revision === managedGate?.revision);
  });

  await cell("R6 concurrent renewals serialize and converge on one replacement", async () => {
    const l = await interactiveLife("renewrace");
    await setRootExpiry(l, Date.now() + 24 * 60 * 60 * 1000);
    const chains = new Map<string, Promise<unknown>>();
    const serialize = <T>(owner: string, actor: string, run: () => Promise<T>) => {
      const key = `${owner}.${actor}`, prior = chains.get(key) ?? Promise.resolve();
      const task = prior.then(run, run), tail = task.then(() => undefined, () => undefined);
      chains.set(key, tail);
      return task;
    };
    const [a, b] = await Promise.all([renewal(l, serialize), renewal(l, serialize)]);
    const root = await rootRows(l), stamp = (await head(l)).mapping.currentCredentialId, audit = await renewalAudit(l);
    check("R6.1 both concurrent renewals return the same replacement", a === b && a === stamp, { a, b, stamp });
    check("R6.2 exactly one replacement row was staged and it is the only active root", root.length === 2 && activeIds(root) === stamp, root.map(r => [r.credentialId, r.state]));
    check("R6.3 the serialized pair writes exactly one intent and one committed outcome", audit.length === 2
      && (audit[0] as { phase?: string }).phase === "intent" && (audit[1] as { outcome?: string }).outcome === "committed", audit);
  });

  await cell("R6b shipped cross-registry renewals record the real head loser and release one cleaned winner", async () => {
    const l = await interactiveLife("renewloss");
    await setRootExpiry(l, Date.now() + 24 * 60 * 60 * 1000);
    const winnerReg = await registryWithOwnStores(), loserReg = await registryWithOwnStores();
    const target = { owner: OWNER, actor: l.actor, lifecycleUid: l.uid, managerInstance: "smoke" };
    const winnerAppended = deferred(), loserAppended = deferred(), moveWinner = deferred(), winnerMoved = deferred(), finishWinner = deferred();
    const holdAppend = (registry: LifecycleRegistry, side: "winner" | "loser") => {
      const kv = registryStores(registry).recordsKv, key = rootRenewalAuditKey(target);
      const realPut = kv.put.bind(kv), realUpdate = kv.update.bind(kv);
      const after = async (seq: number) => {
        if (side === "winner") { winnerAppended.resolve(); await moveWinner.promise; }
        else { loserAppended.resolve(); await winnerMoved.promise; }
        return seq;
      };
      kv.put = async (...call) => call[0] === key ? after(await realPut(...call)) : realPut(...call);
      kv.update = async (...call) => call[0] === key ? after(await realUpdate(...call)) : realUpdate(...call);
    };
    holdAppend(winnerReg, "winner");
    holdAppend(loserReg, "loser");
    let winnerHeadMoved = false;
    wrapUpdate(registryStores(winnerReg).recordsKv, async (key, run) => {
      const seq = await run();
      if (key === lifecycleHeadKey(OWNER, l.actor)) { winnerHeadMoved = true; winnerMoved.resolve(); await finishWinner.promise; }
      return seq;
    });
    try {
      const winner = settle(interactiveRootCredential({ dir, mintRegistry: winnerReg, barrierRegistry: winnerReg,
        serialize: async (_o, _a, run) => run() }, target, true));
      await within(20_000, winnerAppended.promise, "winner shipped audit append");
      const loser = settle(interactiveRootCredential({ dir, mintRegistry: loserReg, barrierRegistry: loserReg,
        serialize: async (_o, _a, run) => run() }, target, true));
      await within(20_000, loserAppended.promise, "loser shipped audit append");
      moveWinner.resolve();
      await within(20_000, winnerMoved.promise, "winner shipped head move");
      finishWinner.resolve();
      const [winnerResult, loserResult] = await Promise.all([winner, loser]);
      const audit = await renewalAudit(l), roots = await rootRows(l), stamp = (await head(l)).mapping.currentCredentialId;
      check("R6b.1 both shipped callers converge on the winner after one real head loss", winnerHeadMoved
        && "id" in winnerResult && "id" in loserResult && winnerResult.id === stamp && loserResult.id === stamp, { winnerResult, loserResult, stamp });
      check("R6b.2 the shipped loser writes lost and returns only after winner cleanup commits", audit.some((entry) => (entry as { outcome?: string }).outcome === "lost")
        && audit.some((entry) => (entry as { outcome?: string }).outcome === "committed") && activeIds(roots) === stamp, audit);
    } finally {
      moveWinner.resolve();
      finishWinner.resolve();
    }
  });

  await cell("R7 an unreadable renewal audit refuses with the head unmoved", async () => {
    const l = await interactiveLife("renewbadaudit");
    await setRootExpiry(l, Date.now() + 24 * 60 * 60 * 1000);
    const key = rootRenewalAuditKey({ owner: OWNER, actor: l.actor, lifecycleUid: l.uid });
    await registryStores(reg).recordsKv.put(key, enc(JSON.stringify({ not: "a list" })));
    const before = await head(l), root = await rootRows(l), gate = await authKv.get(`gate.${l.uid}`);
    const result = await outcome(() => renewal(l));
    check("R7.1 an unreadable audit value refuses", result === "failed-precondition", result);
    check("R7.2 the unreadable-audit refusal leaves head, rows and gate unchanged", (await head(l)).revision === before.revision
      && JSON.stringify(await rootRows(l)) === JSON.stringify(root) && (await authKv.get(`gate.${l.uid}`))?.revision === gate?.revision);
    check("R7.3 the standing old root still connects after the audit refusal", await tryConnect(await bearer(l, l.root)) === "connected");
  });

  await cell("R8 an oversized real renewal audit refuses with the old root usable", async () => {
    const l = await interactiveLife("renewoversize");
    await setRootExpiry(l, Date.now() + 24 * 60 * 60 * 1000);
    const key = rootRenewalAuditKey({ owner: OWNER, actor: l.actor, lifecycleUid: l.uid });
    const maxPayload = authorityNc.info?.max_payload;
    if (!maxPayload) throw new Error("the fixture connection carries no max_payload");
    await registryStores(reg).recordsKv.put(key, enc(JSON.stringify(["x".repeat(maxPayload - 1400)])));
    const before = await head(l), gate = await authKv.get(`gate.${l.uid}`), rowsBefore = await rootRows(l);
    const result = await outcome(() => renewal(l));
    check("R8.1 a real audit list with no room for an intent and outcome is refused", result === "failed-precondition", result);
    check("R8.2 oversized-audit refusal happens before staging and leaves head, rows and gate unchanged", (await head(l)).revision === before.revision
      && JSON.stringify(await rootRows(l)) === JSON.stringify(rowsBefore) && (await authKv.get(`gate.${l.uid}`))?.revision === gate?.revision);
    check("R8.3 the standing old root still connects after the size refusal", await tryConnect(await bearer(l, l.root)) === "connected");
  });

  await cell("R9 renewal audit recovery distinguishes committed, undecided and superseded-unknown", async () => {
    const committed = await interactiveLife("recovercommitted");
    await setRootExpiry(committed, Date.now() + 24 * 60 * 60 * 1000);
    const h0 = await head(committed), candidate = await stageRoot(committed);
    const intent = renewalIntent({ owner: OWNER, actor: committed.actor, lifecycleUid: committed.uid,
      oldCredentialId: committed.root, newCredentialId: candidate, reason: "renewal-with-life-remaining", headRevision: h0.revision, at: Date.now() });
    await appendRenewalIntent(reg, { owner: OWNER, actor: committed.actor, lifecycleUid: committed.uid }, intent);
    await headRotateCurrentRootCredential(kvLifecycleTransport(registryStores(reg).recordsKv, authKv), {
      owner: OWNER, actor: committed.actor, lifecycleUid: committed.uid, from: committed.root,
      credentialId: candidate, headRevision: h0.revision,
    });
    const released = await renewal({ ...committed, root: candidate });
    const committedAudit = await renewalAudit(committed);
    check("R9.1 a head-moved unfinished intent is cleaned up before the fresh replacement is released", released === candidate
      && (await stateOf(committed, committed.root)) === "revoked" && (committedAudit.at(-1) as { outcome?: string }).outcome === "committed", committedAudit);

    const undecided = await interactiveLife("recoverundecided");
    await setRootExpiry(undecided, Date.now() + 24 * 60 * 60 * 1000);
    const uh = await head(undecided), uc = await stageRoot(undecided);
    const ui = renewalIntent({ owner: OWNER, actor: undecided.actor, lifecycleUid: undecided.uid,
      oldCredentialId: undecided.root, newCredentialId: uc, reason: "renewal-with-life-remaining", headRevision: uh.revision, at: Date.now() });
    await appendRenewalIntent(reg, { owner: OWNER, actor: undecided.actor, lifecycleUid: undecided.uid }, ui);
    const refused = await outcome(() => interactiveRootCredential({ dir, mintRegistry: reg, barrierRegistry: reg, serialize: async (_o, _a, run) => run() }, {
      owner: OWNER, actor: undecided.actor, lifecycleUid: undecided.uid, managerInstance: "smoke",
    }, false));
    const undecidedList = await renewalAudit(undecided);
    check("R9.2 a pinned old head leaves the candidate and intent undecided and releases nothing", refused === "unavailable"
      && await stateOf(undecided, uc) === "active"
      && pendingRenewalIntents(undecidedList, { owner: OWNER, actor: undecided.actor, lifecycleUid: undecided.uid }).length === 1, undecidedList);
    const beforeRepeat = JSON.stringify({ list: undecidedList, rows: await rootRows(undecided) });
    await outcome(() => interactiveRootCredential({ dir, mintRegistry: reg, barrierRegistry: reg, serialize: async (_o, _a, run) => run() }, {
      owner: OWNER, actor: undecided.actor, lifecycleUid: undecided.uid, managerInstance: "smoke",
    }, false));
    check("R9.3 repeating undecided recovery is idempotent", JSON.stringify({ list: await renewalAudit(undecided), rows: await rootRows(undecided) }) === beforeRepeat);
    check("R9.4 the audit list parser accepts the real retained list", parseRenewalAuditList(undecidedList,
      rootRenewalAuditKey({ owner: OWNER, actor: undecided.actor, lifecycleUid: undecided.uid })).length === undecidedList.length);
    await setRootExpiry(undecided, Date.now() + RENEWAL_WINDOW_MS + 60_000);
    check("R9.5 an unfinished intent still blocks release after the root moves above the renewal window",
      await outcome(() => renewal(undecided)) === "unavailable");
  });

  await cell("R9b a post-head scan refusal leaves unfinished audit and the next exchange completes it", async () => {
    const l = await interactiveLife("recoverscan");
    await setRootExpiry(l, Date.now() + 24 * 60 * 60 * 1000);
    let healthy = false;
    const guard = { assertHeld: async () => {
      const current = await head(l);
      if (!healthy && current.mapping.currentCredentialId !== l.root)
        throw new EpEnvelopeError("failed-precondition", "injected: the plane claim was fenced after the head moved");
    } };
    const faulty = await openLifecycleRegistry(authorityNc, space, makeLedgerScannerOverConnection(authorityNc, space, undefined, guard));
    const failed = await outcome(() => interactiveRootCredential({ dir, mintRegistry: faulty, barrierRegistry: faulty,
      serialize: async (_o, _a, run) => run() }, { owner: OWNER, actor: l.actor, lifecycleUid: l.uid, managerInstance: "smoke" }, true));
    const moved = await head(l), afterFailure = await renewalAudit(l);
    const replacement = moved.mapping.currentCredentialId ?? "";
    check("R9b.1 the fenced scanner cleanup refuses after the head moved and writes no outcome", failed === "failed-precondition"
      && replacement !== l.root && afterFailure.length === 1 && (afterFailure[0] as { phase?: string }).phase === "intent", afterFailure);
    healthy = true;
    const released = await interactiveRootCredential({ dir, mintRegistry: faulty, barrierRegistry: faulty,
      serialize: async (_o, _a, run) => run() }, { owner: OWNER, actor: l.actor, lifecycleUid: l.uid, managerInstance: "smoke" }, false);
    const recovered = await renewalAudit(l);
    check("R9b.2 the next ordinary interactive release completes cleanup and writes committed first", released === replacement
      && await stateOf(l, l.root) === "revoked" && (recovered.at(-1) as { outcome?: string }).outcome === "committed", recovered);
  });

  await cell("R9c an audit append conflict refuses before the head write and leaves the old root usable", async () => {
    const l = await interactiveLife("auditconflict");
    await setRootExpiry(l, Date.now() + 24 * 60 * 60 * 1000);
    const faulty = await registryWithOwnStores(), key = rootRenewalAuditKey({ owner: OWNER, actor: l.actor, lifecycleUid: l.uid });
    const kv = registryStores(faulty).recordsKv;
    let writes = 0;
    wrapPut(kv, async (name, _run) => {
      if (name === key) { writes += 1; throw new EpEnvelopeError("conflict", "injected: audit append kept moving"); }
      return _run();
    });
    wrapUpdate(kv, async (name, _run) => {
      if (name === key) { writes += 1; throw new EpEnvelopeError("conflict", "injected: audit append kept moving"); }
      return _run();
    });
    const before = await head(l), result = await outcome(() => interactiveRootCredential({ dir, mintRegistry: faulty, barrierRegistry: faulty,
      serialize: async (_o, _a, run) => run() }, { owner: OWNER, actor: l.actor, lifecycleUid: l.uid, managerInstance: "smoke" }, true));
    check("R9c.1 the repeated audit conflict refuses and stores no intent or outcome", result === "conflict" && writes === 4 && (await renewalAudit(l)).length === 0, { result, writes });
    check("R9c.2 the conflict leaves the head on the old root and that root connects", (await head(l)).revision === before.revision
      && (await head(l)).mapping.currentCredentialId === l.root && await tryConnect(await bearer(l, l.root)) === "connected");
  });

  await cell("R9d a head move between the clean audit read and release is checked again before export", async () => {
    const l = await interactiveLife("releaseheadrace");
    await setRootExpiry(l, Date.now() + RENEWAL_WINDOW_MS + 60_000);
    const racing = await registryWithOwnStores(), target = { owner: OWNER, actor: l.actor, lifecycleUid: l.uid };
    const head0 = await head(l), candidate = await stageRoot(l);
    const intent = renewalIntent({ ...target, oldCredentialId: l.root, newCredentialId: candidate,
      reason: "renewal-with-life-remaining", headRevision: head0.revision, at: Date.now() });
    const stores = registryStores(racing), auditKey = rootRenewalAuditKey(target);
    const realGet = stores.recordsKv.get.bind(stores.recordsKv);
    let injected = false, headReads = 0;
    stores.recordsKv.get = async (...call) => {
      if (call[0] === lifecycleHeadKey(OWNER, l.actor)) headReads += 1;
      if (!injected && call[0] === lifecycleHeadKey(OWNER, l.actor) && headReads === 2) {
        injected = true;
        await appendRenewalIntent(reg, target, intent);
        await headRotateCurrentRootCredential(kvLifecycleTransport(registryStores(reg).recordsKv, authKv), {
          ...target, from: l.root, credentialId: candidate, headRevision: head0.revision,
        });
      }
      return realGet(...call);
    };
    const released = await interactiveRootCredential({ dir, mintRegistry: racing, barrierRegistry: racing,
      serialize: async (_o, _a, run) => run() }, { ...target, managerInstance: "smoke" }, false);
    const audit = await renewalAudit(l);
    check("R9d.1 the moved head is rechecked and its unfinished intent is recovered before export", injected && released === candidate
      && await stateOf(l, l.root) === "revoked" && (audit.at(-1) as { outcome?: string }).outcome === "committed", { auditKey, headReads, audit });
  });

  await cell("R9e a head move after the second clean head read cannot be exported before cleanup", async () => {
    const l = await interactiveLife("releaseensure");
    await setRootExpiry(l, Date.now() + RENEWAL_WINDOW_MS + 60_000);
    const racing = await registryWithOwnStores(), target = { owner: OWNER, actor: l.actor, lifecycleUid: l.uid };
    const head0 = await head(l), candidate = await stageRoot(l);
    const intent = renewalIntent({ ...target, oldCredentialId: l.root, newCredentialId: candidate,
      reason: "renewal-with-life-remaining", headRevision: head0.revision, at: Date.now() });
    const stores = registryStores(racing), realGet = stores.recordsKv.get.bind(stores.recordsKv);
    let injected = false, headReads = 0;
    stores.recordsKv.get = async (...call) => {
      if (call[0] === lifecycleHeadKey(OWNER, l.actor)) headReads += 1;
      if (!injected && call[0] === lifecycleHeadKey(OWNER, l.actor) && headReads === 3) {
        injected = true;
        await appendRenewalIntent(reg, target, intent);
        await headRotateCurrentRootCredential(kvLifecycleTransport(registryStores(reg).recordsKv, authKv), {
          ...target, from: l.root, credentialId: candidate, headRevision: head0.revision,
        });
      }
      return realGet(...call);
    };
    const released = await interactiveRootCredential({ dir, mintRegistry: racing, barrierRegistry: racing,
      serialize: async (_o, _a, run) => run() }, { ...target, managerInstance: "smoke" }, false);
    const audit = await renewalAudit(l);
    check("R9e.1 ensure's own head read changes after the checked read and loops through recovery before export", injected && headReads >= 3
      && released === candidate && await stateOf(l, l.root) === "revoked"
      && (audit.at(-1) as { outcome?: string }).outcome === "committed", { headReads, audit });
  });

  await cell("R10 renewal preserves ordinary activation and retirement behavior", async () => {
    const retired = await interactiveLife("renewretired");
    const gate = await observeGate(reg, retired.uid);
    if (!gate) throw new Error("retirement control has no gate");
    const opId = mintLifecycleUid();
    const frozen = await freezeGate(reg, { lifecycleUid: retired.uid, revision: gate.revision, op: { opId, kind: "retirement" } });
    await beginHeadRetirementWithinBarrier(reg, { owner: OWNER, actor: retired.actor, lifecycleUid: retired.uid, opId });
    await retireGate(reg, { lifecycleUid: retired.uid, revision: frozen.revision, opId });
    await completeHeadRetirementWithinBarrier(reg, { owner: OWNER, actor: retired.actor, lifecycleUid: retired.uid, opId });
    const successorUid = mintLifecycleUid();
    grantActor(dir, { owner: OWNER, actor: retired.actor, scope: [], allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: successorUid });
    const successor = await interactiveRootCredential({ dir, mintRegistry: reg, barrierRegistry: reg, serialize: async (_o, _a, run) => run() }, {
      owner: OWNER, actor: retired.actor, lifecycleUid: successorUid, managerInstance: "smoke",
    }, true);
    const successorHead = await readLifecycleHeadForOperation(reg, OWNER, retired.actor);
    check("R10.1 a retired predecessor that retains its stamp does not block a new grant UID", successorHead?.mapping.state === "active"
      && successorHead.mapping.lifecycleUid === successorUid && successorHead.mapping.currentCredentialId === successor, successorHead);

    const virginUid = mintLifecycleUid(), virginActor = "renewvirgin";
    grantActor(dir, { owner: OWNER, actor: virginActor, scope: [], allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: virginUid });
    const virgin = await interactiveRootCredential({ dir, mintRegistry: reg, barrierRegistry: reg, serialize: async (_o, _a, run) => run() }, {
      owner: OWNER, actor: virginActor, lifecycleUid: virginUid, managerInstance: "smoke",
    }, true);
    check("R10.2 control: a never-used name activates and mints normally", (await readLifecycleHeadForOperation(reg, OWNER, virginActor))?.mapping.currentCredentialId === virgin);

    const retiring = await interactiveLife("renewretiring");
    const retiringGate = await observeGate(reg, retiring.uid);
    if (!retiringGate) throw new Error("retiring control has no gate");
    const retiringOp = mintLifecycleUid();
    await freezeGate(reg, { lifecycleUid: retiring.uid, revision: retiringGate.revision, op: { opId: retiringOp, kind: "retirement" } });
    await beginHeadRetirementWithinBarrier(reg, { owner: OWNER, actor: retiring.actor, lifecycleUid: retiring.uid, opId: retiringOp });
    const beforeRows = await rootRows(retiring), beforeHead = await head(retiring);
    const refusal = await outcome(() => renewal(retiring));
    check("R10.3 a retiring head is refused as on the ordinary ensure path", refusal === "failed-precondition", refusal);
    check("R10.4 the retiring refusal stages nothing and leaves the head unchanged", JSON.stringify(await rootRows(retiring)) === JSON.stringify(beforeRows)
      && (await head(retiring)).revision === beforeHead.revision);
  });

  await cell("T1 a reissue writes one fresh active root row and CASes the head before it returns", async () => {
    const l = await life("rotone");
    const before = await head(l);
    const next = await rotate(reg, args(l, l.root, false));
    const after = await head(l);
    const root = await rootRows(l);
    const row = root.find((r) => r.credentialId === next);
    check("T1.1 the replacement id is fresh and the head named the old root before", next !== l.root && before.mapping.currentCredentialId === l.root, { next });
    check("T1.2 the head names the replacement when the call returns", after.mapping.currentCredentialId === next && after.revision > before.revision, { stamp: after.mapping.currentCredentialId, rev: [before.revision, after.revision] });
    check("T1.3 the replacement row is active, held by the principal and root-issued",
      row?.state === "active" && row.holderPrincipal === `${OWNER}.${l.actor}` && row.lifecycleUid === l.uid && row.exp > Date.now(), row);
    check("T1.4 exactly one row was written", root.length === 2, root.length);
    check("T1.5 only currentCredentialId moved on the head", withoutStamp(before.mapping) === withoutStamp(after.mapping), { before: before.mapping, after: after.mapping });
  });

  await cell("T2 a non-widening reissue revokes every superseded root row of its lifecycle and only those", async () => {
    const a = await life("rottwoa"), b = await life("rottwob");
    const a1 = await rotate(reg, args(a, a.root, true));
    const descendant = mintLifecycleUid();
    await stageAgentMint(reg, { lifecycleUid: a.uid, credentialId: descendant, holderPrincipal: `${OWNER}.${a.actor}`, sourceChain: [`session.${"s".repeat(22)}`], exp: Date.now() + ROOT_CREDENTIAL_TTL_MS });
    await rotate(reg, args(b, b.root, true));
    const otherBefore = JSON.stringify(await rows(b));
    const a2 = await rotate(reg, args(a, a1, false));
    const root = await rootRows(a);
    check("T2.1 both superseded root rows read revoked", [a.root, a1].every((id) => root.find((r) => r.credentialId === id)?.state === "revoked"), root.map((r) => r.state));
    check("T2.2 exactly one root row is active and it is the head's", activeIds(root) === a2 && (await head(a)).mapping.currentCredentialId === a2, activeIds(root));
    check("T2.3 the descendant row is untouched", await stateOf(a, descendant) === "active");
    check("T2.4 another lifecycle's rows are untouched", JSON.stringify(await rows(b)) === otherBefore);
    check("T2.5 the lifecycle holds exactly three root rows", root.length === 3, root.length);
  });

  await cell("T3 a pure widening leaves the superseded row active and a connect under it fails the head check", async () => {
    const l = await life("rotthree");
    const next = await rotate(reg, args(l, l.root, true));
    const root = await rootRows(l);
    check("T3.1 both root rows are active", root.length === 2 && root.every((r) => r.state === "active"), root.map((r) => r.state));
    check("T3.2 the head names the replacement", (await head(l)).mapping.currentCredentialId === next);
    check("T3.3 a connect under the superseded id is denied by the head", await tryConnect(await bearer(l, l.root)) === "denied");
    check("T3.4 control: a connect under the replacement is admitted", await tryConnect(await bearer(l, next)) === "connected");
  });

  await cell("T4 revocation is deny-new: a live connection stays up and a new connect under the superseded id is refused", async () => {
    const l = await life("rotfour");
    liveNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ bearer: await bearer(l, l.root), sentinelCreds: callout.sentinelCreds, tls: false }), maxReconnectAttempts: 0 });
    const next = await rotate(reg, args(l, l.root, false));
    await wait(500);
    const flushed = await liveNc.flush().then(() => true, () => false);
    check("T4.1 the superseded row reads revoked", await stateOf(l, l.root) === "revoked");
    check("T4.2 the live connection under the superseded id is still open", !liveNc.isClosed() && flushed, { closed: liveNc.isClosed(), flushed });
    check("T4.3 a new connect under the superseded id is refused", await tryConnect(await bearer(l, l.root)) === "denied");
    check("T4.4 control: a connect under the replacement is admitted", await tryConnect(await bearer(l, next)) === "connected");
    await liveNc.close();
    liveNc = undefined;
  });

  await cell("T5 two concurrent reissues: exactly one head CAS wins, the head's row stays active and every other row is revoked", async () => {
    const l = await life("rotfive");
    const clocks = [countedClock(), countedClock()];
    const settled = await Promise.allSettled(clocks.map((c) => rotate(reg, { ...args(l, l.root, false), now: c.now })));
    const { won, lost } = split(settled);
    const loser = lost[0];
    const stamp = (await head(l)).mapping.currentCredentialId;
    const root = await rootRows(l);
    const retries = clocks[0].attempts() + clocks[1].attempts() - 2;
    check("T5.1 exactly one reissue returned an id", won.length === 1 && lost.length === 1, settled.map((s) => s.status));
    check("T5.2 the other was refused as a lost CAS", loser instanceof EpEnvelopeError && loser.code === "conflict", loser);
    check("T5.3 the head names the id that was returned", won.length === 1 && stamp === won[0], { stamp, won });
    check("T5.4 exactly one root row is active and it is the head's", activeIds(root) === stamp, root.map((r) => r.state));
    check(`T5.5 the lifecycle holds exactly 3 + retries root rows (${retries} gate-touch retries taken), one active and every other revoked`,
      retries >= 0 && root.length === 3 + retries && root.filter((r) => r.state === "active").length === 1 && root.every((r) => r.state === "revoked" || r.credentialId === stamp),
      { retries, rows: root.map((r) => r.state) });
  });

  await cell("T5c two concurrent reissues with a gate-touch retry forced on one: one wins, the head's row is the only active one", async () => {
    const l = await life("rotfivec");
    const forced = await registryWithOwnStores();
    touchGateOnce(forced, l.uid);
    const clocks = { forced: countedClock(), plain: countedClock() };
    const settled = await Promise.allSettled([
      rotate(forced, { ...args(l, l.root, false), now: clocks.forced.now }),
      rotate(reg, { ...args(l, l.root, false), now: clocks.plain.now }),
    ]);
    const { won, lost } = split(settled);
    const loser = lost[0];
    const stamp = (await head(l)).mapping.currentCredentialId;
    const root = await rootRows(l);
    const retries = clocks.forced.attempts() + clocks.plain.attempts() - 2;
    check("T5c.1 the forced gate-touch retry was taken: the forced call staged at least twice", clocks.forced.attempts() >= 2, { forced: clocks.forced.attempts(), plain: clocks.plain.attempts() });
    check("T5c.2 exactly one reissue returned an id and the head names it", won.length === 1 && lost.length === 1 && stamp === won[0], { settled: settled.map((s) => s.status), stamp, won });
    check("T5c.3 the loser's result is conflict, not an error of its own revoke", loser instanceof EpEnvelopeError && loser.code === "conflict", loser);
    check("T5c.4 exactly one root row is active and it is the head's", activeIds(root) === stamp, root.map((r) => r.state));
    check(`T5c.5 the lifecycle holds exactly 3 + retries root rows (${retries} retries taken) and every other row is revoked`,
      root.length === 3 + retries && root.every((r) => r.state === "revoked" || r.credentialId === stamp), { retries, rows: root.map((r) => r.state) });
  });

  await cell("T5d B2 unchanged: the superseded row reads revoked before the head CAS, with and without a forced gate-touch retry", async () => {
    for (const [mode, forceRetry] of [["plain", false], ["retry", true]] as const) {
      const l = await life(forceRetry ? "rotfivedr" : "rotfivedp");
      const own = await registryWithOwnStores();
      if (forceRetry) touchGateOnce(own, l.uid);
      const atCas: { root?: string; stamp?: string } = {};
      wrapUpdate(registryStores(own).recordsKv, async (key, run) => {
        if (key === lifecycleHeadKey(OWNER, l.actor)) {
          atCas.root = await stateOf(l, l.root);
          atCas.stamp = (await head(l)).mapping.currentCredentialId;
        }
        return run();
      });
      const clock = countedClock();
      const next = await rotate(own, { ...args(l, l.root, false), now: clock.now });
      const root = await rootRows(l);
      check(`T5d ${mode}.1 at the head CAS the superseded row already read revoked and the head still named it`, atCas.root === "revoked" && atCas.stamp === l.root, atCas);
      check(`T5d ${mode}.2 the rotation staged ${forceRetry ? "twice (one retry)" : "once (no retry)"}`, clock.attempts() === (forceRetry ? 2 : 1), clock.attempts());
      check(`T5d ${mode}.3 the call returned, the head names the id and it is the only active root row`, (await head(l)).mapping.currentCredentialId === next && activeIds(root) === next, root.map((r) => r.state));
      check(`T5d ${mode}.4 the lifecycle holds exactly 2 + retries root rows`, root.length === 2 + clock.attempts() - 1, root.length);
    }
  });

  await cell("T6 a crash after the head CAS before release: the re-export exports the head's id", async () => {
    const l = await life("rotsix");
    const next = await rotate(reg, args(l, l.root, true));
    const headBefore = await head(l);
    const rowsBefore = (await rows(l)).length;
    const exported = await ensureRootCredential(reg, { owner: OWNER, actor: l.actor, lifecycleUid: l.uid, managerInstance: "smoke" });
    check("T6.1 the re-export is the head's current id", exported === next && headBefore.mapping.currentCredentialId === next, { exported, next });
    check("T6.2 the re-export wrote no row", (await rows(l)).length === rowsBefore, { rowsBefore });
    check("T6.3 the re-export left the head as it was", (await head(l)).revision === headBefore.revision);
    check("T6.4 the superseded row is still active and no second current id exists", await stateOf(l, l.root) === "active" && (await head(l)).mapping.currentCredentialId === exported);
    check("T6.5 a bearer under the re-exported id is admitted", await tryConnect(await bearer(l, exported)) === "connected");
  });

  await cell("T7 a crash after the row write before the CAS: head equality denies the unstamped active row", async () => {
    const l = await life("rotseven");
    const orphan = await stageRoot(l);
    check("T7.1 the orphan row is active beside the stamped one and the head did not move",
      (await rootRows(l)).filter((r) => r.state === "active").length === 2 && (await head(l)).mapping.currentCredentialId === l.root);
    check("T7.2 a connect under the unstamped row is denied", await tryConnect(await bearer(l, orphan)) === "denied");
    const next = await rotate(reg, args(l, l.root, false));
    const root = await rootRows(l);
    check("T7.3 the next reissue revokes the orphan with the old root and leaves one active row",
      activeIds(root) === next && await stateOf(l, orphan) === "revoked" && await stateOf(l, l.root) === "revoked", root.map((r) => r.state));
    check("T7.4 the head names the replacement", (await head(l)).mapping.currentCredentialId === next);
  });

  await cell("T8 control: the ordinary root ensure still refuses to rotate", async () => {
    const l = await life("roteight");
    const ensure = () => ensureRootCredential(reg, { owner: OWNER, actor: l.actor, lifecycleUid: l.uid, managerInstance: "smoke" });
    check("T8.1 an ensure over a live stamp returns the same id and writes no row", await ensure() === l.root && (await rows(l)).length === 1);
    const flip = await setCurrentRootCredential(reg, { owner: OWNER, actor: l.actor, lifecycleUid: l.uid, credentialId: mintLifecycleUid() }).then(() => "moved", (e: unknown) => (e instanceof EpEnvelopeError ? e.code : "other"));
    check("T8.2 the bare head stamp still refuses a second value", flip === "permission-denied", flip);
    await markLedgerRowRevoked(authKv, credRowKey(l.uid, l.root));
    const refused = await ensure().then(() => "minted", (e: unknown) => (e instanceof EpEnvelopeError && e.code === "permission-denied" && /barrier/.test(e.message) ? "refused" : "other"));
    check("T8.3 an ensure over a revoked stamp refuses and names the barrier", refused === "refused", refused);
    check("T8.4 the refusal re-minted nothing and left the head", (await rows(l)).length === 1 && (await head(l)).mapping.currentCredentialId === l.root);
  });

  await cell("T5b a stale from is refused as a conflict and its row is revoked; a sibling mint does not fail a reissue", async () => {
    const l = await life("rotfiveb");
    const next = await rotate(reg, args(l, l.root, false));
    const before = (await rootRows(l)).length;
    const stale = await outcome(() => rotate(reg, args(l, l.root, false)));
    const root = await rootRows(l);
    check("T5b.1 a sequential reissue with the superseded from is refused as a conflict", stale === "conflict", stale);
    check("T5b.2 the refused reissue's row was written and reads revoked", root.length === before + 1 && root.filter((r) => r.state === "revoked").length === 2 && activeIds(root) === next, root.map((r) => r.state));
    const sibling = (id: string) => stageAgentMint(reg, { lifecycleUid: l.uid, credentialId: id, holderPrincipal: `${OWNER}.${l.actor}`, sourceChain: [`session.${"t".repeat(22)}`], exp: Date.now() + ROOT_CREDENTIAL_TTL_MS }).then((st) => finalizeAgentMint(reg, st));
    const settled = await Promise.allSettled([rotate(reg, args(l, next, true)), sibling(mintLifecycleUid()), sibling(mintLifecycleUid()), sibling(mintLifecycleUid())]);
    check("T5b.3 a reissue beside concurrent descendant mints on the same gate succeeds", settled[0].status === "fulfilled", settled.map((x) => x.status));
  });

  await cell("T6b a registry without the scanner refuses a non-widening reissue before any write", async () => {
    const l = await life("rotsixb");
    const writerReg = await openLifecycleRegistry(infra!.nc, space);
    const before = (await rows(l)).length;
    const refused = await outcome(() => rotate(writerReg, args(l, l.root, false)));
    check("T6b.1 the scanner-less registry refuses with failed-precondition", refused === "failed-precondition", refused);
    check("T6b.2 the head still names the old root", (await head(l)).mapping.currentCredentialId === l.root);
    check("T6b.3 no row was written and the old root is active", (await rows(l)).length === before && await stateOf(l, l.root) === "active");
    check("T6b.4 the re-export after the refusal is the old root", await ensureRootCredential(writerReg, { owner: OWNER, actor: l.actor, lifecycleUid: l.uid, managerInstance: "smoke" }) === l.root);
    const widened = await outcome(() => rotate(writerReg, args(l, l.root, true)));
    check("T6b.5 near miss, a pure widening needs no scanner and rotates", widened === "returned", widened);
  });

  await cell("T6c the shipped rotation against a store whose head update throws at the CAS: fail closed, then the next reissue recovers", async () => {
    const l = await life("rotsixc");
    const faulty = await registryWithOwnStores();
    let headUpdates = 0;
    wrapUpdate(registryStores(faulty).recordsKv, async (key, run) => {
      if (key !== lifecycleHeadKey(OWNER, l.actor)) return run();
      headUpdates += 1;
      throw new Error("injected: the head update failed at the CAS");
    });
    const headBefore = await head(l);
    const rowsBefore = await rows(l);
    const failure = await rotate(faulty, args(l, l.root, false)).then(() => undefined, (e: unknown) => e);
    const headAfter = await head(l);
    const rowsAfter = await rows(l);
    const added = rowsAfter.filter((r) => !rowsBefore.some((b) => b.key === r.key));
    check("T6c.1 the call failed closed with the injected error, after reaching the head CAS once", failure instanceof Error && /injected: the head update failed/.test(failure.message) && headUpdates === 1, { headUpdates, failure: failure instanceof Error ? failure.message : failure });
    check("T6c.2 the superseded root reads revoked and the head is unchanged", await stateOf(l, l.root) === "revoked" && headAfter.revision === headBefore.revision && canonicalJson(headAfter.mapping) === canonicalJson(headBefore.mapping), { rev: [headBefore.revision, headAfter.revision] });
    check("T6c.3 the call stored nothing more: one staged row, still unstamped, and no other row changed", added.length === 1 && rowsAfter.length === rowsBefore.length + 1 && rowsAfter.filter((r) => rowsBefore.some((b) => b.key === r.key && b.state !== r.state)).length === 1, { added: added.map((r) => r.state), count: [rowsBefore.length, rowsAfter.length] });
    check("T6c.4 the head names the revoked root, so a re-export refuses and no connect is admitted under it",
      await ensureRootCredential(reg, { owner: OWNER, actor: l.actor, lifecycleUid: l.uid, managerInstance: "smoke" })
        .then(() => "exported", (e: unknown) => (e instanceof EpEnvelopeError && e.code === "permission-denied" && /barrier/.test(e.message) ? "refused" : codeOf(e))) === "refused" &&
      await tryConnect(await bearer(l, l.root)) === "denied");
    check("T6c.5 a connect under the staged row of the failed call is denied by head equality", await tryConnect(await bearer(l, added[0]?.credentialId ?? "")) === "denied");
    const next = await rotate(reg, args(l, l.root, false));
    const root = await rootRows(l);
    check("T6c.6 the next reissue recovers: exactly one active root row, and the head names it", activeIds(root) === next && (await head(l)).mapping.currentCredentialId === next, root.map((r) => r.state));
    check("T6c.7 the staged row of the failed call and the old root are revoked", added.length === 1 && await stateOf(l, added[0].credentialId) === "revoked" && await stateOf(l, l.root) === "revoked");
  });

  await cell("T6d a cleanup that fails after the head CAS releases nothing and leaves the head on the winner's row; the next reissue completes it", async () => {
    const attempt = async (fail: boolean) => {
      const l = await life(fail ? "rotsixdf" : "rotsixdp");
      const orphan = await stageRoot(l);
      const own = await registryWithOwnStores();
      const seen = { casDone: false, casUpdates: 0, cleanupRevokes: 0 };
      wrapUpdate(registryStores(own).recordsKv, async (key, run) => {
        const seq = await run();
        if (key === lifecycleHeadKey(OWNER, l.actor)) { seen.casUpdates += 1; seen.casDone = true; }
        return seq;
      });
      wrapUpdate(registryStores(own).authKv, async (key, run) => {
        if (seen.casDone && key.startsWith(`cred.${l.uid}.`)) {
          seen.cleanupRevokes += 1;
          if (fail) throw new Error("injected: the cleanup revoke failed after the head CAS");
        }
        return run();
      });
      const headBefore = await head(l);
      const rowsBefore = await rootRows(l);
      const result = await rotate(own, args(l, l.root, false)).then((id) => ({ id }), (error: unknown) => ({ error }));
      return { l, orphan, seen, headBefore, rowsBefore, result };
    };

    const f = await attempt(true);
    const rootBase = f.rowsBefore.find((r) => r.credentialId === f.l.root);
    const orphanBase = f.rowsBefore.find((r) => r.credentialId === f.orphan);
    check("T6d.1 precondition: the orphan row is active and staged after the head's root, and the head names the root",
      f.rowsBefore.length === 2 && rootBase?.state === "active" && orphanBase?.state === "active" && orphanBase.rev > rootBase.rev && f.headBefore.mapping.currentCredentialId === f.l.root,
      f.rowsBefore.map((r) => [r.state, r.rev]));
    const headF = await head(f.l);
    const rootF = await rootRows(f.l);
    const added = rootF.filter((r) => !f.rowsBefore.some((b) => b.key === r.key));
    const errorF = "error" in f.result ? f.result.error : undefined;
    check("T6d.2 the call failed with the injected cleanup error after the head CAS and returned no id",
      !("id" in f.result) && errorF instanceof Error && /injected: the cleanup revoke failed/.test(errorF.message) && f.seen.casUpdates === 1 && f.seen.cleanupRevokes === 1,
      { seen: f.seen, error: errorF instanceof Error ? errorF.message : errorF });
    check("T6d.3 the head names the one row the failed call added, that row is active, and the head moved",
      added.length === 1 && headF.mapping.currentCredentialId === added[0].credentialId && added[0].state === "active" && headF.revision > f.headBefore.revision,
      { added: added.map((r) => r.state), rev: [f.headBefore.revision, headF.revision] });
    check("T6d.4 the old root is revoked and the orphan is still active: two active root rows remain",
      await stateOf(f.l, f.l.root) === "revoked" && await stateOf(f.l, f.orphan) === "active" && rootF.filter((r) => r.state === "active").length === 2, rootF.map((r) => r.state));
    check("T6d.5 head equality denies a connect under the orphan and admits the head's row",
      await tryConnect(await bearer(f.l, f.orphan)) === "denied" && await tryConnect(await bearer(f.l, added[0]?.credentialId ?? "")) === "connected");
    const next = await rotate(reg, args(f.l, headF.mapping.currentCredentialId ?? "", false));
    const rootNext = await rootRows(f.l);
    check("T6d.6 the next reissue completes the cleanup: one active root row, the head's, and the orphan, the failed call's row and the old root are revoked",
      rootNext.length === 4 && activeIds(rootNext) === next && (await head(f.l)).mapping.currentCredentialId === next &&
      [f.orphan, f.l.root, added[0]?.credentialId].every((id) => rootNext.find((r) => r.credentialId === id)?.state === "revoked"), rootNext.map((r) => r.state));

    const p = await attempt(false);
    const headP = await head(p.l);
    const rootP = await rootRows(p.l);
    check("T6d.7 near miss, the cleanup revoke allowed: the call reaches the head CAS and the cleanup once each, returns an id and the head names it",
      "id" in p.result && headP.mapping.currentCredentialId === p.result.id && p.seen.casUpdates === 1 && p.seen.cleanupRevokes === 1, { seen: p.seen });
    check("T6d.8 near miss, the orphan and the old root are revoked and exactly one active root row remains, the head's",
      "id" in p.result && rootP.length === 3 && activeIds(rootP) === p.result.id && [p.orphan, p.l.root].every((id) => rootP.find((r) => r.credentialId === id)?.state === "revoked"), rootP.map((r) => r.state));
  });

  await cell("T5e a reissue that stages after the winner's head CAS keeps its row active until its own CAS wins or loses", async () => {
    for (const mode of ["win", "lose"] as const) {
      const l = await life(mode === "win" ? "rotfiveew" : "rotfiveel");
      const orphan = await stageRoot(l);
      const winnerReg = await registryWithOwnStores();
      const lateReg = await registryWithOwnStores();
      const atCas = deferred(), winnerHold = deferred(), staged = deferred(), lateHold = deferred();
      wrapUpdate(registryStores(winnerReg).recordsKv, async (key, run) => {
        const seq = await run();
        if (key === lifecycleHeadKey(OWNER, l.actor)) { atCas.resolve(); await winnerHold.promise; }
        return seq;
      });
      wrapPut(registryStores(lateReg).authKv, async (key, run) => {
        const seq = await run();
        if (key.startsWith(`cred.${l.uid}.`)) { staged.resolve(); await lateHold.promise; }
        return seq;
      });
      try {
        const settle = (p: Promise<string>) => p.then((id) => ({ id }), (error: unknown) => ({ error }));
        const winnerDone = settle(rotate(winnerReg, args(l, l.root, false)));
        await within(20000, atCas.promise, "the winner's head CAS");
        const winnerId = (await head(l)).mapping.currentCredentialId;
        if (winnerId === undefined) throw new Error("the head carries no stamp after the winner's CAS");
        const lateDone = settle(rotate(lateReg, args(l, mode === "win" ? winnerId : l.root, false)));
        await within(20000, staged.promise, "the late reissue's staged row");
        const held = await rootRows(l);
        const winnerRow = held.find((r) => r.credentialId === winnerId);
        const lateRow = held.find((r) => ![l.root, orphan, winnerId].includes(r.credentialId));
        check(`T5e ${mode}.1 after the winner's CAS and before its cleanup the head names the winner's row and the orphan, the winner's row and the late row, staged after it, are active`,
          held.length === 4 && winnerRow !== undefined && lateRow !== undefined && lateRow.rev > winnerRow.rev &&
          [orphan, winnerId, lateRow.credentialId].every((id) => held.find((r) => r.credentialId === id)?.state === "active"), held.map((r) => [r.state, r.rev]));
        winnerHold.resolve();
        const winner = await within(20000, winnerDone, "the winner's return");
        const afterWinner = await rootRows(l);
        check(`T5e ${mode}.2 the winner's cleanup ran and it returned the id the head names`, "id" in winner && winner.id === winnerId && (await head(l)).mapping.currentCredentialId === winnerId, winner);
        check(`T5e ${mode}.3 the late row still reads active after the winner's cleanup`, afterWinner.find((r) => r.credentialId === lateRow?.credentialId)?.state === "active", afterWinner.map((r) => r.state));
        check(`T5e ${mode}.4 near miss, the orphan staged before the winner's read and the old root read revoked`,
          afterWinner.find((r) => r.credentialId === orphan)?.state === "revoked" && afterWinner.find((r) => r.credentialId === l.root)?.state === "revoked", afterWinner.map((r) => r.state));
        lateHold.resolve();
        const late = await within(20000, lateDone, "the late reissue's return");
        const final = await rootRows(l);
        const stamp = (await head(l)).mapping.currentCredentialId;
        if (mode === "win") {
          check("T5e win.5 the late reissue returned an id and the head names it", "id" in late && stamp === late.id, { stamp, late });
          check("T5e win.6 exactly one active root row remains, the late row, which is the head's, and the winner's row is revoked",
            "id" in late && final.length === 4 && activeIds(final) === late.id && final.find((r) => r.credentialId === winnerId)?.state === "revoked", final.map((r) => r.state));
        } else {
          const lost = "error" in late ? late.error : undefined;
          check("T5e lose.5 the stale late reissue lost as a conflict and the head still names the winner's row", lost instanceof EpEnvelopeError && lost.code === "conflict" && stamp === winnerId, { stamp, lost });
          check("T5e lose.6 exactly one active root row remains, the winner's, which is the head's, and the late row is revoked",
            final.length === 4 && activeIds(final) === winnerId && final.find((r) => r.credentialId === lateRow?.credentialId)?.state === "revoked", final.map((r) => r.state));
        }
      } finally {
        winnerHold.resolve();
        lateHold.resolve();
      }
    }
  });

  await cell("T8b a rotation from an absent stamp is refused", async () => {
    const { mapping } = await activateLifecycle(reg, { owner: OWNER, actor: "rotvirgin", managerInstance: "smoke" });
    const virgin = { owner: OWNER, actor: "rotvirgin", lifecycleUid: mapping.lifecycleUid };
    const unstamped = async () => (await readLifecycleHeadForOperation(reg, OWNER, "rotvirgin"))?.mapping.currentCredentialId;
    check("T8b.1 precondition: the head is active and carries no stamp", mapping.state === "active" && await unstamped() === undefined);
    const absent = await outcome(() => rotateRaw(reg, { ...virgin, from: undefined, widening: false }));
    check("T8b.2 rotateRootCredential's own guard refuses an undefined from as failed-precondition", absent === "failed-precondition", absent);
    const empty = await outcome(() => rotateRaw(reg, { ...virgin, from: "", widening: false }));
    check("T8b.3 rotateRootCredential's own guard refuses an empty from as failed-precondition", empty === "failed-precondition", empty);
    check("T8b.4 the head was not stamped", await unstamped() === undefined);
    check("T8b.6 neither refusal wrote a credential row", (await enumerateAgentFamily(reg, mapping.lifecycleUid)).length === 0);
    const stale = await outcome(() => rotateRaw(reg, { ...virgin, from: mintLifecycleUid(), widening: false }));
    check("T8b.5 near miss, a string from over an unstamped head is a conflict", stale === "conflict", stale);
    const coreFn: unknown = headRotateCurrentRootCredential;
    const core = (over: Record<string, unknown>) => outcome(async () => {
      if (typeof coreFn !== "function") throw new Error("core does not export headRotateCurrentRootCredential");
      await Reflect.apply(coreFn, undefined, [kvLifecycleTransport(registryStores(reg).recordsKv, authKv), { ...virgin, credentialId: mintLifecycleUid(), headRevision: 1, ...over }]);
    });
    check("T8b.7 core's lifecycle-saga.ts:320 refuses an undefined from as failed-precondition", await core({ from: undefined }) === "failed-precondition");
    check("T8b.8 core's lifecycle-saga.ts:320 refuses an empty from as failed-precondition", await core({ from: "" }) === "failed-precondition");
    const cl = await life("rotcore");
    const coreStale = await outcome(async () => {
      if (typeof coreFn !== "function") throw new Error("core does not export headRotateCurrentRootCredential");
      await Reflect.apply(coreFn, undefined, [kvLifecycleTransport(registryStores(reg).recordsKv, authKv), { owner: OWNER, actor: cl.actor, lifecycleUid: cl.uid, from: cl.root, credentialId: mintLifecycleUid(), headRevision: (await head(cl)).revision + 100 }]);
    });
    check("T8b.9 core's lifecycle-saga.ts:329 refuses a head revision other than the head's as a conflict", coreStale === "conflict", coreStale);
  });

  await cell("T9 a rotation runs the agent link admission like the ordinary ensure", async () => {
    const owner = OWNER;
    const target = async (actor: string) => {
      const { mapping: { lifecycleUid } } = await activateLifecycle(reg, { owner, actor, managerInstance: "smoke" });
      const credentialId = mintLifecycleUid();
      await finalizeAgentMint(reg, await stageAgentMint(reg, { lifecycleUid, credentialId, holderPrincipal: `${owner}.${actor}`, sourceChain: ["root"], exp: Date.now() + ROOT_CREDENTIAL_TTL_MS }));
      await setCurrentRootCredential(reg, { owner, actor, lifecycleUid, credentialId });
      return { run: { owner, actor, lifecycleUid }, credentialId };
    };
    const bound = await target("rotbound");
    const operationId = randomBytes(16).toString("hex");
    const link = { space, agentUid: mintAgentUid(), operationId, ...bound.run };
    const authorization = { kind: "owner" as const, principalRef: "fixture-installation", requestDigest: contractDigest(link), proofDigest: contractDigest(["fixture-proof", operationId]) };
    const custody = { incarnation: mintLifecycleUid(), custodianId: "fixture-custodian", managerInstance: "smoke", originalDelegation: { kind: "independent" as const } };
    await linkAuthority.reserveAgentLinkJournal(reg, { ...link, authorization, custody, expectedIdentityRevision: 0, linkSeq: 1 });
    await linkAuthority.bindAgentLinkIncarnation(reg, link, authorization.proofDigest, custody);
    const rotated = await rotate(reg, { ...bound.run, from: bound.credentialId, widening: true });
    check("T9.1 a bound lifecycle rotates and its link is committed", (await linkAuthority.committedLinkOf(reg, bound.run))?.agentUid === link.agentUid);
    check("T9.2 the head names the new root", rotated !== bound.credentialId &&
      (await readLifecycleHeadForOperation(reg, owner, "rotbound"))?.mapping.currentCredentialId === rotated);
    const marked = await target("rotmarked");
    await authKv.delete(`agentlinkbinding.${marked.run.lifecycleUid}`);
    const deleted = await outcome(() => rotate(reg, { ...marked.run, from: marked.credentialId, widening: true }));
    check("T9.3 a deletion marker on the binding key refuses the rotation", deleted === "failed-precondition", deleted);
    check("T9.4 the refused rotation moved no head", (await readLifecycleHeadForOperation(reg, owner, "rotmarked"))?.mapping.currentCredentialId === marked.credentialId);
    const plain = await target("rotplain");
    const free = await outcome(() => rotate(reg, { ...plain.run, from: plain.credentialId, widening: true }));
    check("T9.5 near miss, an unbound lifecycle rotates", free === "returned", free);
  });

  const widenedLife = async (actor: string) => {
    const l = await life(actor);
    return { l, r0: l.root, r1: await rotate(reg, args(l, l.root, true)) };
  };
  /** The nth update of one of the lifecycle's root rows throws instead of running, so a revoke walk stops part-way. */
  const failNthRevoke = (r: LifecycleRegistry, l: Life, ids: string[], nth: number): void => {
    let hits = 0;
    wrapUpdate(registryStores(r).authKv, async (key, run) => {
      if (!ids.some((id) => key === rootKey(l, id))) return run();
      hits += 1;
      if (hits === nth) throw new Error("injected: the revoke failed part-way");
      return run();
    });
  };
  const faultThenReissue = async (actor: string, nth: number, widening: boolean) => {
    const { l, r0, r1 } = await widenedLife(actor);
    const faulty = await registryWithOwnStores();
    failNthRevoke(faulty, l, [r0, r1], nth);
    const headBefore = await head(l);
    const fault = await failedWith(rotate(faulty, args(l, r1, false)));
    const headAfter = await head(l);
    const afterFault = { r0: await stateOf(l, r0), r1: await stateOf(l, r1) };
    const own = await registryWithOwnStores();
    const atCas: { r0?: string; r1?: string } = {};
    wrapUpdate(registryStores(own).recordsKv, async (key, run) => {
      if (key === lifecycleHeadKey(OWNER, l.actor)) { atCas.r0 = await stateOf(l, r0); atCas.r1 = await stateOf(l, r1); }
      return run();
    });
    const next = await rotate(own, args(l, r1, widening));
    return { l, r0, r1, fault, headBefore, headAfter, afterFault, atCas, next, root: await rootRows(l) };
  };

  await cell("T6e a fault between the older revokes and the head's own revoke, then a non-widening reissue: the head's row reads active until the older rows are revoked", async () => {
    for (const mode of ["first", "second"] as const) {
      const f = await faultThenReissue(`rotsixe${mode[0]}`, mode === "first" ? 1 : 2, false);
      check(`T6e ${mode}.1 the faulted reissue failed with the injected error and the head did not move`,
        f.fault instanceof Error && /injected: the revoke failed part-way/.test(f.fault.message) && f.headAfter.revision === f.headBefore.revision, { fault: msgOf(f.fault) });
      check(`T6e ${mode}.2 after the fault the head's row still reads active and the older row reads ${mode === "first" ? "active" : "revoked"}`,
        f.afterFault.r1 === "active" && f.afterFault.r0 === (mode === "first" ? "active" : "revoked"), f.afterFault);
      check(`T6e ${mode}.3 at the next reissue's head CAS both the older row and the head's row read revoked`, f.atCas.r0 === "revoked" && f.atCas.r1 === "revoked", f.atCas);
      check(`T6e ${mode}.4 the next reissue returned an id and the head names it`, (await head(f.l)).mapping.currentCredentialId === f.next);
      check(`T6e ${mode}.5 exactly one root row is active and it is the head's`, activeIds(f.root) === f.next, f.root.map((r) => r.state));
    }
  });

  await cell("T6f the same fault, then a pure-widening reissue: what the fault left active stays active, as designed", async () => {
    for (const mode of ["first", "second"] as const) {
      const f = await faultThenReissue(`rotsixf${mode[0]}`, mode === "first" ? 1 : 2, true);
      const expected = (mode === "first" ? [f.r0, f.r1, f.next] : [f.r1, f.next]).sort().join();
      const live = f.root.filter((r) => [f.r0, f.r1, f.next].includes(r.credentialId) && r.state === "active").map((r) => r.credentialId).sort().join();
      check(`T6f ${mode}.1 the widening returned an id and the head names it`, (await head(f.l)).mapping.currentCredentialId === f.next);
      check(`T6f ${mode}.2 the superseded head's row is still active`, await stateOf(f.l, f.r1) === "active", await stateOf(f.l, f.r1));
      check(`T6f ${mode}.3 the older row is ${mode === "first" ? "active, the fault left it so" : "revoked, the fault finished that revoke"}`, await stateOf(f.l, f.r0) === (mode === "first" ? "active" : "revoked"), await stateOf(f.l, f.r0));
      check(`T6f ${mode}.4 the active rows among the older row, the superseded head's row and the new row are ${mode === "first" ? "all three" : "the last two"}`, live === expected, { live, expected, states: f.root.map((r) => r.state) });
    }
  });

  await cell("T6g an error before the CAS call revokes the staged row; an error of the CAS call itself keeps it", async () => {
    const scanClient = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:smoke-scan:${space}`, grants: (id) => (void id, { publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: quiet });
    const deadScan = await openLifecycleRegistry(authorityNc, space, makeLedgerScannerOverConnection(scanClient.nc, space));
    await scanClient.close();
    const a = await life("rotsixga");
    const headA = await head(a);
    const errA = await failedWith(rotate(deadScan, args(a, a.root, false)));
    const rootA = await rootRows(a);
    const addedA = rootA.filter((r) => r.credentialId !== a.root);
    check("T6g.1 an unavailable scanner during the revoke walk fails the reissue before the CAS and the head did not move", errA instanceof Error && (await head(a)).revision === headA.revision, { error: msgOf(errA) });
    check("T6g.2 the staged row of that reissue reads revoked", addedA.length === 1 && addedA[0].state === "revoked", addedA.map((r) => r.state));
    check("T6g.3 exactly one root row is active and it is the head's", activeIds(rootA) === a.root && (await head(a)).mapping.currentCredentialId === a.root, rootA.map((r) => r.state));
    const b = await life("rotsixgb");
    const faulty = await registryWithOwnStores();
    let headUpdates = 0;
    wrapUpdate(registryStores(faulty).recordsKv, async (key, run) => {
      if (key !== lifecycleHeadKey(OWNER, b.actor)) return run();
      headUpdates += 1;
      throw new Error("injected: the head update failed at the CAS");
    });
    const errB = await failedWith(rotate(faulty, args(b, b.root, true)));
    const rootB = await rootRows(b);
    const addedB = rootB.filter((r) => r.credentialId !== b.root);
    check("T6g.4 near miss, an error of the CAS call itself keeps the staged row active: the stamp may have landed", errB instanceof Error && /injected/.test(errB.message) && headUpdates === 1 && addedB.length === 1 && addedB[0].state === "active", { headUpdates, added: addedB.map((r) => r.state) });
    const c = await life("rotsixgc");
    const flaky = await registryWithOwnStores();
    let headReads = 0;
    wrapGet(registryStores(flaky).recordsKv, async (key, run) => {
      if (key !== lifecycleHeadKey(OWNER, c.actor)) return run();
      headReads += 1;
      if (headReads === 2) throw new Error("injected: the head read failed");
      return run();
    });
    const errC = await failedWith(rotate(flaky, args(c, c.root, false)));
    const rootC = await rootRows(c);
    check("T6g.5 a failed head read before the CAS call leaves the staged row revoked and the head's root the only active row", errC instanceof Error && /injected: the head read failed/.test(errC.message) && rootC.length === 2 && activeIds(rootC) === c.root, { reads: headReads, rows: rootC.map((r) => r.state) });
  });

  await cell("T6h RO a crash orphan left by a failed CAS: the next non-widening reissue revokes it, a pure widening leaves it, as designed (behaviour evidence by its pair, not red-first)", async () => {
    for (const mode of ["narrow", "wide"] as const) {
      const l = await life(`rotsixh${mode[0]}`);
      const faulty = await registryWithOwnStores();
      wrapUpdate(registryStores(faulty).recordsKv, async (key, run) => {
        if (key === lifecycleHeadKey(OWNER, l.actor)) throw new Error("injected: the head update failed at the CAS");
        return run();
      });
      const crash = await failedWith(rotate(faulty, args(l, l.root, false)));
      const orphan = (await rootRows(l)).find((r) => r.credentialId !== l.root);
      const left = { root: await stateOf(l, l.root), orphan: orphan?.state };
      const next = await rotate(reg, args(l, l.root, mode === "wide"));
      const root = await rootRows(l);
      check(`T6h ${mode}.1 the crashed reissue left its staged row active and the superseded root revoked`, crash instanceof Error && /injected/.test(crash.message) && left.root === "revoked" && left.orphan === "active", left);
      check(`T6h ${mode}.2 the next reissue returned an id and the head names it`, (await head(l)).mapping.currentCredentialId === next);
      check(mode === "narrow" ? "T6h narrow.3 exactly one root row is active, the head's, and the orphan is revoked" : "T6h wide.3 the orphan stays active beside the head's row, as designed for a pure widening",
        mode === "narrow" ? activeIds(root) === next && await stateOf(l, orphan?.credentialId ?? "") === "revoked" : root.filter((r) => r.state === "active").map((r) => r.credentialId).sort().join() === [orphan?.credentialId ?? "", next].sort().join(), root.map((r) => r.state));
    }
  });

  await cell("T5f two non-widening reissues from the head a widening left beside an older row: no older row survives", async () => {
    const { l, r0, r1 } = await widenedLife("rotfivef");
    const heldReg = await registryWithOwnStores(), freeReg = await registryWithOwnStores();
    const reached = deferred(), release = deferred();
    let held = false;
    wrapUpdate(registryStores(heldReg).authKv, async (key, run) => {
      const seq = await run();
      if (!held && [r0, r1].some((id) => key === rootKey(l, id))) { held = true; reached.resolve(); await release.promise; }
      return seq;
    });
    const atCas: { r0?: string; r1?: string } = {};
    wrapUpdate(registryStores(freeReg).recordsKv, async (key, run) => {
      if (key === lifecycleHeadKey(OWNER, l.actor)) { atCas.r0 = await stateOf(l, r0); atCas.r1 = await stateOf(l, r1); }
      return run();
    });
    try {
      const heldDone = settle(rotate(heldReg, args(l, r1, false)));
      await within(20000, reached.promise, "the held reissue's first older-row revoke");
      const free = await within(20000, settle(rotate(freeReg, args(l, r1, false))), "the free reissue's return");
      release.resolve();
      const heldResult = await within(20000, heldDone, "the held reissue's return");
      const root = await rootRows(l);
      const stamp = (await head(l)).mapping.currentCredentialId;
      check("T5f.1 the free reissue returned an id and the head names it", "id" in free && stamp === free.id, { stamp, free });
      check("T5f.2 at the free reissue's head CAS neither older row read active", atCas.r0 === "revoked" && atCas.r1 === "revoked", atCas);
      const lost = "error" in heldResult ? heldResult.error : undefined;
      check("T5f.3 the held reissue lost as a conflict", lost instanceof EpEnvelopeError && lost.code === "conflict", lost);
      check("T5f.4 at quiescence exactly one root row is active, the head's, and no older row survives", activeIds(root) === stamp && [r0, r1].every((id) => root.find((x) => x.credentialId === id)?.state === "revoked"), root.map((r) => r.state));
    } finally {
      release.resolve();
    }
  });

  await cell("T5g the mirror of T5f: the call staged second is the held one, stalled after its first older-row revoke; the call staged first wins", async () => {
    const { l, r0, r1 } = await widenedLife("rotfiveg");
    const freeReg = await registryWithOwnStores(), heldReg = await registryWithOwnStores();
    const freeAtRead = deferred(), freeGo = deferred(), reached = deferred(), release = deferred();
    let freeReads = 0, held = false;
    wrapGet(registryStores(freeReg).recordsKv, async (key, run) => {
      if (key === lifecycleHeadKey(OWNER, l.actor)) {
        freeReads += 1;
        if (freeReads === 2) { freeAtRead.resolve(); await freeGo.promise; }
      }
      return run();
    });
    const atCas: { r0?: string; r1?: string } = {};
    wrapUpdate(registryStores(freeReg).recordsKv, async (key, run) => {
      if (key === lifecycleHeadKey(OWNER, l.actor)) { atCas.r0 = await stateOf(l, r0); atCas.r1 = await stateOf(l, r1); }
      return run();
    });
    wrapUpdate(registryStores(heldReg).authKv, async (key, run) => {
      const seq = await run();
      if (!held && [r0, r1].some((id) => key === rootKey(l, id))) { held = true; reached.resolve(); await release.promise; }
      return seq;
    });
    try {
      const freeDone = settle(rotate(freeReg, args(l, r1, false)));
      await within(20000, freeAtRead.promise, "the free reissue's head read, after it staged its row");
      const heldDone = settle(rotate(heldReg, args(l, r1, false)));
      await within(20000, reached.promise, "the held reissue's first older-row revoke");
      const stalled = await rootRows(l);
      const staged = stalled.filter((r) => ![r0, r1].includes(r.credentialId));
      check("T5g.1 while the held call is stalled the older row reads revoked, the head's row active, and two rows staged after it, both active",
        stalled.find((r) => r.credentialId === r0)?.state === "revoked" && stalled.find((r) => r.credentialId === r1)?.state === "active" && staged.length === 2 && staged.every((r) => r.state === "active"), stalled.map((r) => [r.state, r.rev]));
      freeGo.resolve();
      const free = await within(20000, freeDone, "the free reissue's return");
      release.resolve();
      const heldResult = await within(20000, heldDone, "the held reissue's return");
      const root = await rootRows(l);
      const stamp = (await head(l)).mapping.currentCredentialId;
      check("T5g.2 the free reissue returned an id and the head names it", "id" in free && stamp === free.id, { stamp, free });
      check("T5g.3 at the free reissue's head CAS neither older row read active", atCas.r0 === "revoked" && atCas.r1 === "revoked", atCas);
      const lost = "error" in heldResult ? heldResult.error : undefined;
      check("T5g.4 the held reissue lost as a conflict", lost instanceof EpEnvelopeError && lost.code === "conflict", lost);
      check("T5g.5 at quiescence exactly one root row is active, the head's, and no older row survives", activeIds(root) === stamp && [r0, r1].every((id) => root.find((x) => x.credentialId === id)?.state === "revoked"), root.map((r) => r.state));
    } finally {
      freeGo.resolve();
      release.resolve();
    }
  });

  const chatRig = async (tag: string, registry: LifecycleRegistry = reg) => {
    const owner = deriveOwnerToken("s".repeat(32), `better-auth|human-chat-${tag}`);
    const parentUid = mintLifecycleUid();
    grantActor(dir, { owner, actor: "cli", scope: [], allowSubscribe: [">"], allowPublish: ["general"], lifecycleUid: parentUid });
    const chat = openChatSessionAuthority({
      space, dir, registry, managerInstance: "smoke", now: Date.now, log: quiet,
      retireLifecycle: async () => { throw new Error("no retirement in this cell"); },
      provisionFootprint: async () => {}, deprovisionFootprint: async () => {},
    });
    const holderProof = randomUUID();
    const req = (read: string[]) => ({ owner, holderHash: chatHolderHash(holderProof), read, post: ["general"], ttlSec: 600 });
    const exchangeRaw = (actor: string) => chat.exchange({ owner, actor, holderProof, idpExp: Math.floor(Date.now() / 1000) + 300, issuer });
    const exchange = (actor: string) => outcome(() => exchangeRaw(actor));
    const rotateParent = async (widening: boolean) => {
      const h = await readLifecycleHeadForOperation(reg, owner, "cli");
      if (h?.mapping.currentCredentialId === undefined) throw new Error("the parent head carries no stamp");
      return rotate(reg, { owner, actor: "cli", lifecycleUid: parentUid, from: h.mapping.currentCredentialId, widening });
    };
    return { owner, parentUid, holderProof, chat, req, exchange, exchangeRaw, rotateParent };
  };
  const setPluginState = (value: unknown) => jetstream(infra!.nc).publish(pluginChannelSpaceStateSubject(space), enc(JSON.stringify(value)));

  await cell("F the chat pin check reads the space's plugin channel state like the connect path", async () => {
    const rig = await chatRig("f");
    const stores = registryStores(reg);
    const holders = openChatAuthorityStore(stores.authKv, stores.jsm, space);
    const admitted = await rig.chat.admit(rig.req(["general"]));
    const holderHash = chatHolderHash(rig.holderProof);
    const exchangeError = async (): Promise<unknown> => rig.chat.exchange({ owner: rig.owner, actor: admitted.actor, holderProof: rig.holderProof, idpExp: Math.floor(Date.now() / 1000) + 300, issuer }).then(() => undefined, (e: unknown) => e);
    const snapshot = async (): Promise<string> => JSON.stringify({
      head: await readLifecycleHeadForOperation(reg, rig.owner, "cli"),
      parent: (await enumerateAgentFamily(reg, rig.parentUid)).map((r) => ({ key: r.key, row: r.row, revision: r.revision })),
      session: (await enumerateAgentFamily(reg, admitted.lifecycleUid)).map((r) => ({ key: r.key, row: r.row, revision: r.revision })),
      holder: await holders.readHolder(rig.owner, holderHash),
    });
    check("F1 with the space record absent the exchange returns a bearer", await exchangeError() === undefined);
    await setPluginState({ version: 1, epoch: 0, enabled: false });
    check("F2 with the record off the same exchange returns a bearer", await exchangeError() === undefined);
    const connectPath = await pluginChannelStateResolver(stores.jsm, space)(space);
    await setPluginState({ version: 1, epoch: 1, enabled: true });
    const before = await snapshot();
    const exchanged = await exchangeError();
    const connectState = await pluginChannelStateResolver(stores.jsm, space)(space);
    check("F3 with the record enabled the exchange and connect path accept the same routing state",
      exchanged === undefined && !connectPath.enabled && connectState.enabled, { exchanged, connectPath, connectState });
    check("F4 the exchange preserves head, credential rows and holder index", await snapshot() === before);
    await setPluginState({ version: 1, epoch: 2, enabled: false });
    check("F5 near miss: with the record off again the same exchange returns a bearer", await exchangeError() === undefined);
  });

  await cell("C a chat session across a parent rotation: narrowing ends it, widening keeps it, a retry converges, a plugin narrowing ends it", async () => {
    const narrow = await chatRig("n");
    const a = await narrow.chat.admit(narrow.req(["general"]));
    check("C1 control: the session exchanges before any rotation", await narrow.exchange(a.actor) === "returned");
    await narrow.rotateParent(false);
    const ended = await narrow.exchange(a.actor);
    check("C2 a narrowing rotation of the parent (superseded row revoked) ends the session", ended === "permission-denied", ended);
    const wide = await chatRig("w");
    const b = await wide.chat.admit(wide.req(["general"]));
    await wide.rotateParent(true);
    const kept = await wide.exchange(b.actor);
    check("C3 near miss, a pure widening rotation keeps the session", kept === "returned", kept);
    const again = await outcome(() => wide.chat.admit(wide.req(["general"])));
    check("C4 a same-holder retry after the widening rotation converges on the same session", again === "returned", again);
    const sameActor = await wide.chat.admit(wide.req(["general"])).then((r) => r.actor, () => undefined);
    check("C5 the retry names the admitted session", sameActor === b.actor, { sameActor, admitted: b.actor });
    const plugin = await chatRig("p");
    await setPluginState({ version: 1, epoch: 3, enabled: false });
    const c = await outcome(() => plugin.chat.admit(plugin.req(["ext.acme.ch"])));
    check("C6.1 with the state off the plugin route is admitted, as the parent's row carries it under the off rule", c === "returned", c);
    const routedActor = await plugin.chat.admit(plugin.req(["ext.acme.ch"])).then((r) => r.actor, () => undefined);
    await setPluginState({ version: 1, epoch: 4, enabled: true });
    await plugin.rotateParent(true);
    const refused = await failedWith(plugin.exchangeRaw(routedActor ?? ""));
    const connectState = await pluginChannelStateResolver(registryStores(reg).jsm, space)(space);
    check("C6.2 with the state enabled the exchange applies the isolated grant bound after a pure widening", refused instanceof EpEnvelopeError && refused.code === "permission-denied" && connectState.enabled, { refused: msgOf(refused) });
    await setPluginState({ version: 1, epoch: 5, enabled: false });
    const back = await plugin.exchange(routedActor ?? "");
    check("C6.3 near miss, the state off again: the same exchange returns", back === "returned", back);
    const parentRow = readChatParentRow(dir, plugin.owner);
    const lists = { read: ["ext.acme.ch"], post: ["general"] };
    const containment = (enabled: boolean) => { try { assertChatListsContained(parentRow, lists, enabled); return "contained"; } catch (e) { return codeOf(e); } };
    check("C6.4 the parent's real row carries the plugin route under the off rule and not under the enabled rule", containment(false) === "contained" && containment(true) === "permission-denied", { off: containment(false), on: containment(true) });
  });

  const rowNames = (): string[] => listChatSessionRowNames(dir, "", 1000);
  const chatSnapshot = async (rig: Awaited<ReturnType<typeof chatRig>>, holderHash: string): Promise<string> => {
    const { authKv: ak, jsm } = registryStores(reg);
    const holders = openChatAuthorityStore(ak, jsm, space);
    return JSON.stringify({
      quota: await holders.readQuota(rig.owner),
      holder: await holders.readHolder(rig.owner, holderHash),
      rows: rowNames(),
      parentHead: await readLifecycleHeadForOperation(reg, rig.owner, "cli"),
    });
  };

  await cell("T10 an enabled plugin channel state admits ordinary chat under the isolated grant bound", async () => {
    const rig = await chatRig("t10");
    const holders = openChatAuthorityStore(registryStores(reg).authKv, registryStores(reg).jsm, space);
    const admitted = await rig.chat.admit(rig.req(["general"]));
    const freshProof = randomUUID();
    const fresh = { ...rig.req(["general"]), holderHash: chatHolderHash(freshProof) };
    await setPluginState({ version: 1, epoch: 6, enabled: true });
    const before = await chatSnapshot(rig, fresh.holderHash);
    const freshAdmitted = await rig.chat.admit(fresh);
    check("T10.1 an enabled record admits a fresh ordinary-chat session under the isolated grant bound", typeof freshAdmitted.actor === "string" && freshAdmitted.actor.length > 0, freshAdmitted);
    check("T10.2 the fresh holder index is active at the admitted lifecycle", (await holders.readHolder(rig.owner, fresh.holderHash))?.value.lifecycleUid === freshAdmitted.lifecycleUid);
    check("T10.3 the admitted session changes the fresh-holder snapshot", await chatSnapshot(rig, fresh.holderHash) !== before);
    const retry = await failedWith(rig.chat.admit(rig.req(["general"])));
    check("T10.4 a same-holder retry on the active index returns under the enabled record", retry === undefined, { retry });
    const retryFresh = await rig.chat.admit(fresh);
    check("T10.5 a same-holder retry of the admitted session converges on its actor", retryFresh.actor === freshAdmitted.actor, { retry: retryFresh.actor, admitted: freshAdmitted.actor });
    await setPluginState({ version: 1, epoch: 7, enabled: false });
    const again = await rig.chat.admit(rig.req(["general"])).then((r) => r.actor, () => undefined);
    check("T10.6 near miss, the record off again: the same-holder retry returns the admitted session", again === admitted.actor, { again, admitted: admitted.actor });
  });

  await cell("T11 an interrupted admission resumes at a5 against the pin stored with its row: a narrowed parent refuses, a pure widening resumes", async () => {
    for (const mode of ["narrow", "wide"] as const) {
      const faulty = await registryWithOwnStores();
      let armed = true, holderUpdates = 0;
      wrapUpdate(registryStores(faulty).authKv, async (key, run) => {
        if (!armed || !key.startsWith("chatholder.")) return run();
        holderUpdates += 1;
        if (holderUpdates === 2) throw new Error("injected: the holder index update failed at a6");
        return run();
      });
      const rig = await chatRig(`t11${mode[0]}`, faulty);
      const holders = openChatAuthorityStore(registryStores(reg).authKv, registryStores(reg).jsm, space);
      const holderHash = chatHolderHash(rig.holderProof);
      const interrupted = await failedWith(rig.chat.admit(rig.req(["general"])));
      armed = false;
      const idx = await holders.readHolder(rig.owner, holderHash);
      const actor = idx?.value.actor ?? "";
      const pending = readChatSessionRow(dir, rig.owner, actor);
      check(`T11 ${mode}.1 the interrupted admission left a pending row and a reserved index`, interrupted instanceof Error && idx?.value.state === "reserved" && pending?.row.state === "pending", { interrupted: msgOf(interrupted), index: idx?.value.state, row: pending?.row.state });
      await rig.rotateParent(mode === "wide");
      const resumed = await outcome(() => rig.chat.admit(rig.req(["general"])));
      const after = await holders.readHolder(rig.owner, holderHash);
      const rowAfter = readChatSessionRow(dir, rig.owner, actor);
      if (mode === "narrow") {
        check("T11 narrow.2 the resume refuses against the stored pin whose root was revoked", resumed === "permission-denied", resumed);
        check("T11 narrow.3 the index and the row end retired, not active", after?.value.state === "retired" && rowAfter?.row.state === "retired", { index: after?.value.state, row: rowAfter?.row.state });
      } else {
        check("T11 wide.2 near miss, a pure widening keeps the stored pin's root active: the resume returns", resumed === "returned", resumed);
        check("T11 wide.3 near miss, the index and the row end active", after?.value.state === "active" && rowAfter?.row.state === "active", { index: after?.value.state, row: rowAfter?.row.state });
      }
    }
  });

  checkChatPinRotation(check);

  finishWithPackedResults();
} catch (e) {
  check("the smoke ran to its end", false, e instanceof Error ? (e.stack ?? e.message) : e);
  finishWithPackedResults();
} finally {
  await liveNc?.close().catch(() => {});
  await plane?.close().catch(() => {});
  await infra?.close().catch(() => {});
  await calloutNc?.close().catch(() => {});
  srv.kill();
  await awaitExit(srv);
  rmSync(tmp, { recursive: true, force: true });
  releaseBroker();
}
