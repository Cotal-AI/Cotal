/**
 * R1 connect-arm DENY-NEW live smoke (SPEC 13.1) — proves the PRODUCTION composition end-to-end:
 * the auth service's authority plane ({@link openAuthAuthorityPlane}, exactly what the daemon
 * runs) boots on a VIRGIN space (store ensure + registry + supervised reader), the exchange arm
 * mints the incarnation's root credential RELEASE-LAST and stamps `act.credentialId`, and the
 * connect arm requires the LIVE `cred.` row through the leader-served, shape-proved reader:
 *
 *  - happy path: an exchanged-shape bearer (uid + stamped credid) CONNECTS; the ensure is
 *    idempotent (same credid on re-exchange);
 *  - claimless bearer (no `act.credentialId`) → DENIED (the hard cut; no grace, no skip);
 *  - never-issued credid → DENIED (absent row is deny, not a fallback);
 *  - minted-but-unstamped credid (the crash-pin window: row durable, head CAS never ran) →
 *    DENIED (root head equality is the belt over release-last);
 *  - REVOKED row → the NEXT connect is DENIED and the exchange arm REFUSES to re-mint
 *    (rotation is the barrier's job, never a re-mint);
 *  - same-alias re-grant at a NEW uid while the predecessor incarnation is live → the EXCHANGE
 *    refuses loudly naming the takeover gap (the R1 residual; no barrier-less head flip);
 *  - plane closed (reader down) → connects DENY (fail-closed, no file-only fallback).
 *
 * Run: pnpm smoke:deny-new:auth   (needs nats-server on PATH; local-only)
 */
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, NoRespondersError, PermissionViolationError, type NatsConnection, type ConnectionOptions } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { SignJWT } from "jose";
import {
  agentIdentityKey, contractDigest, createEndpointStreams, createSpaceAuth, isReachable, mintAgentUid, mintLifecycleUid, serverConfig, standaloneConnectOpts,
} from "@cotal-ai/core";
import {
  calloutPermissions, createCalloutAuth, createUserTokenIssuer, deriveOwnerToken, generateSigningKey,
  grantManagedActor, ledgerAclResolver, newActorToken, openAuthAuthorityPlane, startAuthCallout, USER_TOKEN_ALG,
} from "../src/index.js";
import { openLifecycleRegistry, registryStores } from "../src/lifecycle-registry.js";
import { credRowKey, finalizeAgentMint, markLedgerRowRevoked, stageAgentMint } from "../src/credential-ledger.js";
import { authorityWriterGrants, openAuthorityClient } from "../src/authority-client.js";
import { ROOT_CREDENTIAL_TTL_MS } from "../src/root-credential.js";
import { managedActorLedgerDir } from "../src/ledger.js";
import { bindAgentLinkIncarnation, commitAgentLinkAtRootMint, reserveAgentLinkJournal } from "../src/agent-link-authority.js";
import type { SigningKey } from "../src/issuer.js";
import { checkLinkedReaderSites, type LinkedReaderFixture } from "./linked-reader-sites.cells.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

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
let pass = 0, fail = 0, unreached = 0;
const check = (name: string, cond: boolean, extra?: unknown) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); } };
const notReached = (name: string, why: string) => { unreached++; console.log(`  - NOT REACHED: ${name} (${why})`); };
const calloutLines: string[] = [];
async function rejects(name: string, fn: () => Promise<unknown>, needle?: string) {
  try { await fn(); check(`${name} (expected rejection)`, false); }
  catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    check(needle && !msg.includes(needle) ? `${name} (wrong reason: ${msg})` : name, !needle || msg.includes(needle));
  }
}

const space = `denynew-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const tmp = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const dir = join(tmp, "state");
writeFileSync(join(tmp, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(tmp, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }] }));
const srv = spawn("nats-server", ["-c", join(tmp, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, tmp);

const ISS = "https://auth.cotal.test";
const OWNER = deriveOwnerToken("s".repeat(32), "better-auth|human-1");
const dataAccount = { pub: auth.account.pub, signingSeed: auth.account.signingSeed };
const quiet = () => {};

/** A user-mode connect attempt through the callout — the enforcement boundary under test. */
async function tryConnect(bearer: string): Promise<"connected" | "denied"> {
  try {
    const nc = await connect({ servers: SERVERS, reconnect: false, ...(standaloneConnectOpts({ bearer, sentinelCreds: callout.sentinelCreds, tls: false }) as Partial<ConnectionOptions>) });
    await nc.close();
    return "connected";
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    if (/authorization|authentication/i.test(msg)) return "denied";
    throw e;
  }
}

/** A managed actor whose lifecycle the plane activated and stamped, then reserved and bound to a new
 *  agent ID with the service's own custody, as an admission producer would leave it, and its link
 *  committed. */
async function linkedReaderFixture(issuer: ReturnType<typeof createUserTokenIssuer>, key: SigningKey): Promise<LinkedReaderFixture> {
  const actor = "linkedsite", lifecycleUid = mintLifecycleUid(), { actorToken, tokenHash } = newActorToken();
  grantManagedActor(dir, { custody: { kind: "foreground" }, owner: OWNER, actor, scope: [], allowSubscribe: ["general"], allowPublish: ["general"], tokenHash, lifecycleUid });
  const credentialId = await plane!.mintConnectCredential({ owner: OWNER, actor, lifecycleUid });
  const reg = await openLifecycleRegistry(streamsSetup!.nc, space);
  const link = { agentUid: mintAgentUid(), operationId: randomBytes(16).toString("hex") };
  const target = { space, agentUid: link.agentUid, operationId: link.operationId, owner: OWNER, actor, lifecycleUid };
  const authorization = { kind: "owner" as const, principalRef: "fixture-installation", requestDigest: contractDigest(target),
    proofDigest: contractDigest(["fixture-proof", link.operationId]) };
  const custody = { incarnation: mintLifecycleUid(), custodianId: "fixture-custodian", managerInstance: `auth-service:${space}`,
    originalDelegation: { kind: "independent" as const } };
  await reserveAgentLinkJournal(reg, { ...target, authorization, custody, expectedIdentityRevision: 0, linkSeq: 1 });
  await bindAgentLinkIncarnation(reg, target, authorization.proofDigest, custody);
  const linkHolds = await commitAgentLinkAtRootMint(reg, { owner: OWNER, actor, lifecycleUid }, Date.now()).then(() => true, () => false);
  const now = Math.floor(Date.now() / 1000);
  return {
    dir, links: plane!.links, space, owner: OWNER, actor, lifecycleUid, credentialId, actorToken, link, linkHolds, tryConnect,
    mintRoot: () => plane!.mintConnectCredential({ owner: OWNER, actor, lifecycleUid }),
    linkedBearer: (agentUid) => new SignJWT({ ver: 2, scope: [], act: { owner: OWNER, actor, scope: [], lifecycleUid, credentialId, agentUid } })
      .setProtectedHeader({ alg: USER_TOKEN_ALG, kid: key.kid }).setSubject(OWNER).setIssuer(issuer.issuer).setAudience(space)
      .setIssuedAt(now).setNotBefore(now).setExpirationTime(now + 300).sign(key.privateKey),
    calloutLog: () => calloutLines.splice(0),
    faultIdentity: async (agentUid) => { await registryStores(reg).authKv.delete(agentIdentityKey(agentUid)); },
  };
}

let plane: Awaited<ReturnType<typeof openAuthAuthorityPlane>> | undefined;
let calloutNc: NatsConnection | undefined;
let smokeWriter: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
let streamsSetup: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
let liveNc: NatsConnection | undefined;
try {
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);

  // The plane's own boot only ensures the AUTHORITY stores; the CONTRACT store (`EPC_<space>`,
  // created by `createEndpointStreams`) is created by production space setup (`up`'s
  // `postStart`) before the plane opens. This fixture stands in for that setup step.
  streamsSetup = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:smoke-streams:${space}`, grants: (id) => (void id, { publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: quiet });
  await createEndpointStreams(await jetstreamManager(streamsSetup.nc), new Kvm(streamsSetup.nc), space);

  // ---- the authority plane boots on a VIRGIN space (ensure + registry + proved reader) ----
  plane = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: quiet });
  check("the authority plane boots on a virgin space (stores ensured, reader shape-proved)", true);
  // SEQUENTIAL re-boot (close first): a CONCURRENT second plane now correctly REFUSES under the
  // §13.13 plane claim (plane-claim.smoke.ts proves that face); what this asserts is that a
  // RESTART verifies the existing stores instead of failing the re-create, over the released row.
  await plane.close();
  plane = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: quiet });
  check("a re-boot verifies the existing stores instead of failing the re-create (create-or-verify), over the released plane claim", true);

  // ---- the file grant + the exchange arm's root-credential ensure ----
  const uid1 = mintLifecycleUid();
  grantManagedActor(dir, { custody: { kind: "foreground" }, owner: OWNER, actor: "worker", scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: uid1 });
  const credid1 = await plane.mintConnectCredential({ owner: OWNER, actor: "worker", lifecycleUid: uid1 });
  check("first exchange mints the incarnation's root credential", typeof credid1 === "string" && credid1.length > 0, credid1);
  check("the ensure is idempotent (a re-exchange stamps the SAME credential)", (await plane.mintConnectCredential({ owner: OWNER, actor: "worker", lifecycleUid: uid1 })) === credid1);

  // ---- the callout, composed EXACTLY as the daemon composes it ----
  const key = await generateSigningKey();
  const issuer = createUserTokenIssuer({ issuer: ISS, key });
  let beforeRecordIssuance: (() => void) | undefined;
  calloutNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  startAuthCallout(calloutNc as never, {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount,
    space,
    token: { key: issuer.localKeySet(), issuer: ISS },
    recordIssuance: (issuance) => {
      beforeRecordIssuance?.();
      return plane!.recordIssuance(issuance);
    },
    authorizeActor: plane.authorizeConnect,
    links: plane.links,
    permissionsFor: calloutPermissions(ledgerAclResolver(dir, plane.links)),
    log: (line) => { calloutLines.push(line); },
  });
  await calloutNc.flush();

  const bearer1 = await issuer.issue({ owner: OWNER, space, actor: "worker", scope: ["spawn"], lifecycleUid: uid1, credentialId: credid1 });
  check("HAPPY: a bearer carrying the stamped credential CONNECTS", (await tryConnect(bearer1)) === "connected");

  const agentUid = `ag_${"b".repeat(26)}`;
  const now = Math.floor(Date.now() / 1000);
  const linkedBearer = await new SignJWT({
    ver: 2, scope: ["spawn"],
    act: { owner: OWNER, actor: "worker", scope: ["spawn"], lifecycleUid: uid1, credentialId: credid1, agentUid },
  }).setProtectedHeader({ alg: USER_TOKEN_ALG, kid: key.kid })
    .setSubject(OWNER).setIssuer(ISS).setAudience(space).setIssuedAt(now).setNotBefore(now)
    .setExpirationTime(now + 60).sign(key.privateKey);
  check("a linked bearer cannot use an unlinked grant", (await tryConnect(linkedBearer)) === "denied");

  const workerFile = join(managedActorLedgerDir(dir), `${OWNER}.worker.json`);
  const unlinkedBytes = readFileSync(workerFile);
  const linkedBytes = JSON.stringify({
    ...JSON.parse(unlinkedBytes.toString("utf8")), ver: 2, agentUid, linkOperationId: "c".repeat(32),
  });
  try {
    writeFileSync(workerFile, linkedBytes);
    check("a legacy bearer cannot use a linked grant", (await tryConnect(bearer1)) === "denied");
    check("a matching linked bearer and grant cannot connect without a verified link", (await tryConnect(linkedBearer)) === "denied");
    writeFileSync(workerFile, unlinkedBytes);
    let reachedRelease = false;
    beforeRecordIssuance = () => {
      reachedRelease = true;
      writeFileSync(workerFile, linkedBytes);
    };
    check("a grant that becomes linked before release denies the legacy bearer",
      (await tryConnect(bearer1)) === "denied" && reachedRelease);
  } finally {
    beforeRecordIssuance = undefined;
    writeFileSync(workerFile, unlinkedBytes);
  }
  check("restoring the unlinked fixture keeps the original bearer usable", (await tryConnect(bearer1)) === "connected");

  // Keep one LIVE connection open before revocation to test the same-connection bearer-TTL boundary:
  liveNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ bearer: bearer1, sentinelCreds: callout.sentinelCreds, tls: false }), maxReconnectAttempts: 0 });

  // POST-SUCCESSFUL-HEAD crash re-export (incarnation-wide root, ratified): after the head's
  // current-root CAS succeeded (and the bearer bytes possibly released), a crash + re-exchange
  // re-stamps the SAME id and it connects — that id IS the incarnation's live root, nothing loose
  // to revoke. This is the ratified model, distinct from a per-exchange fresh-id design.
  const reExchanged = await plane.mintConnectCredential({ owner: OWNER, actor: "worker", lifecycleUid: uid1 });
  check("POST-HEAD CRASH: re-exchange re-stamps the SAME incarnation root id", reExchanged === credid1, reExchanged);
  check("POST-HEAD CRASH: a bearer minted from the re-stamped id CONNECTS (re-export is by design)",
    (await tryConnect(await issuer.issue({ owner: OWNER, space, actor: "worker", scope: [], lifecycleUid: uid1, credentialId: reExchanged }))) === "connected");

  const claimless = await issuer.issue({ owner: OWNER, space, actor: "worker", scope: [], lifecycleUid: uid1 });
  check("CLAIMLESS: a bearer without act.credentialId is DENIED (the hard cut)", (await tryConnect(claimless)) === "denied");

  const ghost = await issuer.issue({ owner: OWNER, space, actor: "worker", scope: [], lifecycleUid: uid1, credentialId: "0".repeat(26) });
  check("ABSENT ROW: a never-issued credential id is DENIED", (await tryConnect(ghost)) === "denied");

  // ---- the crash-pin window: a minted-but-unstamped root credid (row durable, no head CAS) ----
  smokeWriter = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:smoke-writer:${space}`, grants: (id) => authorityWriterGrants(space, id), log: quiet });
  const reg = await openLifecycleRegistry(smokeWriter.nc, space);
  const credid2 = mintLifecycleUid();
  await finalizeAgentMint(reg, await stageAgentMint(reg, { lifecycleUid: uid1, credentialId: credid2, holderPrincipal: `${OWNER}.worker`, sourceChain: ["root"], exp: Date.now() + ROOT_CREDENTIAL_TTL_MS }));
  const unstamped = await issuer.issue({ owner: OWNER, space, actor: "worker", scope: [], lifecycleUid: uid1, credentialId: credid2 });
  check("UNSTAMPED/SUPERSEDED ROOT: an active row the head never stamped is DENIED (head equality)", (await tryConnect(unstamped)) === "denied");

  // ---- revocation bites the NEXT connect, and the exchange refuses to re-mint ----
  await markLedgerRowRevoked(registryStores(reg).authKv, credRowKey(uid1, credid1));
  check("REVOKED: the same previously-connecting bearer is DENIED on its next connect", (await tryConnect(bearer1)) === "denied");
  await rejects("a revoked root refuses the exchange (rotation is the barrier's job, never a re-mint)",
    () => plane!.mintConnectCredential({ owner: OWNER, actor: "worker", lifecycleUid: uid1 }), "barrier");

  // ---- live pre-revoke read within TTL on same connection remains permitted ----
  const ownGoalResultSubj = `cotal.${space}.ep.one.manager.goal-result.${OWNER}.worker.${uid1}.${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  let ownErr: unknown;
  try {
    await liveNc.request(ownGoalResultSubj, new Uint8Array(0), { timeout: 1000 });
  } catch (e) {
    ownErr = e instanceof NoRespondersError ? e : (e as Error).cause;
  }
  check("live pre-revoke read within TTL remains permitted",
    ownErr instanceof NoRespondersError && ownErr.subject === ownGoalResultSubj,
    ownErr);

  // ---- foreign UID request subject broker-denied (capturing native policy event) ----
  const foreignUid = mintLifecycleUid();
  const foreignGoalResultSubj = `cotal.${space}.ep.one.manager.goal-result.${OWNER}.worker.${foreignUid}.${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  let foreignErr: unknown;
  try {
    await liveNc.request(foreignGoalResultSubj, new Uint8Array(0), { timeout: 1000 });
  } catch (e) {
    foreignErr = e instanceof PermissionViolationError ? e : (e as Error).cause;
  }
  check("foreign UID request subject broker-denied",
    foreignErr instanceof PermissionViolationError && foreignErr.operation === "publish" && foreignErr.subject === foreignGoalResultSubj,
    foreignErr);

  // ---- the R1 takeover gap: a same-alias re-grant at a NEW uid refuses the exchange loudly ----
  const uid2 = mintLifecycleUid();
  grantManagedActor(dir, { custody: { kind: "foreground" }, owner: OWNER, actor: "worker", scope: [], allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: uid2 });
  await rejects("UID TRANSITION: re-granting a live alias refuses the exchange naming the takeover barrier",
    () => plane!.mintConnectCredential({ owner: OWNER, actor: "worker", lifecycleUid: uid2 }), "takeover");

  // ---- the three linked-reader sites, on a managed actor and lifecycle of their own ----
  await checkLinkedReaderSites(await linkedReaderFixture(issuer, key), check, notReached);

  // ---- reader down => deny (fail-closed; no file-only fallback) ----
  const uidB = mintLifecycleUid();
  grantManagedActor(dir, { custody: { kind: "foreground" }, owner: OWNER, actor: "backup", scope: [], allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: uidB });
  const credidB = await plane.mintConnectCredential({ owner: OWNER, actor: "backup", lifecycleUid: uidB });
  const bearerB = await issuer.issue({ owner: OWNER, space, actor: "backup", scope: [], lifecycleUid: uidB, credentialId: credidB });
  check("control: the fresh actor's bearer CONNECTS while the plane is up", (await tryConnect(bearerB)) === "connected");
  await plane.close();
  check("READER DOWN: the same valid bearer is DENIED once the plane is closed (fail-closed)", (await tryConnect(bearerB)) === "denied");
  plane = undefined;

  console.log(`\nDENY-NEW SMOKE ${fail === 0 && unreached === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed, ${unreached} not reached)`);
  if (fail || unreached) process.exitCode = 1;
} catch (e) {
  fail++;
  console.error("  ✗ smoke crashed:", e instanceof Error ? (e.stack ?? e.message) : e);
  process.exitCode = 1;
} finally {
  await liveNc?.close().catch(() => {});
  await plane?.close().catch(() => {});
  await smokeWriter?.close().catch(() => {});
  await streamsSetup?.close().catch(() => {});
  await calloutNc?.close().catch(() => {});
  srv.kill();
  await awaitExit(srv);
  rmSync(tmp, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}
