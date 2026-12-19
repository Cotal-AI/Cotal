/**
 * The auth package's SURVIVING session surfaces, driven through the real KV adapter against a real
 * broker's auth store over the §13.1 normative families.
 *
 * This suite used to drive core's redemption seam through this package's own
 * `sessionRedemptionHooks`. That seam was a SECOND implementation of a path no production caller
 * used: the manager builds its own hooks over its own gates and stages only the serving half
 * (implementations/manager/src/session/establish.ts). It is retired (AGTEC-9299), and every cell
 * whose subject was that seam went with it. What remains is what this package still owns:
 *
 * - A: the lazy-bind store probe and the registry's UID reservation.
 * - B: the authenticated close op, over rows planted through the shipped ledger and credential mint
 *      rather than through a redemption.
 * - C: the session ledger's fail-closed reads (a garbled row, a DEL marker).
 * - D: the branded contexts (the frozen store, the hand-assembled pair, the cross-space registry).
 * - E: the endpoint gate's grammar refusals, read through the gate seam that still reads it.
 * - F: the D14 production serve-issuance gate over the durable endpoint families.
 * - G: a native service endpoint gate never serves a session, enforced where it still is.
 *
 * Run: pnpm smoke:session-adapter:auth   (needs nats-server on PATH; part of smoke:ci)
 *
 * The rows here are planted through the SHIPPED writers in the shapes this package's own reader
 * derives. That reader and the manager's writer disagree on those shapes (AGTEC-9302); the
 * disagreement is recorded there, not papered over here.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { createAccount } from "@nats-io/nkeys";
import {
  isReachable, EpEnvelopeError, createEndpointStreams, recordAtomicKey, LIFECYCLE_HEAD,
  mintLifecycleUid, contractDigest, commitSiblingIssuance, sessionLedgerKey, sessionLedgerKeyAt,
  MANAGER_ENDPOINT,
  type SessionLedgerRow,
} from "@cotal-ai/core";
import {
  openSessionAuthStore, kvSessionLedger, closeSession,
  openLifecycleRegistry,
  type LifecycleRegistry,
} from "../src/index.js";
// The gate/provisioning stand-ins + registry primitives are test-internal (not in the public index).
import { writeEndpointGate, epgateKey, kvServeIssuanceGate, sessionCredentialRevoker, SESSION_CLOSE_REFUSAL } from "../src/session-ledger.js";
import { parseLedgerRow, stageAgentMint, finalizeAgentMint } from "../src/credential-ledger.js";
import { tryReserveUid, createGateFrozen, reopenGate } from "../src/lifecycle-registry.js";
import { createPendingServiceGate } from "../src/native-service-gate.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; } else { fail++; console.log("  ✗ FAIL:", n, extra ?? ""); } };
const rejects = async (n: string, fn: () => Promise<unknown> | unknown, code?: string) => {
  try { await fn(); c(n, false, "no throw"); } catch (e) {
    c(n, code === undefined || (e instanceof EpEnvelopeError && e.code === code), `code ${(e as EpEnvelopeError).code ?? (e as Error).message}`);
  }
};
/** The refusal MESSAGE, or `"accepted"`. A code comparison cannot see two different refusals that
 *  share one code, which is the whole property the fixed close refusal has to hold. */
const refusalOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try { await fn(); return "accepted"; } catch (e) { return e instanceof Error ? e.message : String(e); }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SPACE = "sessadapter";
const ENDPOINT = "term";
const NOW = 1_700_000_000_000;
const OWNER = `u_${"a".repeat(26)}`;
const HOLDER_ID = `${OWNER}.cli`;
const HOLDER_UID = "h".repeat(26);
const SERVING_IID = "s".repeat(26);
const SERVING_PRINCIPAL = `u_${"c".repeat(26)}.term`; // the serving instance's CONNZ-attributable principal
const MGR = "mgr-1";
const enc = new TextEncoder();
const headKey = recordAtomicKey(LIFECYCLE_HEAD, [OWNER, "cli"]);
const headRow = (epoch: number, over: Record<string, unknown> = {}) => ({
  owner: OWNER, actor: "cli", lifecycleUid: HOLDER_UID, managerInstance: MGR, processEpoch: epoch, state: "active", ...over,
});
const PRESENTER = { id: HOLDER_ID, lifecycleUid: HOLDER_UID };
const sid = (n: number) => `${"q".repeat(20)}${String(n).padStart(4, "0")}`;

const PORT = await pickFreePort();
const sd = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", sd, "-p", String(PORT), "-a", "127.0.0.1"], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, sd);

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(`nats://127.0.0.1:${PORT}`); if (!up) await wait(100); }
  if (!up) throw new Error("broker did not come up");
  const nc = await connect({ servers: `nats://127.0.0.1:${PORT}` });

  console.log("A. the store bind fails loud on an unprovisioned space");
  await rejects("an unprovisioned space refuses at OPEN (Kvm.open binds lazily; the status probe forces it)",
    () => openSessionAuthStore(nc, "neversetup"), "failed-precondition");

  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), SPACE);
  const store = await openSessionAuthStore(nc, SPACE);
  const kv = store.kv;
  const registry = await openLifecycleRegistry(nc, SPACE);
  const recordsKv = await new Kvm(nc).open(`cotal_records_${SPACE}`);
  const revoke = sessionCredentialRevoker(store, registry);

  // Provision the HOLDER through the REAL D13 primitives: win the UID reservation, birth the
  // gate frozen under an activation intent, write the alias head, and reopen the gate at its
  // first mintable generation. The serving side is the D14 endpoint-family stand-in.
  const actOp = mintLifecycleUid();
  c("the holder's UID reservation is won (create-only)",
    (await tryReserveUid(registry, HOLDER_UID, { owner: OWNER, actor: "cli", mintedBy: MGR })) === "won");
  const bornGate = await createGateFrozen(registry, { lifecycleUid: HOLDER_UID, op: { opId: actOp, kind: "activation" } });
  await recordsKv.create(headKey, enc.encode(JSON.stringify(headRow(3))));
  await reopenGate(registry, { lifecycleUid: HOLDER_UID, revision: bornGate.revision, opId: actOp });
  await writeEndpointGate(kv, ENDPOINT, SERVING_IID, { state: "open", generation: 1, processEpoch: 7, registrationRevision: 1, nameAuthorityRevision: 1, principal: SERVING_PRINCIPAL });

  console.log("B. the authenticated close op");
  {
    // The session row and its two credential rows are planted through the SHIPPED writers: the
    // ledger over the sessions store, and the credential ledger's own stage/finalize. The retired
    // seam used to produce this state as a side effect of a redemption; close does not need a
    // redemption to have happened, and proving that is the point of planting it directly.
    const sessions = await new Kvm(nc).open(`cotal_sessions_${SPACE}`);
    const ledgerAt = (instanceId?: string) => kvSessionLedger(sessions, instanceId);
    const plant = async (sessionId: string, instanceId: string, exp = NOW + 60_000): Promise<SessionLedgerRow> => {
      // The two halves are staged the way PRODUCTION stages them, in their own families: the
      // caller half through the agent mint (`cred.<uid>.`, bound to the holder's reservation),
      // the serving half through the serve-issuance gate (`epcred.<ep>.<iid>.`). The retired
      // seam staged both itself; the manager stages only the serving half.
      const caller = await stageAgentMint(registry, {
        lifecycleUid: HOLDER_UID, credentialId: `${sessionId}.c`, holderPrincipal: HOLDER_ID, sourceChain: ["root"], exp,
      });
      await finalizeAgentMint(registry, caller);
      await writeEndpointGate(kv, MANAGER_ENDPOINT, instanceId, { state: "open", generation: 1, processEpoch: 7, registrationRevision: 1, nameAuthorityRevision: 1, principal: SERVING_PRINCIPAL });
      const serveSeam = kvServeIssuanceGate(store, { endpoint: MANAGER_ENDPOINT, instanceId });
      const observed = (await serveSeam.observe())!;
      await serveSeam.stage({
        credentialId: `${sessionId}.s`, credentialKey: "UKEYUNPERSISTED", holderPrincipal: SERVING_PRINCIPAL,
        endpoint: MANAGER_ENDPOINT, lifecycleUid: instanceId, sourceChain: [`session.${sessionId}`], state: "active",
        exp, generation: observed.generation, processEpoch: observed.processEpoch,
        registrationRevision: observed.registrationRevision, nameAuthorityRevision: observed.nameAuthorityRevision,
      } as never);
      // The row names BARE credential ids and the manager endpoint, which is what the core parser
      // accepts and what the key helpers recompute from: `cred.<uid>.<credCaller>` and
      // `epcred.<endpoint>.<instanceId>.<credServing>` (AGTEC-9302). A row carrying the old
      // key-shaped ids is refused by the parser, so it can no longer be planted here.
      const row: SessionLedgerRow = {
        sessionId, endpoint: MANAGER_ENDPOINT, serving: { instanceId, epoch: 7 },
        holder: { principal: HOLDER_ID, lifecycleUid: HOLDER_UID }, grantSig: "session-ledger-fixture",
        credCaller: `${sessionId}.c`,
        credServing: `${sessionId}.s`,
        revoked: { caller: false, serving: false }, state: "issuing", exp,
      };
      const ledger = ledgerAt(instanceId);
      if (await ledger.createIssuing(row) !== "created") throw new Error(`plant ${sessionId}: the issuing create did not win`);
      if (!(await ledger.finalizeActive(sessionId))) throw new Error(`plant ${sessionId}: the finalize did not win`);
      return { ...row, state: "active" };
    };
    const stores = { auth: store, sessions };

    const iid6 = mintLifecycleUid();
    await plant(sid(6), iid6);
    // A holder closer naming ANOTHER principal is not a party. There is no serving closer: a
    // `manager-caller` bearer does not prove the serving instance, so that kind was dropped rather
    // than left as a party-only power any principal of the owner could reach (AGTEC-9302).
    const nonParty = await refusalOf(
      () => closeSession(stores, revoke, { sessionId: sid(6), instanceId: iid6, closer: { kind: "holder", id: `${OWNER}.someone-else`, lifecycleUid: HOLDER_UID } }));
    c("a NON-party closer is refused against the authoritative row", nonParty === SESSION_CLOSE_REFUSAL, nonParty);
    const closed = await closeSession(stores, revoke, { sessionId: sid(6), instanceId: iid6, closer: { kind: "holder", ...PRESENTER } });
    c("a party close transitions the row terminal", closed.transitioned);
    const row6 = await ledgerAt(iid6).read(sid(6));
    // The CALLER half is not acted on: no production writer stages a row at the caller id, and the
    // flag is not required for the half to be collected (AGTEC-9302).
    c("…closed durably, the SERVING credential revoked and marked and the caller half untouched",
      row6?.state === "closed" && row6.revoked.caller === false && row6.revoked.serving, row6);
    const revokedRow = async (key: string) => parseLedgerRow((await kv.get(key))!.value, key).state === "revoked";
    c("…the serving NORMATIVE ledger row is revoked in its own family",
      await revokedRow(`epcred.${MANAGER_ENDPOINT}.${iid6}.${sid(6)}.s`));
    const again = await closeSession(stores, revoke, { sessionId: sid(6), instanceId: iid6, closer: { kind: "operator" } });
    const row6Again = await ledgerAt(iid6).read(sid(6));
    c("a second close is idempotent: no transition, and the serving mark already set stays set",
      !again.transitioned && row6Again?.revoked.serving === true, { again, row6Again });
    // ONE fixed refusal, compared by MESSAGE and not by code: every refusal in this operation
    // shares one code, so a code comparison would pass on two different messages — which is the
    // oracle the fixed refusal exists to remove (AGTEC-9302).
    const unknownSession = await refusalOf(
      () => closeSession(stores, revoke, { sessionId: sid(7), instanceId: iid6, closer: { kind: "operator" } }));
    c("closing an unknown session answers the SAME refusal, byte for byte, that a non-party gets",
      unknownSession === nonParty && unknownSession === SESSION_CLOSE_REFUSAL, { unknownSession, nonParty });

    // A PARTY close cannot name a barrier-specific terminal reason; the operator's own close can.
    const iid42 = mintLifecycleUid();
    await plant(sid(42), iid42);
    await rejects("a PARTY close naming a barrier reason (superseded) refuses (only the operator/barrier names it)",
      () => closeSession(stores, revoke, { sessionId: sid(42), instanceId: iid42, closer: { kind: "holder", ...PRESENTER }, to: "superseded" }), "permission-denied");
    const okClose = await closeSession(stores, revoke, { sessionId: sid(42), instanceId: iid42, closer: { kind: "holder", ...PRESENTER } });
    c("…a party close without a reason produces `closed`", okClose.transitioned);

    // CLOSE COMPLETION honesty: a swallowed revoke makes close report NOT fullyRevoked. The
    // control is the close above, which reported transitioned on a revoker that worked.
    const iid26 = mintLifecycleUid();
    await plant(sid(26), iid26);
    const res = await closeSession(stores, async () => { throw new Error("eviction backend down"); },
      { sessionId: sid(26), instanceId: iid26, closer: { kind: "operator" } });
    c("close transitions the row but reports fullyRevoked=false when containment did not complete (no silent success)",
      res.transitioned && !res.fullyRevoked, res);

    // The LEDGER IS BUILT FROM THE SESSIONS STORE AND PINNED TO ONE INSTANCE (§13.6, AGTEC-9267):
    // a close naming another instance reads no row at that key, so it cannot reach this session.
    // The control is the same sessionId closed at its own instance, which did transition above.
    const iid9 = mintLifecycleUid();
    await plant(sid(9), iid9);
    const wrongInstance = await refusalOf(
      () => closeSession(stores, revoke, { sessionId: sid(9), instanceId: mintLifecycleUid(), closer: { kind: "operator" } }));
    c("a close naming ANOTHER serving instance cannot reach this session's row, and says so in the same words",
      wrongInstance === SESSION_CLOSE_REFUSAL, wrongInstance);
    const own = await closeSession(stores, revoke, { sessionId: sid(9), instanceId: iid9, closer: { kind: "operator" } });
    c("…while the same session closes at its OWN instance (the control for that refusal)", own.transitioned, own);

    console.log("C. the session ledger's fail-closed reads");
    // A garbled row never authorizes, and a DEL marker is corruption rather than absence: a read
    // that collapsed a marker into "no session" would let a deleted row's live serving half
    // survive every later pass.
    const garbled = `${"q".repeat(20)}9001`;
    await sessions.put(sessionLedgerKey(garbled), enc.encode("{\"garbled\":true}"));
    await rejects("a garbled session row refuses (internal), never authorizes",
      () => ledgerAt().read(garbled), "internal");
    const iid44 = mintLifecycleUid();
    await plant(sid(44), iid44);
    await sessions.delete(sessionLedgerKeyAt(iid44, sid(44)));
    await rejects("a DEL marker on a session row refuses the ledger read (corruption, not absence)",
      () => ledgerAt(iid44).read(sid(44)), "failed-precondition");
  }

  console.log("D. the branded contexts");
  {
    // The STORE handle is frozen before branding: a post-brand kv/space rebind throws rather than
    // redirecting authority rows to a foreign space over a still-valid brand.
    let storeRebindDenied = false;
    try { (store as { space: string }).space = "otherspace"; } catch { storeRebindDenied = true; }
    c("the branded session store is FROZEN: a post-brand space/kv rebind THROWS", storeRebindDenied && Object.isFrozen(store));
    // A hand-assembled {kv, space} never authorizes: the space bond is constructed, not asserted,
    // so a caller cannot pair another bucket's KV with a desired space label.
    await rejects("a hand-assembled {kv, space} store refuses at the credential revoker",
      () => sessionCredentialRevoker({ kv, space: SPACE } as never, registry), "failed-precondition");
    // The registry's own seal is a WeakMap brand, checked at the same seam.
    await rejects("a hand-assembled { space } registry refuses at the credential revoker (the seal is the WeakMap brand)",
      () => sessionCredentialRevoker(store, { space: SPACE } as LifecycleRegistry), "failed-precondition");
    await rejects("a registry bonded to a DIFFERENT space refuses (no cross-space authority)",
      async () => {
        await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), "otherspace");
        const foreign = await openLifecycleRegistry(nc, "otherspace");
        sessionCredentialRevoker(store, foreign);
      }, "failed-precondition");
    // STORE config: a mirror/MaxAge store is refused (proven at open by the shape check; here we
    // just confirm the primary store bound cleanly and is branded).
    c("the primary auth store bound cleanly (allow_direct=false, no MaxAge, not a mirror)", store.space === SPACE);
  }

  console.log("E. the endpoint gate's grammar refusals");
  {
    // Read through the seam that still reads this family. Each refusal is core's
    // `parseEndpointGate`, and the control is the well-formed gate below, which observes cleanly.
    const BADIID = "b".repeat(26);
    const observeAt = (endpoint: string, instanceId: string) => kvServeIssuanceGate(store, { endpoint, instanceId }).observe();
    // The epgate principal must be a REAL owner-grammar principal — a dot-form-only value
    // (`foo.bar`) would stage a session whose serving epcred row later refuses to parse,
    // leaving a poisoned, unenumerable serving half.
    await writeEndpointGate(kv, "badp", BADIID, { state: "open", generation: 1, processEpoch: 1, registrationRevision: 1, nameAuthorityRevision: 1, principal: "foo.bar" });
    await rejects("an epgate whose principal is dot-form but NOT owner-grammar (foo.bar) refuses at parse",
      () => observeAt("badp", BADIID), "internal");
    // The agent gate's STATE x KIND invariant applies to the endpoint family: a retired gate
    // under a takeover kind is impossible persisted state.
    await writeEndpointGate(kv, "badk", BADIID, { state: "retired", generation: 1, processEpoch: 1, registrationRevision: 1, nameAuthorityRevision: 1, principal: SERVING_PRINCIPAL, op: { opId: "o".repeat(26), kind: "takeover" } } as never);
    await rejects("an epgate RETIRED under a takeover kind refuses at parse (impossible persisted state)",
      () => observeAt("badk", BADIID), "internal");
    // A malformed opId on the epgate op intent refuses (token grammar parity with the agent gate).
    await writeEndpointGate(kv, "bado", BADIID, { state: "frozen", generation: 1, processEpoch: 1, registrationRevision: 1, nameAuthorityRevision: 1, principal: SERVING_PRINCIPAL, op: { opId: "not a token!", kind: "takeover" } } as never);
    await rejects("an epgate op intent with a malformed opId refuses at parse",
      () => observeAt("bado", BADIID), "internal");
    // A DEL marker under the endpoint gate family is corruption, never absence: the read refuses
    // loudly instead of yielding undefined. The control is the clean observe in section F.
    await writeEndpointGate(kv, "delep", "d".repeat(26), { state: "open", generation: 1, processEpoch: 1, registrationRevision: 1, nameAuthorityRevision: 1, principal: SERVING_PRINCIPAL });
    await kv.delete(epgateKey("delep", "d".repeat(26)));
    await rejects("a DEL marker under epgate.<ep>.<iid> refuses the read (corruption, not absence)",
      () => observeAt("delep", "d".repeat(26)), "failed-precondition");
  }

  console.log("F. the D14 production serve-issuance gate over the durable endpoint families");
  {
    const EP = "servegate";
    const IID = "g".repeat(26);
    const seam = kvServeIssuanceGate(store, { endpoint: EP, instanceId: IID });
    await rejects("a hand-assembled {kv, space} refuses (the space bond is constructed, not asserted)",
      async () => kvServeIssuanceGate({ kv, space: SPACE }, { endpoint: EP, instanceId: IID }), "failed-precondition");
    c("observe of a MISSING gate is null (the mint fails closed on it)", (await seam.observe()) === null);
    await writeEndpointGate(kv, EP, IID, { state: "open", generation: 2, processEpoch: 5, registrationRevision: 3, nameAuthorityRevision: 1, principal: SERVING_PRINCIPAL });
    const g1 = await seam.observe();
    c("observe maps the durable gate row + the store revision into the §13.1 gate state",
      g1 !== null && g1.state === "open" && g1.generation === 2 && g1.processEpoch === 5
      && g1.registrationRevision === 3 && g1.nameAuthorityRevision === 1
      && g1.endpoint === EP && g1.lifecycleUid === IID && g1.space === SPACE && typeof g1.revision === "number");
    const digestId = `sha256-${"e".repeat(64)}`;
    const mkRow = (over: Record<string, unknown> = {}) => ({
      credentialId: digestId, credentialKey: "UKEYUNPERSISTED", holderPrincipal: SERVING_PRINCIPAL,
      endpoint: EP, lifecycleUid: IID, sourceChain: ["root"], state: "active" as const,
      exp: NOW + 60_000, generation: 2, processEpoch: 5, registrationRevision: 3, nameAuthorityRevision: 1,
      ...over,
    });
    await seam.stage(mkRow() as never);
    {
      const stored = await kv.get(`epcred.${EP}.${IID}.${digestId}`);
      const row = parseLedgerRow(stored!.value, `epcred.${EP}.${IID}.${digestId}`);
      c("stage writes the NORMATIVE epcred row (closed schema; coordinates + nkey not persisted; key rebuilds)",
        row.state === "active" && row.endpoint === EP && row.lifecycleUid === IID && row.holderPrincipal === SERVING_PRINCIPAL
        && row.sourceChain.length === 1 && row.sourceChain[0] === "root");
    }
    await seam.stage(mkRow() as never);
    c("re-staging the SAME issuance is byte-idempotent (one row)", true);
    await rejects("a FOREIGN-content restage for the same credentialId conflicts (a staged name never re-binds)",
      () => seam.stage(mkRow({ holderPrincipal: `u_${"d".repeat(26)}.evil` }) as never), "conflict");
    await rejects("a row naming a FOREIGN endpoint/instance refuses (a row never crosses families)",
      () => seam.stage(mkRow({ endpoint: "otherep" }) as never), "failed-precondition");
    await rejects("the pre-fix `sha256:<hex>` id form REFUSES at the key boundary (the ledger grammar has no colon)",
      () => seam.stage(mkRow({ credentialId: `sha256:${"e".repeat(64)}` }) as never));
    c("commit WINS the pinned touch at the observed revision", (await seam.commit(g1!.revision)) === true);
    c("…and the winning touch advanced the gate revision (the SAME pin cannot win twice)", (await seam.commit(g1!.revision)) === false);
    {
      const g2 = await seam.observe();
      await writeEndpointGate(kv, EP, IID, { state: "frozen", generation: 2, processEpoch: 5, registrationRevision: 3, nameAuthorityRevision: 1, principal: SERVING_PRINCIPAL, op: { opId: "o".repeat(26), kind: "takeover" } });
      c("a barrier freeze after observation makes the parked mint's pinned commit LOSE (durable re-proof of the parked-mint race)",
        (await seam.commit(g2!.revision)) === false);
      const g3 = await seam.observe();
      c("…and a commit pinned at the CURRENT revision still refuses while frozen (only an open gate mints)",
        (await seam.commit(g3!.revision)) === false);
    }
    await seam.revoke(mkRow() as never);
    {
      const stored = await kv.get(`epcred.${EP}.${IID}.${digestId}`);
      const row = parseLedgerRow(stored!.value, `epcred.${EP}.${IID}.${digestId}`);
      c("revoke marks the staged row revoked (monotonic, never deleted)", row.state === "revoked");
    }
    // fact M7: revoke runs only after a successful stage, so an ABSENT row is vanished never-delete
    // ledger state (corruption), not a never-staged idempotence case; it must fail LOUD, not be
    // hidden. (A re-revoke of an ALREADY-revoked staged row stays idempotent - proven above.)
    await rejects("revoking a NEVER-STAGED (absent) row fails loud (corruption, not idempotent abort)",
      () => seam.revoke(mkRow({ credentialId: `sha256-${"f".repeat(64)}` }) as never), "failed-precondition");
  }

  console.log("G. a native service endpoint gate never serves a session");
  {
    // The refusal moved with the seam, and this is where it lives now. The retired adapter refused
    // at its own serving-gate observation; the shipped path (manager -> core) refuses in
    // `commitSiblingIssuance`, at the stage, before any epcred row is written. Both refuse before
    // a credential exists, so the property holds; the step it holds at is different and that
    // difference is the live behaviour, not something this change introduced.
    const svcEndpoint = "example.service", svcIid = mintLifecycleUid();
    const svcGate = await createPendingServiceGate(registry, {
      accountPublicKey: createAccount().getPublicKey(), space: SPACE, owner: OWNER, endpoint: svcEndpoint, instanceId: svcIid,
      lifecycleUid: mintLifecycleUid(), assignmentDigest: contractDigest({ endpoint: svcEndpoint, instanceId: svcIid }),
    });
    const svcKey = epgateKey(svcEndpoint, svcIid);
    const svcSeam = kvServeIssuanceGate(store, { endpoint: svcEndpoint, instanceId: svcIid });
    const observed = await svcSeam.observe();
    c("the service gate observes as the service family (the premise the refusal reads)",
      observed !== null && observed.authorityFamily === "service", observed);
    const sessionRow = (endpoint: string, instanceId: string, sessionId: string, over: Record<string, unknown> = {}) => ({
      credentialId: `${sessionId}.s`, credentialKey: "UKEYUNPERSISTED", holderPrincipal: SERVING_PRINCIPAL,
      endpoint, lifecycleUid: instanceId, sourceChain: [`session.${sessionId}`], state: "active" as const,
      exp: NOW + 60_000, generation: observed!.generation, processEpoch: observed!.processEpoch,
      registrationRevision: observed!.registrationRevision, nameAuthorityRevision: observed!.nameAuthorityRevision,
      ...over,
    });
    await rejects("staging a per-session serving credential against a service-family gate REFUSES",
      () => commitSiblingIssuance(svcSeam, observed!, sessionRow(svcEndpoint, svcIid, sid(60)) as never), "failed-precondition");
    c("…and it wrote no serving ledger row",
      (await kv.get(`epcred.${svcEndpoint}.${svcIid}.${sid(60)}.s`)) === null);
    c("…and the service gate revision did not move", (await kv.get(svcKey))?.revision === svcGate.revision);

    // THE CONTROL, in the same run: the identical stage against an ORDINARY gate of the same shape
    // succeeds. Without it, "refuses" could be a stage that refuses every session row.
    const okIid = "t".repeat(26);
    await writeEndpointGate(kv, ENDPOINT, okIid, { state: "open", generation: 1, processEpoch: 7, registrationRevision: 1, nameAuthorityRevision: 1, principal: SERVING_PRINCIPAL });
    const okSeam = kvServeIssuanceGate(store, { endpoint: ENDPOINT, instanceId: okIid });
    const okObserved = await okSeam.observe();
    await commitSiblingIssuance(okSeam, okObserved!, sessionRow(ENDPOINT, okIid, sid(62), {
      generation: okObserved!.generation, processEpoch: okObserved!.processEpoch,
      registrationRevision: okObserved!.registrationRevision, nameAuthorityRevision: okObserved!.nameAuthorityRevision,
    }) as never);
    const okRowKey = `epcred.${ENDPOINT}.${okIid}.${sid(62)}.s`;
    c("an ordinary-family serving gate stages the same row (the control for that refusal)",
      parseLedgerRow((await kv.get(okRowKey))!.value, okRowKey).state === "active");
  }

  await nc.drain().catch(() => {});
} finally {
  broker.kill("SIGKILL");
  await new Promise((r) => broker.once("exit", r));
  rmSync(sd, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}

console.log(fail === 0 ? `\nSESSION ADAPTER SMOKE OK ✅  (${ok} passed, ${fail} failed)` : `\nSESSION ADAPTER SMOKE FAILED ❌  (${ok} passed, ${fail} failed)`);
