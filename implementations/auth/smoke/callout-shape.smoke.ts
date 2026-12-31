/**
 * Callout request authentication and response expiry. A REAL broker checks the expiry on the
 * signed authorization response itself.
 *
 * Drives the handler with a fake connection + hand-built sealed requests and asserts respond() is
 * NEVER called for: missing seal header, undecryptable payload, signed server_id.xkey != sealing
 * key (anti-reseal), issuer != server_id.id (in-account forgery), non-server issuer. A well-formed
 * request DOES reach a response (control). Also asserts xkey-mandatory startup.
 * Run: pnpm smoke:callout-shape
 */
import { Algorithms, decode, encode } from "@nats-io/jwt";
import assert from "node:assert/strict";
import { SignJWT, generateKeyPair } from "jose";
import { createAccount, createCurve, createServer, createUser } from "@nats-io/nkeys";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  actorLedgerDir, CALLOUT_TIMEOUT_REASON, calloutPermissions, createCalloutAuth, grantActor, grantManagedActor, ledgerAclResolver,
  ledgerAuthorizeConnect, ledgerRowFilename, managedActorLedgerDir, newActorToken, NO_AGENT_LINKS, startAuthCallout, USER_TOKEN_VER,
  type StartAuthCalloutOpts,
} from "../src/index.js";
import { chatAwareAclResolver, chatHolderHash } from "../src/chat-session-authority.js";
import { createPendingChatSessionRow } from "../src/chat-session-row.js";
import { createSpaceAuth } from "@cotal-ai/core";
import { calloutLimits, type CalloutAuth } from "../src/callout.js";
import { IssuanceFenced } from "../src/release-policy.js";
import { createUserTokenIssuer, generateSigningKey } from "../src/issuer.js";
import { loadCalloutAuth } from "../src/store.js";
import { brokerRejectsExpiredAnswer } from "./_callout-response-deadline.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { provisionServiceCallout } from "./_policy-release-service.js";
import { withWorld, type ReleaseWorld } from "./_policy-release-world.js";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`); }
};
const enc = (s: string) => new TextEncoder().encode(s);

const auth = await createSpaceAuth("shape");
const callout = await createCalloutAuth({ space: "shape", operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const calloutXkeyPub = callout.xkey.pub;

// A well-formed server: its signing key + curve key. `serverId`/`serverXkey` are what a real
// nats-server would present.
const serverKp = createServer();
const serverId = serverKp.getPublicKey();
const serverCurve = createCurve();
const serverXkey = serverCurve.getPublicKey();

/** Build a sealed callout request. Overrides let each case bend exactly one property. */
async function sealedRequest(opts: { signer?: ReturnType<typeof createServer>; serverIdInClaim?: string; xkeyInClaim?: string; sealWith?: string; token?: string; name?: string; clientId?: number } = {}) {
  const userNkey = createUser().getPublicKey();
  const claim = {
    aud: opts.sealWith ?? calloutXkeyPub,
    sub: "nats_user_auth_request",
    nats: {
      user_nkey: userNkey,
      server_id: { name: "n", host: "127.0.0.1", id: opts.serverIdInClaim ?? serverId, xkey: opts.xkeyInClaim ?? serverXkey },
      connect_opts: { auth_token: opts.token ?? "irrelevant.for.shape", name: opts.name ?? userNkey },
      client_info: { id: opts.clientId ?? 1 },
      type: "authorization_request",
      version: 2,
    },
  } as never;
  const jwt = await encode(Algorithms.v2, claim, opts.signer ?? serverKp);
  return serverCurve.seal(enc(jwt), opts.sealWith ?? calloutXkeyPub);
}

interface FakeMsg {
  data: Uint8Array;
  headers?: { get(k: string): string | undefined };
  responded: boolean;
  respond(d: Uint8Array): void;
}
function msg(data: Uint8Array, xkeyHeader?: string): FakeMsg {
  return {
    data,
    headers: xkeyHeader === undefined ? undefined : { get: (k) => (k === "Nats-Server-Xkey" ? xkeyHeader : undefined) },
    responded: false,
    respond(_d: Uint8Array) { this.responded = true; },
  };
}

async function run(cases: FakeMsg[]) {
  const conn = {
    // eslint-disable-next-line require-yield
    async *subscribe() {
      for (const m of cases) yield m;
    },
  };
  await startAuthCallout(conn as never, {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    space: "shape",
    token: { key: {} as never, issuer: "https://auth.test" },
    recordIssuance: async () => {},
    authorizeActor: () => {},
    permissionsFor: () => ({}),
    log: () => {},
  }).done;
}

// ---- startup: xkey mandatory ----
let threw = false;
try {
  startAuthCallout({ subscribe: async function* () {} } as never, {
    xkeySeed: "",
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    space: "shape",
    token: { key: {} as never, issuer: "i" },
    recordIssuance: async () => {},
    authorizeActor: () => {},
    permissionsFor: () => ({}),
  });
} catch { threw = true; }
check("startup refuses an empty xkey seed", threw);

// ---- the NO-RESPONSE shape violations ----
const noHeader = msg(await sealedRequest(), undefined);
const undecryptable = msg(enc("not a sealed payload"), serverXkey);
const xkeyMismatch = msg(await sealedRequest({ xkeyInClaim: createCurve().getPublicKey() }), serverXkey);
const forgedIssuer = msg(await sealedRequest({ signer: createServer(), serverIdInClaim: serverId }), serverXkey); // signed by a DIFFERENT server key, claims the real server id
const nonServerIssuer = (async () => {
  const acct = createAccount();
  // issuer === server_id.id but it's an A-key, not an N-server key
  return msg(await sealedRequest({ signer: acct as never, serverIdInClaim: acct.getPublicKey() }), serverXkey);
})();

const cases = [noHeader, undecryptable, xkeyMismatch, forgedIssuer, await nonServerIssuer];
await run(cases);
check("missing seal header → no response", !noHeader.responded);
check("undecryptable payload → no response", !undecryptable.responded);
check("signed server_id.xkey != sealing key → no response (anti-reseal)", !xkeyMismatch.responded);
check("issuer != server_id.id → no response (in-account forgery guard)", !forgedIssuer.responded);
check("non-server (N…) issuer → no response", !(await nonServerIssuer).responded);

// ---- control: a well-formed request DOES get a response (a signed deny, since the bearer is junk) ----
const wellFormed = msg(await sealedRequest(), serverXkey);
await run([wellFormed]);
check("well-formed request reaches a response (control — proves the drops are the guards, not a dead handler)", wellFormed.responded);

// Bound asynchronous hooks and drain already admitted work when the subscription ends.
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const owner = `u_${"a".repeat(26)}`;
const now = Math.floor(Date.now() / 1000);
const token = await new SignJWT({ scope: [], ver: USER_TOKEN_VER, act: { owner, actor: "bounded" } })
  .setProtectedHeader({ alg: "EdDSA" }).setSubject(owner).setAudience("shape").setIssuer("https://auth.test")
  .setIssuedAt(now).setNotBefore(now).setExpirationTime(now + 300).sign(privateKey);
const options: StartAuthCalloutOpts = {
  xkeySeed: callout.xkey.seed,
  authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
  dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
  space: "shape", token: { key: publicKey, issuer: "https://auth.test" },
  expectedServerIds: [serverId], recordIssuance: async () => {}, authorizeActor: () => {},
  permissionsFor: () => ({ pub: { deny: [">"] }, sub: { deny: [">"] } }), log: () => {},
};
const boundedMessages = await Promise.all(Array.from({ length: 40 }, async () => msg(await sealedRequest({ token }), serverXkey)));
const firstRelease = deferred(), tailRelease = deferred(), atCapacity = deferred(), atTail = deferred();
let active = 0, peak = 0, entered = 0, yielded = 0, settled = false;
const bounded = startAuthCallout({ async *subscribe() {
  for (const message of boundedMessages) { yielded++; yield message; }
} }, {
  ...options,
  async authorizeActor() {
    const index = ++entered;
    active++;
    peak = Math.max(peak, active);
    if (index === 32) atCapacity.resolve();
    if (index === 40) atTail.resolve();
    try { await (index <= 32 ? firstRelease.promise : tailRelease.promise); }
    finally { active--; }
  },
});
void bounded.done.then(() => { settled = true; }, () => { settled = true; });
try {
  await Promise.race([atCapacity.promise, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("callout capacity was not reached")), 5000))]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  check("at most 32 authorization hooks run together while every request is read on arrival", entered === 32 && peak === 32 && yielded === 40);
  firstRelease.resolve();
  await Promise.race([atTail.promise, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("callout tail was not reached")), 5000))]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  check("done waits for admitted hooks after the input iterator ends", !settled && entered === 40 && active === 8);
} finally {
  firstRelease.resolve();
  tailRelease.resolve();
}
await bounded.done;
check("all admitted responses complete without exceeding the bound", boundedMessages.every((message) => message.responded) && peak === 32 && active === 0);

// A worker can fail after the input iterator ended; that failure still rejects done.
const failureRelease = deferred(), failureEntered = deferred();
const failure = new Error("fixture logger failed");
const failed = startAuthCallout({ async *subscribe() { yield msg(await sealedRequest({ token }), serverXkey); } }, {
  ...options,
  async authorizeActor() {
    failureEntered.resolve();
    await failureRelease.promise;
    throw new Error("fixture authorizer refused");
  },
  log() { throw failure; },
});
const failureResult = failed.done.then(() => undefined, (error: unknown) => error);
await failureEntered.promise;
await new Promise<void>((resolve) => setImmediate(resolve));
failureRelease.resolve();
check("a worker failure during the final drain is not reported as success", await failureResult === failure);

// ---- limits ----
const badLimits = [{ authTimeoutMs: 499 }, { authTimeoutMs: 1500.5 }, { maxInFlight: 0 }, { slowMs: 0 }];
check("startup refuses out-of-range callout limits", badLimits.every((limits) => {
  try { startAuthCallout({ subscribe: async function* () {} }, { ...options, limits }); return false; } catch { return true; }
}));

// ---- deadlines: a signed timeout denial at the deadline, and at once when admission sheds ----
interface Tracked {
  data: Uint8Array;
  headers: { get(k: string): string | undefined };
  answers: number;
  sentAt?: number;
  answeredAt?: number;
  reply?: Uint8Array;
  respond(d: Uint8Array): void;
}
const tracked = async (actor: string): Promise<Tracked> => {
  const t = Math.floor(Date.now() / 1000);
  const bearer = await new SignJWT({ scope: [], ver: USER_TOKEN_VER, act: { owner, actor } })
    .setProtectedHeader({ alg: "EdDSA" }).setSubject(owner).setAudience("shape").setIssuer("https://auth.test")
    .setIssuedAt(t).setNotBefore(t).setExpirationTime(t + 300).sign(privateKey);
  const m: Tracked = {
    data: await sealedRequest({ token: bearer }),
    headers: { get: (k) => (k === "Nats-Server-Xkey" ? serverXkey : undefined) },
    answers: 0,
    respond(d) { m.answers++; m.answeredAt ??= performance.now(); m.reply ??= d; },
  };
  return m;
};
const replyOf = (m: Tracked) => {
  const opened = m.reply && serverCurve.open(m.reply, calloutXkeyPub);
  return opened ? (decode(new TextDecoder().decode(opened)) as { nats: { jwt?: string; error?: string } }).nats : undefined;
};

type SignedAnswer = { exp?: number; nats: { jwt?: string; error?: string } };

function signedOf(m: Tracked, recipient = calloutXkeyPub): SignedAnswer {
  const opened = m.reply && serverCurve.open(m.reply, recipient);
  assert(opened);
  return decode(new TextDecoder().decode(opened)) as SignedAnswer;
}

function replyDeadline(m: Tracked, sent: [number, number], deadline?: number, recipient?: string): SignedAnswer {
  assert.equal(m.answers, 1);
  const answer = signedOf(m, recipient);
  if (deadline === undefined) assert(!Object.hasOwn(answer, "exp"));
  else assert(typeof answer.exp === "number" && answer.exp >= Math.ceil((sent[0] + deadline) / 1000)
    && answer.exp <= Math.ceil((sent[1] + deadline) / 1000));
  return answer;
}

async function signedOrdinaryAnswers(responseDeadlineMs?: number) {
  const cases = await Promise.all(["mint", "refusal", "fence"].map(tracked));
  const arrival: [number, number][] = [];
  await startAuthCallout({ async *subscribe() {
    for (const [index, msg] of cases.entries()) {
      const before = Date.now();
      yield msg;
      arrival[index] = [before, Date.now()];
    }
  } }, { ...options, limits: { responseDeadlineMs }, authorizeActor(t) {
    if (t.act.actor === "refusal") throw new Error("fixture refusal");
    if (t.act.actor === "fence") throw new IssuanceFenced();
  } }).done;
  const [mint, refusal, fence] = cases.map((m, i) => replyDeadline(m, arrival[i]!, responseDeadlineMs));
  assert(mint?.nats.jwt);
  assert.equal(refusal?.nats.error, "fixture refusal");
  assert.equal(fence?.nats.error, "FENCED retry-after 2s: An access change is in progress.");
}

async function signedOverloadAnswers(responseDeadlineMs?: number) {
  const [held, queued, shed] = await Promise.all(["timeout_deadline", "queued_deadline", "shed_deadline"].map(tracked));
  const entered = deferred(), release = deferred(), arrival: [number, number][] = [];
  const logs: string[] = [];
  const worker = startAuthCallout({ async *subscribe() {
    const first = Date.now(); yield held; arrival[0] = [first, Date.now()];
    await entered.promise;
    yield queued;
    await sleep(350);
    const last = Date.now(); yield shed; arrival[1] = [last, Date.now()];
  } }, { ...options, limits: { authTimeoutMs: 850, maxInFlight: 1, responseDeadlineMs }, async authorizeActor(t) {
    if (t.act.actor === "timeout_deadline") { entered.resolve(); await release.promise; }
  }, log: line => logs.push(line) });
  try {
    for (let i = 0; i < 200 && !(held.answers && shed.answers); i++) await sleep(10);
  } finally { release.resolve(); await worker.done; }
  assert.equal(replyDeadline(held, arrival[0]!, responseDeadlineMs).nats.error, CALLOUT_TIMEOUT_REASON);
  assert.equal(replyDeadline(shed, arrival[1]!, responseDeadlineMs).nats.error, CALLOUT_TIMEOUT_REASON);
  assert.equal(logs.filter(line => line.includes("outcome=timeout") && line.includes("actor=timeout_deadline")).length, 1);
  assert.equal(logs.filter(line => line.includes("outcome=shed")).length, 1);
}

async function signedServiceAnswer(world: ReleaseWorld, material: CalloutAuth, deadline?: number) {
  const { witness, authority, dataAccount } = await provisionServiceCallout(world, owner);
  const issuer = createUserTokenIssuer({ issuer: "policy-service-deadline", key: await generateSigningKey() });
  const bearer = await issuer.issueServiceAccess({ witness, expiresAt: Math.floor(Date.now() / 1000) + 45 });
  const m = await tracked("service_deadline");
  m.data = await sealedRequest({ token: bearer, sealWith: material.xkey.pub, name: "deadline_fixture", clientId: 91 });
  let arrived: [number, number] = [0, 0];
  await startAuthCallout({ async *subscribe() { const before = Date.now(); yield m; arrived = [before, Date.now()]; } }, {
    ...options, space: world.account.space, xkeySeed: material.xkey.seed, dataAccount,
    authAccount: { pub: material.account.pub, signingSeed: material.account.signingSeed },
    token: { key: issuer.localKeySet(), issuer: issuer.issuer }, serviceAuthority: authority, limits: { responseDeadlineMs: deadline },
  }).done;
  assert(replyDeadline(m, arrived, deadline, material.xkey.pub).nats.jwt);
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const deadlineLog: string[] = [];
const heldRelease = deferred(), heldEntered = deferred();
let heldRecorded = false, heldMinted = false;
const warm = await tracked("warm"), held = await tracked("held");
const queued = await tracked("queued"), queuedNext = await tracked("queued_next"), shed = await tracked("shed");
// One request at a time with a 1050 ms budget. While the held request keeps the slot, two requests
// arriving together both queue; one arriving after the oldest has waited past 525 ms is shed.
const deadlines = startAuthCallout({ async *subscribe() {
  yield warm;
  while (!warm.answers) await sleep(5);
  yield held;
  await heldEntered.promise;
  queued.sentAt = performance.now();
  yield queued;
  queuedNext.sentAt = performance.now();
  yield queuedNext;
  await sleep(650);
  shed.sentAt = performance.now();
  yield shed;
} }, {
  ...options,
  limits: { authTimeoutMs: 1300, maxInFlight: 1 },
  async authorizeActor(t) {
    if (t.act.actor === "held") { heldEntered.resolve(); await heldRelease.promise; }
  },
  recordIssuance: async ({ token }) => { if (token.act.actor === "held") heldRecorded = true; },
  onMint: (info) => { if (info.principal.endsWith(".held")) heldMinted = true; },
  log: (line) => deadlineLog.push(line),
});
try {
  for (let i = 0; i < 500 && !(held.answers && queued.answers && queuedNext.answers && shed.answers); i++) await sleep(10);
} finally { heldRelease.resolve(); }
await deadlines.done;
const lineOf = (actor: string) => deadlineLog.filter((line) => line.includes(`actor=${actor} `));
check("admission refuses at once, with the signed timeout denial, while the oldest queued request has waited past half the budget",
  shed.answers === 1 && shed.answeredAt! - shed.sentAt! < 300 && replyOf(shed)?.error === CALLOUT_TIMEOUT_REASON &&
  deadlineLog.some((line) => /^auth callout: level=warn outcome=shed .* waited_ms=\d+ ahead=3$/.test(line) && Number(/waited_ms=(\d+)/.exec(line)![1]) > 525));
check("requests still waiting for a slot at their deadline get the signed timeout denial, however many queue together",
  [queued, queuedNext].every((m) => m.answers === 1 && m.answeredAt! - m.sentAt! >= 1000 && replyOf(m)?.error === CALLOUT_TIMEOUT_REASON) &&
  deadlineLog.filter((line) => /^auth callout: level=warn outcome=timeout .* at=queue$/.test(line)).length === 2);
check("a request whose ledger hook outlives the deadline gets the timeout denial and its work stops there",
  held.answers === 1 && replyOf(held)?.error === CALLOUT_TIMEOUT_REASON && !heldRecorded && !heldMinted &&
  lineOf("held").length === 1 && /^auth callout: level=warn outcome=timeout .* at=ledger$/.test(lineOf("held")[0]));
check("each answered request writes one callout line",
  replyOf(warm)?.jwt !== undefined && lineOf("warm").length === 1 &&
  deadlineLog.filter((line) => line.startsWith("auth callout: level=")).length === 5);

// ---- a linked bearer (version 2, act.agentUid) and the callout's own link check ----
// `links` is optional on the options: absent, the callout refuses any linked bearer as it always
// has; present, it admits one only when the reader names that exact agent ID. A reader that throws
// refuses. Each cell reads the signed reply and the callout's own line, never only "something answered".
const linkedAgentUid = `ag_${"l".repeat(26)}`;
const linkedLifecycle = "a".repeat(26);
const linkedRequest = async (actor: string) => {
  const t = Math.floor(Date.now() / 1000);
  const bearer = await new SignJWT({ scope: [], ver: 2, act: { owner, actor, scope: [], lifecycleUid: linkedLifecycle, agentUid: linkedAgentUid } })
    .setProtectedHeader({ alg: "EdDSA" }).setSubject(owner).setAudience("shape").setIssuer("https://auth.test")
    .setIssuedAt(t).setNotBefore(t).setExpirationTime(t + 300).sign(privateKey);
  const m: Tracked = {
    data: await sealedRequest({ token: bearer }),
    headers: { get: (k) => (k === "Nats-Server-Xkey" ? serverXkey : undefined) },
    answers: 0,
    respond(d) { m.answers++; m.reply ??= d; },
  };
  return m;
};
type LinkReaderOption = NonNullable<StartAuthCalloutOpts["links"]>;
const linkedRun = async (actor: string, links: LinkReaderOption | undefined) => {
  const m = await linkedRequest(actor);
  const lines: string[] = [];
  let authorized = false;
  await startAuthCallout({ async *subscribe() { yield m; } }, {
    ...options,
    ...(links === undefined ? {} : { links }),
    authorizeActor: () => { authorized = true; },
    permissionsFor: () => ({ pub: { deny: [">"] }, sub: { deny: [">"] } }),
    log: (line) => lines.push(line),
  }).done;
  const denied = lines.filter((line) => line.includes("outcome=denied"));
  return {
    minted: replyOf(m)?.jwt !== undefined, authorized,
    /** The error claim of the sealed reply the broker receives. */
    replyError: replyOf(m)?.error,
    refusedAtLink: denied.some((line) => line.includes("permanent agent link")),
    deniedFor: (reason: string) => denied.some((line) => line.includes(reason)),
  };
};
const refusal = (r: Awaited<ReturnType<typeof linkedRun>>) => ({ minted: r.minted, refusedAtLink: r.refusedAtLink, reachedAuthorizeActor: r.authorized });

const withoutLinks = await linkedRun("nolinks", undefined);
check("linked bearer, callout without a link reader: refused at the callout's own link check, before any hook",
  !withoutLinks.minted && withoutLinks.refusedAtLink && !withoutLinks.authorized);
const matching = await linkedRun("matching", { linkedAgent: async () => ({ agentUid: linkedAgentUid, linkSeq: 1 }) });
check("linked bearer, callout with a link reader naming that agent ID: admitted to the ledger hook and minted",
  matching.minted && matching.authorized && !matching.refusedAtLink);
if (!(matching.minted && matching.authorized)) console.log("    ", JSON.stringify(refusal(matching)));
const asked = { other: false, absent: false, thrown: false };
const READER_FAULT = "fixture link store unreadable";
const other = await linkedRun("other", { linkedAgent: async () => { asked.other = true; return { agentUid: `ag_${"o".repeat(26)}`, linkSeq: 1 }; } });
const absent = await linkedRun("absent", { linkedAgent: async () => { asked.absent = true; return undefined; } });
const thrown = await linkedRun("thrown", { linkedAgent: async () => { asked.thrown = true; throw new Error(READER_FAULT); } });
check("linked bearer, callout with a link reader naming another agent ID, none, or failing: refused, nothing minted",
  [other, absent, thrown].every((r) => !r.minted && !r.authorized));
// Fails only once the callout asks the reader in each case: today it refuses before any reader exists.
check("linked bearer, callout with a link reader: the reader is what decides each refusal", asked.other && asked.absent && asked.thrown);
if (!(asked.other && asked.absent && asked.thrown)) console.log("    ", JSON.stringify({ asked }));
// Fails if a failing reader is refused for any reason but its own error: the throw itself must refuse.
check("linked bearer, callout with a failing link reader: refused by the reader's own error",
  !thrown.minted && thrown.deniedFor(READER_FAULT));
// The sealed reply leaves the auth service and the broker logs it, so a reader failure is told there in
// one fixed sentence. Fails if the reply carries any part of the reader's own error text.
const LINK_UNREADABLE = "agent link could not be read";
// The fixture's words the fixed sentence does not share ("link" is in both).
const leaked = ["fixture", "store", "unreadable"].filter((word) => (thrown.replyError ?? "").includes(word));
check("linked bearer, callout with a failing link reader: the sealed reply says only that the agent link could not be read",
  thrown.replyError === LINK_UNREADABLE && leaked.length === 0);
if (thrown.replyError !== LINK_UNREADABLE) console.log("    ", JSON.stringify({ fixedSentence: thrown.replyError === LINK_UNREADABLE, leakedWords: leaked.length }));

// ---- a refusal's sealed reply leaves the auth service, so it names no file of the ledger ----
// The connect authorization reads the actor's grant file; a damaged file must refuse without its path
// riding the reply. The callout's own line may name it.
{
  const scratch = mkdtempSync(join(tmpdir(), "cotal-callout-reply-"));
  try {
    grantActor(scratch, { owner, actor: "damaged", scope: [], allowSubscribe: [], allowPublish: [] });
    const row = join(actorLedgerDir(scratch), ledgerRowFilename(owner, "damaged"));
    writeFileSync(row, "{ not json");
    const t = Math.floor(Date.now() / 1000);
    const bearer = await new SignJWT({ scope: [], ver: USER_TOKEN_VER, act: { owner, actor: "damaged" } })
      .setProtectedHeader({ alg: "EdDSA" }).setSubject(owner).setAudience("shape").setIssuer("https://auth.test")
      .setIssuedAt(t).setNotBefore(t).setExpirationTime(t + 300).sign(privateKey);
    const m: Tracked = {
      data: await sealedRequest({ token: bearer }),
      headers: { get: (k) => (k === "Nats-Server-Xkey" ? serverXkey : undefined) },
      answers: 0,
      respond(d) { m.answers++; m.reply ??= d; },
    };
    const lines: string[] = [];
    await startAuthCallout({ async *subscribe() { yield m; } }, {
      ...options, authorizeActor: ledgerAuthorizeConnect(scratch, NO_AGENT_LINKS), log: (line) => { lines.push(line); },
    }).done;
    const reply = replyOf(m);
    check("a damaged grant file is refused", reply?.jwt === undefined && typeof reply?.error === "string");
    // Fails if the reply carries the scratch folder or the row's file name in any form.
    const named = [scratch, ledgerRowFilename(owner, "damaged"), "cotal-callout-reply-"].filter((part) => (reply?.error ?? "").includes(part));
    check("a damaged grant file's sealed reply names no part of the ledger's path", named.length === 0);
    check("a damaged grant file's sealed reply says only that the actor grant could not be read", reply?.error === "actor grant could not be read");
    check("a damaged grant file's refusal keeps its row's path in the callout's own line",
      lines.some((line) => line.includes("outcome=denied") && line.includes(row)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
// A refusal that is not a read failure keeps its own sentence.
{
  const scratch = mkdtempSync(join(tmpdir(), "cotal-callout-ungranted-"));
  try {
    const t = Math.floor(Date.now() / 1000);
    const bearer = await new SignJWT({ scope: [], ver: USER_TOKEN_VER, act: { owner, actor: "ungranted" } })
      .setProtectedHeader({ alg: "EdDSA" }).setSubject(owner).setAudience("shape").setIssuer("https://auth.test")
      .setIssuedAt(t).setNotBefore(t).setExpirationTime(t + 300).sign(privateKey);
    const m: Tracked = {
      data: await sealedRequest({ token: bearer }),
      headers: { get: (k) => (k === "Nats-Server-Xkey" ? serverXkey : undefined) },
      answers: 0,
      respond(d) { m.answers++; m.reply ??= d; },
    };
    await startAuthCallout({ async *subscribe() { yield m; } }, {
      ...options, authorizeActor: ledgerAuthorizeConnect(scratch, NO_AGENT_LINKS), log: () => {},
    }).done;
    check("a connect with no grant is refused with its own sentence",
      replyOf(m)?.error === 'actor "ungranted" is not (or no longer) granted for this owner');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
// The chat arm reads its own row at the mint; a damaged chat-session file refuses the same way.
{
  const scratch = mkdtempSync(join(tmpdir(), "cotal-callout-chat-"));
  try {
    const actor = `chat_${"c".repeat(26)}`;
    const file = `${owner}.${actor}.json`;
    mkdirSync(join(scratch, "chat-sessions"), { mode: 0o700 });
    writeFileSync(join(scratch, "chat-sessions", file), "{ not json", { mode: 0o600 });
    const t = Math.floor(Date.now() / 1000);
    const bearer = await new SignJWT({ scope: [], ver: USER_TOKEN_VER, act: { owner, actor, scope: [], lifecycleUid: "l".repeat(26) } })
      .setProtectedHeader({ alg: "EdDSA" }).setSubject(owner).setAudience("shape").setIssuer("https://auth.test")
      .setIssuedAt(t).setNotBefore(t).setExpirationTime(t + 300).sign(privateKey);
    const m: Tracked = {
      data: await sealedRequest({ token: bearer }),
      headers: { get: (k) => (k === "Nats-Server-Xkey" ? serverXkey : undefined) },
      answers: 0,
      respond(d) { m.answers++; m.reply ??= d; },
    };
    await startAuthCallout({ async *subscribe() { yield m; } }, {
      ...options, log: () => {},
      permissionsFor: calloutPermissions(chatAwareAclResolver(scratch, ledgerAclResolver(scratch, NO_AGENT_LINKS))),
    }).done;
    const reply = replyOf(m);
    check("a damaged chat-session file is refused", reply?.jwt === undefined && typeof reply?.error === "string");
    const named = [scratch, file, "cotal-callout-chat-"].filter((part) => (reply?.error ?? "").includes(part));
    check("a damaged chat-session file's sealed reply names no part of the ledger's path", named.length === 0);
    check("a damaged chat-session file's sealed reply says only that the actor grant could not be read", reply?.error === "actor grant could not be read");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// A file whose content names another principal than its path contradicts its own store: the reply
// carries the read failure's sentence, and the callout's own line keeps the cause.
const refusedOnce = async (act: Record<string, unknown>, opts: Partial<StartAuthCalloutOpts>) => {
  const t = Math.floor(Date.now() / 1000);
  const bearer = await new SignJWT({ scope: [], ver: USER_TOKEN_VER, act: { owner, ...act } })
    .setProtectedHeader({ alg: "EdDSA" }).setSubject(owner).setAudience("shape").setIssuer("https://auth.test")
    .setIssuedAt(t).setNotBefore(t).setExpirationTime(t + 300).sign(privateKey);
  const m: Tracked = {
    data: await sealedRequest({ token: bearer }),
    headers: { get: (k) => (k === "Nats-Server-Xkey" ? serverXkey : undefined) },
    answers: 0,
    respond(d) { m.answers++; m.reply ??= d; },
  };
  const lines: string[] = [];
  await startAuthCallout({ async *subscribe() { yield m; } }, { ...options, ...opts, log: (line) => { lines.push(line); } }).done;
  return { error: replyOf(m)?.error, lines };
};
{
  const scratch = mkdtempSync(join(tmpdir(), "cotal-callout-renamed-"));
  try {
    grantActor(scratch, { owner, actor: "named", scope: [], allowSubscribe: [], allowPublish: [] });
    const named = join(actorLedgerDir(scratch), ledgerRowFilename(owner, "named"));
    const renamed = join(actorLedgerDir(scratch), ledgerRowFilename(owner, "renamed"));
    writeFileSync(renamed, readFileSync(named));
    const { error, lines } = await refusedOnce({ actor: "renamed" }, { authorizeActor: ledgerAuthorizeConnect(scratch, NO_AGENT_LINKS) });
    check("a grant file naming another principal answers only that the actor grant could not be read", error === "actor grant could not be read");
    check("a grant file naming another principal keeps its path in the callout's own line",
      lines.some((line) => line.includes("outcome=denied") && line.includes(renamed)));
    check("a grant file naming another principal: the reply names no part of its path",
      ![scratch, "cotal-callout-renamed-", ledgerRowFilename(owner, "renamed")].some((part) => (error ?? "").includes(part)));
    check("a grant file naming another principal: the reply names no principal from the file's content",
      !(error ?? "").includes(`${owner}.named`) && !/\bnamed\b/.test(error ?? ""));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
{
  const scratch = mkdtempSync(join(tmpdir(), "cotal-callout-renamed-chat-"));
  try {
    const lifecycleUid = "l".repeat(26), actor = `chat_${"d".repeat(26)}`, writtenAs = `chat_${"e".repeat(26)}`;
    createPendingChatSessionRow(scratch, {
      owner, actor: writtenAs, lifecycleUid, holderHash: chatHolderHash("holder-proof"), allowSubscribe: ["general"], allowPublish: ["general"],
      scope: [], admittedAt: 1_700_000_000_000, expiresAt: 1_700_000_060_000, state: "pending",
      parentPin: { actor: "cli", lifecycleUid: "d".repeat(26), headRevision: 3, rowDigest: "e".repeat(64) },
    });
    const renamed = join(scratch, "chat-sessions", `${owner}.${actor}.json`);
    writeFileSync(renamed, readFileSync(join(scratch, "chat-sessions", `${owner}.${writtenAs}.json`)), { mode: 0o600 });
    const { error, lines } = await refusedOnce({ actor, scope: [], lifecycleUid }, {
      permissionsFor: calloutPermissions(chatAwareAclResolver(scratch, ledgerAclResolver(scratch, NO_AGENT_LINKS))),
    });
    check("a chat-session file naming another principal answers only that the actor grant could not be read", error === "actor grant could not be read");
    check("a chat-session file naming another principal keeps its path in the callout's own line",
      lines.some((line) => line.includes("outcome=denied") && line.includes(renamed)));
    check("a chat-session file naming another principal: the reply names no part of its path",
      ![scratch, "cotal-callout-renamed-chat-", "chat-sessions", `${owner}.${actor}.json`].some((part) => (error ?? "").includes(part)));
    check("a chat-session file naming another principal: the reply names no principal from the file's content",
      !(error ?? "").includes(writtenAs));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
// A principal granted in two row spaces at once is a store that contradicts itself as well.
{
  const scratch = mkdtempSync(join(tmpdir(), "cotal-callout-twice-")), spare = mkdtempSync(join(tmpdir(), "cotal-callout-twice-"));
  try {
    const file = ledgerRowFilename(owner, "twice");
    grantActor(scratch, { owner, actor: "twice", scope: [], allowSubscribe: [], allowPublish: [] });
    grantManagedActor(spare, { custody: { kind: "foreground" }, owner, actor: "twice", scope: [], allowSubscribe: [], allowPublish: [],
      tokenHash: newActorToken().tokenHash, lifecycleUid: "m".repeat(26) });
    mkdirSync(managedActorLedgerDir(scratch), { recursive: true, mode: 0o700 });
    writeFileSync(join(managedActorLedgerDir(scratch), file), readFileSync(join(managedActorLedgerDir(spare), file)), { mode: 0o600 });
    const { error } = await refusedOnce({ actor: "twice" }, { authorizeActor: ledgerAuthorizeConnect(scratch, NO_AGENT_LINKS) });
    check("a grant in both row spaces answers only that the actor grant could not be read", error === "actor grant could not be read");
    check("a grant in both row spaces: the reply names no part of either path",
      ![scratch, "cotal-callout-twice-", file].some((part) => (error ?? "").includes(part)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(spare, { recursive: true, force: true });
  }
}
{
  const scratch = mkdtempSync(join(tmpdir(), "cotal-callout-alias-"));
  try {
    const actor = `chat_${"f".repeat(26)}`;
    grantActor(scratch, { owner, actor, scope: [], allowSubscribe: [], allowPublish: [] });
    createPendingChatSessionRow(scratch, {
      owner, actor, lifecycleUid: "l".repeat(26), holderHash: chatHolderHash("holder-proof"), allowSubscribe: ["general"], allowPublish: ["general"],
      scope: [], admittedAt: 1_700_000_000_000, expiresAt: 1_700_000_060_000, state: "pending",
      parentPin: { actor: "cli", lifecycleUid: "d".repeat(26), headRevision: 3, rowDigest: "e".repeat(64) },
    });
    const { error } = await refusedOnce({ actor }, { authorizeActor: ledgerAuthorizeConnect(scratch, NO_AGENT_LINKS) });
    check("a chat alias that also has a grant answers only that the actor grant could not be read", error === "actor grant could not be read");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

await signedOrdinaryAnswers();
await signedOrdinaryAnswers(3_000);
check("mint, refusal and fence sign arrival-based expiry only when configured", true);
await signedOverloadAnswers();
await signedOverloadAnswers(3_000);
check("timeout and shed sign arrival-based expiry only when configured", true);
assert.throws(() => calloutLimits({ authTimeoutMs: 1_000, responseDeadlineMs: 999 }), /responseDeadlineMs.*authTimeoutMs/);
assert.equal(calloutLimits({ authTimeoutMs: 1_000, responseDeadlineMs: 1_000 }).responseDeadlineMs, 1_000);
check("the response deadline cannot precede auth timeout", true);
const broker = await startHostedAuthFixture("callout-deadline", 3);
try {
  for (const [index, limit] of [undefined, 3_000].entries()) await withWorld(async world => {
    const material = await loadCalloutAuth(world.account.store, world.account.space);
    assert(material);
    await signedServiceAnswer(world, material, limit);
  }, { inject: false })(broker, broker.accounts[index]!);
  check("native service answers sign arrival-based expiry only when configured", true);
  await brokerRejectsExpiredAnswer(broker, broker.accounts[2]!);
  check("NATS rejects an expired signed answer and accepts its fresh control", true);
} finally { await broker.close(); }
const count = pass + fail;
console.log(`\ncallout-shape smoke: ${pass} passed, ${fail} failed`);
if (count !== 46) console.error(`callout-shape cell count: ran ${count}, expected 46`);
process.exit(fail > 0 || count !== 46 ? 1 : 0);
