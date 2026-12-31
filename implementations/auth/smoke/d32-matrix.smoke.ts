/**
 * The D32 MATRIX AUDIT GATE (SPEC 13.9, broker-free): every grant builder's emitted rows are
 * pinned against a literal reviewed fixture, and the matrix's NORMATIVE GREP TESTS run over the
 * aggregate plus the minted untrusted profiles — so a future row addition or broadening FAILS
 * THE BUILD until the fixture is consciously updated (the "generated grants match the reviewed
 * matrix" gate, P1 acceptance).
 *
 * The grep tests transcribed from 13.9: (1) no UNTRUSTED profile (agent/observer/admin, plus
 * the caller/serve row sets) holds any CONSUMER.CREATE / MSG.NEXT / DIRECT.GET / STREAM.MSG.GET
 * on a control-surface resource; (2) every consumer-name token is a LITERAL, NO exceptions,
 * and the AUTHORITY-stream (`KV_cotal_auth_<space>`, `KV_cotal_records_<space>`) consumer
 * surface is EXACTLY: the two SEALED scanner profiles (the sole DYNAMIC-ENUMERATION creates,
 * each pinned to its one literal name with its CREATE filter confined; sites 1-3,
 * nats-server#8274, the auth path's former name-wildcard enumeration family is GONE) plus the
 * provisioner's pre-created full-tail records-READER durables (CREATE+DELETE only, the 13.9
 * provisioning row); (3) the complete STREAM.MSG.GET holder set
 * is exactly the enumerated trusted list; (4) every Direct-Get tail is fully qualified except
 * the auth path's records pair (reads feeding revision-pinned CASes, named in its builder doc);
 * (5) cross-principal namespace disjointness (the canonicalizer's dec/quar/bind families never
 * overlap the commit principal's five fact families; per-kind record writers stay disjoint).
 *
 * KNOWN RECORDED GAPS (not failures): the CANONICALIZER principal holds neither of the two
 * authorities SPEC gives it — the `epf.<e>.dec.>`/`.quar.>` fact publish (SPEC §13.4: the
 * canonicalizer publishes the decision or quarantine fact and terminally acks only after it
 * durably exists) nor the leader-served `STREAM.MSG.GET.EPF_<space>` of the row titled
 * "Canonicalizer CAS-winner + terminal read" (SPEC §13.9, which it needs to read the winning fact
 * on redelivery). Its builders emit its EPJ consumer rows plus the EPW work publish, and the
 * holder-set fixture below asserts that absence POSITIVELY by listing `canonicalizer:EPW_<space>`
 * and no `canonicalizer:EPF_<space>`. That is correct today — no production path mints a
 * canonicalizer principal at all — and it is recorded HERE rather than left to be inferred from a
 * fixture, because an exact-list expectation reads as complete whether or not anyone checked. Its
 * rows land with the canonicalizer's first real minting call site, never before: a grant reviewed
 * against a fixture is graded by the fixture's author.
 *
 * Also: the record-writer and timer-writer PRINCIPAL profiles are
 * not yet composed in production (their daemons are post-D14 wiring), so the writer-table's
 * records/EPT currency-read rows (`STREAM.MSG.GET` for the processEpoch / generation-deadline
 * fences) have no emitting builder yet; when those daemons land, their rows join the fixture
 * AND the holder-set test below must be consciously extended.
 */
import { createHash } from "node:crypto";
import {
  canonicalizerGrants, canonicalizerWorkGrants, effectsBindGrants, recordWriterGrants, timerWriterGrants,
  poolOwnerBindGrants, provisionerConsumerGrants, admissionMediatorGrants, retirementCleanerGrants, goalWriterGrants,
  commitPrincipalGrants, contractPublisherGrants, activatorGrants, epCallerGrantRows, epServeGrantRows,
  RECORD_KINDS, epwStreamName, epjStreamName, eptReqStreamName, epfStreamName,
  poolConsumerConfig, canonConsumerConfig, effectsConsumerConfig, timerWriterConsumerConfig,
  recordReaderConfig, recordsKvStreamName, readerBindGrants,
  AUTHORITY_KIND_DEFS, callerReadableRecordKind,
  createSpaceAuth, mintCreds, newIdentity, permissionsFor, DEV_OWNER, mintLifecycleUid,
  runDriverGrants, runMediatorGrants, runDriverCaller, runOperatorGrants,
  type EpCapability,
} from "@cotal-ai/core";
import { authorityWriterGrants, authorityBarrierGrants, barrierExecutorSettlementGrants, calloutReplicaGrants, environmentManagerAdmissionIndexGrants, environmentManagerAdmissionWriterGrants, remoteManagerIssuerGrants, serviceCalloutWriterGrants } from "../src/authority-client.js";
import { retirementExecutorClientGrants } from "../src/retirement-cleaner.js";
import { drainApplierGrants, drainCancellerGrants, drainReconcilerGrants } from "../src/drain-repair.js";
import { authAdminListenerGrants } from "../src/auth-admin.js";
import { authConnectReaderGrants } from "../src/connect-reader.js";
import { authorityScannerGrants } from "../src/ledger-scanner.js";
import { recordsScannerGrants } from "../src/records-scanner.js";

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; console.log(`  ✓ ${n}`); } else { fail++; console.log("  ✗ FAIL:", n, extra ?? ""); } };

const S = "d32m", EP = "manager", EPJ = "jobsrv", CONN = "ibxconn0123456789";
const SC_SID = "sessfixture0123456789ab"; // P2 item 6: a fixed session id for the session-caller fixture row
const SL_IID = "sessledgerinstance00000000"; // P2 item 6: the serving instance the ledger fixture row is pinned to
const UID = "u".repeat(26);
const cap: EpCapability = { endpoint: EP, command: "spawn", target: { mode: "owner", tOwner: "u_abc" }, journal: true };

// C6 (critic + fact): cross-principal disjointness needs a real NATS-pattern INTERSECTION, not
// exact string equality (a broadened `epf.<e>.goal.>` SUBSUMES a narrower `…goal.*.*.*.*.bind`
// while never string-equalling it) nor a substring deny (an open ancestor `epf.<e>.>` covers
// `.dec.`/`.quar.` without containing the substring). `subjectsOverlap` is true when SOME concrete
// subject matches both patterns: token-walk where `>` (tail) matches any non-empty remainder, `*`
// matches one token, literals must be equal. The subject's optional ` queue` suffix is stripped.
function subjectsOverlap(a: string, b: string): boolean {
  const ta = a.split(" ")[0].split("."), tb = b.split(" ")[0].split(".");
  const walk = (x: string[], y: string[]): boolean => {
    if (x.length === 0 && y.length === 0) return true;
    if (x.length === 0 || y.length === 0) return false;
    if (x[0] === ">" || y[0] === ">") return true; // tail wildcard, both remainders non-empty here
    if (x[0] === "*" || y[0] === "*" || x[0] === y[0]) return walk(x.slice(1), y.slice(1));
    return false;
  };
  return walk(ta, tb);
}
// A positively-enumerated set of DESTRUCTIVE JetStream verbs no data-plane principal may hold:
// `$JS.` alone is NOT proof of non-write authority (STREAM.PURGE / STREAM.DELETE / STREAM.MSG.DELETE
// are all `$JS.` and destroy stored rows), so the audit rejects them by shape, not by prefix (fact).
const DESTRUCTIVE_JS = /\$JS\.API\.(STREAM\.PURGE|STREAM\.DELETE|STREAM\.MSG\.DELETE)\./;

// ---- the REVIEWED matrix fixture: principal -> exact emitted rows -----------------------------
// Regenerate deliberately when a row legitimately changes; a drift here is the audit firing.
const FIXTURE: Record<string, { publish: string[]; subscribe: string[] }> = {
  "canonicalizer": { publish: [
    "$JS.API.CONSUMER.CREATE.EPJ_d32m.canon_jobsrv.cotal.d32m.epj.jobsrv.>",
    "$JS.API.CONSUMER.INFO.EPJ_d32m.canon_jobsrv",
    "$JS.API.CONSUMER.MSG.NEXT.EPJ_d32m.canon_jobsrv",
    "$JS.ACK.EPJ_d32m.canon_jobsrv.>",
    "cotal.d32m.epw.jobsrv.>",
    "$JS.API.STREAM.MSG.GET.EPW_d32m",
  ], subscribe: [] },
  "effects-bind": { publish: [
    "$JS.API.CONSUMER.INFO.EPF_d32m.eff_jobsrv",
    "$JS.API.CONSUMER.MSG.NEXT.EPF_d32m.eff_jobsrv",
    "$JS.ACK.EPF_d32m.eff_jobsrv.>",
  ], subscribe: [] },
  "recw-svc": { publish: [
    "$JS.API.CONSUMER.CREATE.EPR_d32m.recw_d32m-svc.cotal.d32m.epr.*.*.*.svc.>",
    "$JS.API.CONSUMER.INFO.EPR_d32m.recw_d32m-svc",
    "$JS.API.CONSUMER.MSG.NEXT.EPR_d32m.recw_d32m-svc",
    "$JS.ACK.EPR_d32m.recw_d32m-svc.>",
  ], subscribe: [] },
  "recw-goal": { publish: [
    "$JS.API.CONSUMER.CREATE.EPR_d32m.recw_d32m-goal.cotal.d32m.epr.*.*.*.goal.>",
    "$JS.API.CONSUMER.INFO.EPR_d32m.recw_d32m-goal",
    "$JS.API.CONSUMER.MSG.NEXT.EPR_d32m.recw_d32m-goal",
    "$JS.ACK.EPR_d32m.recw_d32m-goal.>",
  ], subscribe: [] },
  "timerw": { publish: [
    "$JS.API.CONSUMER.CREATE.EPT_REQ_d32m.timerw_d32m.cotal.d32m.ept.*.*.*.*.schedule",
    "$JS.API.CONSUMER.INFO.EPT_REQ_d32m.timerw_d32m",
    "$JS.API.CONSUMER.MSG.NEXT.EPT_REQ_d32m.timerw_d32m",
    "$JS.ACK.EPT_REQ_d32m.timerw_d32m.>",
  ], subscribe: [] },
  "pool-owner": { publish: [
    "$JS.API.CONSUMER.INFO.EPW_d32m.pool_jobsrv_pa",
    "$JS.API.CONSUMER.MSG.NEXT.EPW_d32m.pool_jobsrv_pa",
    "$JS.ACK.EPW_d32m.pool_jobsrv_pa.>",
  ], subscribe: [] },
  "provisioner-consumers": { publish: [
    "$JS.API.CONSUMER.CREATE.EPJ_d32m.canon_jobsrv.cotal.d32m.epj.jobsrv.>",
    "$JS.API.CONSUMER.DELETE.EPJ_d32m.canon_jobsrv",
    "$JS.API.CONSUMER.CREATE.EPF_d32m.eff_jobsrv.cotal.d32m.epf.jobsrv.dec.>",
    "$JS.API.CONSUMER.DELETE.EPF_d32m.eff_jobsrv",
    "$JS.API.CONSUMER.CREATE.EPW_d32m.pool_jobsrv_pa.cotal.d32m.epw.jobsrv.pa.>",
    "$JS.API.CONSUMER.DELETE.EPW_d32m.pool_jobsrv_pa",
    "$JS.API.CONSUMER.CREATE.EPT_REQ_d32m.timerw_d32m.cotal.d32m.ept.*.*.*.*.schedule",
    "$JS.API.CONSUMER.DELETE.EPT_REQ_d32m.timerw_d32m",
    // The matrix's pre-created RECORDS-READER durable (SPEC 13.9 provisioning row): a legitimate
    // non-scanner consumer authority on the records authority stream — full-literal tail,
    // kind-pinned to a CALLER record kind (recordReaderConfig REJECTS the authority-control kinds
    // incl. oblig at the seam), CREATE+DELETE only (the provisioner never consumes; the read
    // mediator binds — the records-reader-bind profile below).
    `$JS.API.CONSUMER.CREATE.KV_cotal_records_d32m.rec_${"u".repeat(26)}-g0-0.$KV.cotal_records_d32m.svc.jobsrv.>`,
    `$JS.API.CONSUMER.DELETE.KV_cotal_records_d32m.rec_${"u".repeat(26)}-g0-0`,
  ], subscribe: [] },
  // The read mediator's BIND on that pre-created reader durable (SPEC 13.9 caller-durable reads):
  // INFO/MSG.NEXT/ACK only, no CREATE/DELETE — it binds what the provisioner pre-created. Pinned so
  // (2a')'s complete-authority-surface claim genuinely accounts for every records-stream consumer
  // verb (incl. $JS.ACK), not only the CREATE/DELETE lifecycle.
  "records-reader-bind": { publish: [
    `$JS.API.CONSUMER.INFO.KV_cotal_records_d32m.rec_${"u".repeat(26)}-g0-0`,
    `$JS.API.CONSUMER.MSG.NEXT.KV_cotal_records_d32m.rec_${"u".repeat(26)}-g0-0`,
    `$JS.ACK.KV_cotal_records_d32m.rec_${"u".repeat(26)}-g0-0.>`,
  ], subscribe: [] },
  "mediator": { publish: [
    "$KV.cotal_records_d32m.oblig.*.jobsrv.>",
    "cotal.d32m.epf.jobsrv.dec.>",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    "$JS.API.STREAM.MSG.GET.EPF_d32m",
    "$JS.API.STREAM.MSG.GET.EPW_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    // No records-stream CONSUMER.CREATE/INFO/NEXT/DELETE (site 3, nats-server#8274): a create body
    // is not subject-ACL confinable, so obligation enumeration moved to the sealed records scanner
    // and the mediator holds no consumer lifecycle on the records stream.
    "$JS.API.INFO",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "cleaner": { publish: [
    "$JS.API.CONSUMER.INFO.EPW_d32m.pool_jobsrv_pa",
    "$JS.API.CONSUMER.MSG.NEXT.EPW_d32m.pool_jobsrv_pa",
    "$JS.ACK.EPW_d32m.pool_jobsrv_pa.>",
    "$JS.API.CONSUMER.INFO.EPW_d32m.pool_jobsrv_pb",
    "$JS.API.CONSUMER.MSG.NEXT.EPW_d32m.pool_jobsrv_pb",
    "$JS.ACK.EPW_d32m.pool_jobsrv_pb.>",
    "$JS.API.STREAM.MSG.GET.EPF_d32m",
    "$JS.API.INFO",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "commit": { publish: [
    "cotal.d32m.epf.jobsrv.goal.*.*.*.*.result",
    "cotal.d32m.epf.jobsrv.eff.>",
    "cotal.d32m.epf.jobsrv.receipt.>",
    "cotal.d32m.epf.jobsrv.wrk.>",
    "cotal.d32m.epf.jobsrv.cp.>",
    "$KV.cotal_records_d32m.goal.jobsrv.>",
    "$KV.cotal_records_d32m.cp.jobsrv.>",
    "$KV.cotal_records_d32m.lease.jobsrv.>",
    // §13.9 "Claim / action / checkpoint commits" puts SIX record kinds on the commit row. The three coordination kinds were
    // built on the Model-B overlay only, so this fixture pinned the wrong shape as "reviewed".
    "$KV.cotal_records_d32m.goaleff.jobsrv.>",
    "$KV.cotal_records_d32m.epname.jobsrv.>",
    "$KV.cotal_records_d32m.epmig.jobsrv",
    "$JS.API.STREAM.MSG.GET.EPF_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    "$JS.API.INFO",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  // The SELF-MEDIATED GOAL-WRITER (P2 item 2). It was outside this file entirely while having a
  // production mint, and that is the gap worth stating plainly: it IS reviewed — an exact-list cell
  // in `packages/core/smoke/endpoint-binding.smoke.ts` pins every row of it — but the tests HERE are
  // AGGREGATE ones. "No unreviewed principal appeared" iterates the principals this file builds;
  // the STREAM.MSG.GET holder set is an exact list over the same set; the cross-principal
  // disjointness greps compare the members of that set to each other. A profile absent from the set
  // passes all of them by not being in them. **An exact-list expectation reads as complete whether
  // or not anyone checked** — and this one holds THREE leader-served reads, including the
  // authority store, which no other endpoint-side principal in the holder list has.
  "goal-writer": { publish: [
    "cotal.d32m.epf.jobsrv.goal.*.*.*.*.bind",
    "$KV.cotal_records_d32m.goalidx.jobsrv.>",
    // The three coordination kinds are NOT here: they are §13.9 "Claim / action / checkpoint commits" commit-row grants and this
    // overlay inherits them below. `goalidx` stays, because it is not on that row at all.
    "$JS.API.STREAM.MSG.GET.KV_cotal_auth_d32m",
    "cotal.d32m.epf.jobsrv.goal.*.*.*.*.result",
    "cotal.d32m.epf.jobsrv.eff.>",
    "cotal.d32m.epf.jobsrv.receipt.>",
    "cotal.d32m.epf.jobsrv.wrk.>",
    "cotal.d32m.epf.jobsrv.cp.>",
    "$KV.cotal_records_d32m.goal.jobsrv.>",
    "$KV.cotal_records_d32m.cp.jobsrv.>",
    "$KV.cotal_records_d32m.lease.jobsrv.>",
    // §13.9 "Claim / action / checkpoint commits" puts SIX record kinds on the commit row. The three coordination kinds were
    // built on the Model-B overlay only, so this fixture pinned the wrong shape as "reviewed".
    "$KV.cotal_records_d32m.goaleff.jobsrv.>",
    "$KV.cotal_records_d32m.epname.jobsrv.>",
    "$KV.cotal_records_d32m.epmig.jobsrv",
    "$JS.API.STREAM.MSG.GET.EPF_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    "$JS.API.INFO",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "contract-publisher": { publish: [
    "cotal.d32m.epc.*",
    "$JS.API.DIRECT.GET.EPC_d32m.cotal.d32m.epc.>",
    "$JS.API.INFO",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "activator": { publish: [
    "$JS.API.CONSUMER.INFO.EPW_d32m.pool_jobsrv_pa",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "caller": { publish: [
    "cotal.d32m.ep.one.manager.spawn.owner.u_abc.u_abc.cli.uuuuuuuuuuuuuuuuuuuuuuuuuu.*",
    "cotal.d32m.epj.manager.spawn.owner.u_abc.u_abc.cli.uuuuuuuuuuuuuuuuuuuuuuuuuu",
  ], subscribe: [
    "cotal.d32m.ep.reply.*.*.*.u_abc.cli.uuuuuuuuuuuuuuuuuuuuuuuuuu.*",
    // P2 item 2 (2b): a GOAL-BEARING cap (spawn) grants the caller's OWN per-goal progress read
    // (epGoalProgressGrantRow) so it can follow its spawn to the terminal — caller-triple-pinned.
    "cotal.d32m.epe.manager.*.*.goal.u_abc.cli.uuuuuuuuuuuuuuuuuuuuuuuuuu.>",
  ] },
  // Both rails (SPEC 13.15): the versioned reply row spans one more token (the generation), and
  // every served command takes the same three subscribe shapes on `ep.v1` beside `ep`.
  "serve-rows": { publish: [
    "cotal.d32m.ep.reply.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.3.*.*.*.*",
    "cotal.d32m.ep.v1.reply.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.3.*.*.*.*.*",
    "cotal.d32m.epe.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.3.>",
    "cotal.d32m.ept.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.3.*.schedule",
    "cotal.d32m.epr.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.3.>",
  ], subscribe: [
    "cotal.d32m.ep.one.manager.status.> manager",
    "cotal.d32m.ep.all.manager.status.>",
    "cotal.d32m.ep.inst.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.status.>",
    "cotal.d32m.ep.v1.one.manager.status.> manager",
    "cotal.d32m.ep.v1.all.manager.status.>",
    "cotal.d32m.ep.v1.inst.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.status.>",
    "cotal.d32m.ep.one.manager.describe.> manager",
    "cotal.d32m.ep.all.manager.describe.>",
    "cotal.d32m.ep.inst.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.describe.>",
    "cotal.d32m.ep.v1.one.manager.describe.> manager",
    "cotal.d32m.ep.v1.all.manager.describe.>",
    "cotal.d32m.ep.v1.inst.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.describe.>",
    "cotal.d32m.ept.manager.iiiiiiiiiiiiiiiiiiiiiiiiii.3.*.fire",
  ] },
  "auth-writer": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.CREATE.KV_cotal_auth_d32m",
    "$JS.API.STREAM.CREATE.KV_cotal_records_d32m",
    "$JS.API.STREAM.UPDATE.KV_cotal_records_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_auth_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_auth_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m.>",
    "$KV.cotal_auth_d32m.gate.>",
    "$KV.cotal_auth_d32m.cred.>",
    "$KV.cotal_auth_d32m.bysrc.>",
    "$KV.cotal_auth_d32m.natkey.>",
    "$KV.cotal_records_d32m.lifecycle.>",
    "$KV.cotal_records_d32m.uid.>",
    "$KV.cotal_auth_d32m.sessionconn.*",
    "$KV.cotal_auth_d32m.consent.*",
    "$KV.cotal_auth_d32m.conn.>",
    // The §13.6 expiry sweep: the sessions store's shape probe, its leader-served walk, and the row
    // write that marks a swept session. Only the mint writer sweeps, so no other principal holds it.
    "$JS.API.STREAM.INFO.KV_cotal_sessions_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_sessions_d32m",
    "$KV.cotal_sessions_d32m.session.>",
    // A managed agent's permanent ID, drawn at its sign-in. The switch `agentlink.enable` is no row of this writer.
    "$KV.cotal_auth_d32m.agentid.*",
    "$KV.cotal_auth_d32m.agentchain.*",
    "$KV.cotal_auth_d32m.agentlinkproof.*",
    "$KV.cotal_auth_d32m.agentlinkreserve.*",
    "$KV.cotal_auth_d32m.agentlinkjournal.*.*",
    "$KV.cotal_auth_d32m.agentlinkbinding.*",
    "$KV.cotal_auth_d32m.agentlinkwinner.*",
    // Chat admission and sweep: holder index, owner quota, sweep cursor (exact arity, no `.>`).
    "$KV.cotal_auth_d32m.chatholder.*.*",
    "$KV.cotal_auth_d32m.chatowner.*",
    "$KV.cotal_auth_d32m.chatsweep.cursor",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "callout-replica": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.INFO.KV_cotal_auth_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_sessions_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_auth_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_sessions_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m.>",
    "$KV.cotal_auth_d32m.natkey.>",
    "$KV.cotal_auth_d32m.sessionconn.*",
    "$KV.cotal_auth_d32m.conn.>",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "service-callout-writer": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.CREATE.KV_cotal_auth_d32m",
    "$JS.API.STREAM.CREATE.KV_cotal_records_d32m",
    "$JS.API.STREAM.UPDATE.KV_cotal_records_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_auth_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_auth_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m.>",
    "$KV.cotal_auth_d32m.gate.>",
    "$KV.cotal_auth_d32m.cred.>",
    "$KV.cotal_auth_d32m.bysrc.>",
    "$KV.cotal_auth_d32m.natkey.>",
    "$KV.cotal_records_d32m.lifecycle.>",
    "$KV.cotal_records_d32m.uid.>",
    "$KV.cotal_auth_d32m.epgate.*.*",
    "$KV.cotal_auth_d32m.epcred.*.*.*",
    // The service credential id is a single lifecycle token (the bearer's root credential), so the
    // connection record it writes has exactly four tokens after `conn.`: no `.>` tail.
    "$KV.cotal_auth_d32m.conn.*.*.*.*",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "environment-admission-index": { publish: [
    "$JS.API.INFO", "$JS.API.STREAM.CREATE.KV_cotal_environment_managers_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_environment_managers_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_environment_managers_d32m",
    "$KV.cotal_environment_managers_d32m.manager.*",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "environment-admission-writer": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.CREATE.KV_cotal_auth_d32m", "$JS.API.STREAM.CREATE.KV_cotal_records_d32m",
    "$JS.API.STREAM.UPDATE.KV_cotal_records_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_auth_d32m", "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_auth_d32m", "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m", "$JS.API.DIRECT.GET.KV_cotal_records_d32m.>",
    "$KV.cotal_auth_d32m.gate.>", "$KV.cotal_auth_d32m.cred.>", "$KV.cotal_auth_d32m.bysrc.>",
    "$KV.cotal_auth_d32m.natkey.>",
    "$KV.cotal_records_d32m.lifecycle.>", "$KV.cotal_records_d32m.uid.>",
    "$KV.cotal_auth_d32m.epgate.manager.>", "$KV.cotal_auth_d32m.stage.*.environment-manager",
    "$KV.cotal_auth_d32m.stage.*.environment-manager-gate",
    "$KV.cotal_auth_d32m.stage.*.environment-bootstrap-mint",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  // The auth service's HOST ISSUER connection (`cotal:remote-manager-issuer:<space>`): the
  // authority writer's rows plus the manager-instance issuance families, the contract-store and
  // admission reads, and (#2312) the leader-served sessions-store read the user-mode attach
  // redemption verifies against. Pinned so any widening of this server-side grant is reviewed here.
  "remote-manager-issuer": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.CREATE.KV_cotal_auth_d32m",
    "$JS.API.STREAM.CREATE.KV_cotal_records_d32m",
    "$JS.API.STREAM.UPDATE.KV_cotal_records_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_auth_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_auth_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m.>",
    "$KV.cotal_auth_d32m.gate.>",
    "$KV.cotal_auth_d32m.cred.>",
    "$KV.cotal_auth_d32m.bysrc.>",
    "$KV.cotal_auth_d32m.natkey.>",
    "$KV.cotal_records_d32m.lifecycle.>",
    "$KV.cotal_records_d32m.uid.>",
    "$KV.cotal_auth_d32m.epgate.manager.>",
    "$KV.cotal_auth_d32m.epcred.manager.>",
    // One row per user key signed for a Manager instance, and the time since when they are written.
    "$KV.cotal_auth_d32m.epkey.manager.*.*",
    "$KV.cotal_auth_d32m.epkey.since",
    // #12490: the hand-off rows the issuer writes for one hosted child (prepared, admitted,
    // released, consumed). Each key is one digest token, so the wildcard is a single token.
    "$KV.cotal_auth_d32m.agentlinkchildprepared.*",
    "$KV.cotal_auth_d32m.agentlinkchildadmitted.*",
    "$KV.cotal_auth_d32m.agentlinkchildreleased.*",
    "$KV.cotal_auth_d32m.agentlinkchildconsumed.*",
    // The one-time marks of live requests: the issuer's claim per caller lifecycle and the receiver's per target lifecycle.
    "$KV.cotal_auth_d32m.liveclaim.*.*",
    "$KV.cotal_auth_d32m.liverecv.*.*",
    "$JS.API.DIRECT.GET.EPC_d32m.cotal.d32m.epc.>",
    "$JS.API.DIRECT.GET.EPC_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_admission_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_admission_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_admission_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_admission_d32m.>",
    // #2312: read-only. The bind INFO and the body-selected leader read of ONE `session.<id>`
    // row; no DIRECT.GET and no `$KV.cotal_sessions_*` write.
    "$JS.API.STREAM.INFO.KV_cotal_sessions_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_sessions_d32m",
  ], subscribe: [
    "_INBOX_ibxconn0123456789.>",
    // Read-only witness of the run-start, resume and answer requests a participant manager forwards (SPEC 14.8),
    // and of the keyed run-start-keyed and run-submission-status requests (SPEC 14).
    "cotal.d32m.ep.v1.inst.manager.*.run-start.>",
    "cotal.d32m.ep.v1.one.manager.run-start.>",
    "cotal.d32m.ep.v1.inst.manager.*.run-resume.>",
    "cotal.d32m.ep.v1.one.manager.run-resume.>",
    "cotal.d32m.ep.v1.inst.manager.*.run-answer.>",
    "cotal.d32m.ep.v1.one.manager.run-answer.>",
    "cotal.d32m.ep.v1.inst.manager.*.run-start-keyed.>",
    "cotal.d32m.ep.v1.one.manager.run-start-keyed.>",
    "cotal.d32m.ep.v1.inst.manager.*.run-submission-status.>",
    "cotal.d32m.ep.v1.one.manager.run-submission-status.>",
    "cotal.d32m.ep.inst.manager.*.run-answer.>",
    "cotal.d32m.ep.one.manager.run-answer.>",
    "cotal.d32m.ep.v1.inst.manager.*.run-cancel.>",
    // Read-only witness of the spawn requests a participant manager forwards with a hosted
    // enrollment (SPEC 13.6), on both rails, so the issuer bounds the helper by the caller that asked.
    "cotal.d32m.ep.v1.inst.manager.*.spawn.>",
    "cotal.d32m.ep.v1.one.manager.spawn.>",
    "cotal.d32m.ep.inst.manager.*.spawn.>",
    "cotal.d32m.ep.one.manager.spawn.>",
    // Read-only witness of a saved session's transfer requests (SPEC 13.22), on both rails: the issuer sees that the caller asked.
    "cotal.d32m.ep.v1.inst.manager.*.chat-receive.>",
    "cotal.d32m.ep.v1.one.manager.chat-receive.>",
    "cotal.d32m.ep.inst.manager.*.chat-receive.>",
    "cotal.d32m.ep.one.manager.chat-receive.>",
    "cotal.d32m.ep.v1.inst.manager.*.chat-send.>",
    "cotal.d32m.ep.v1.one.manager.chat-send.>",
    "cotal.d32m.ep.inst.manager.*.chat-send.>",
    "cotal.d32m.ep.one.manager.chat-send.>",
  ] },
  "auth-barrier": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.INFO.KV_cotal_auth_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    // The closed retirement-frontier set STREAM.INFO (#29 piece-4 HIGH 2): step 6 reads each
    // fenced stream's last_seq; EPF/EPW/EPE join records (already above) so a real callout broker
    // does not deny the frontier read. retirementFrontierStreams is the single source.
    "$JS.API.STREAM.INFO.EPF_d32m",
    "$JS.API.STREAM.INFO.EPW_d32m",
    "$JS.API.STREAM.INFO.EPE_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_auth_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m",
    "$JS.API.DIRECT.GET.KV_cotal_records_d32m.>",
    // No auth-stream CONSUMER.CREATE/INFO/DELETE/NEXT (46e778f re-verify): a create body is not
    // subject-ACL confinable (durable+push exporter surviving revoke), so this profile does NOT
    // enumerate — the barrier's family/intent/lineage scans run on the SEALED auth-ledger scanner (a
    // separate credential; ledger-scanner.ts). The MSG.GET above is this profile's leader-served
    // POINT reads only.
    "$KV.cotal_auth_d32m.gate.>",
    "$KV.cotal_auth_d32m.cred.>",
    "$KV.cotal_auth_d32m.stage.*",
    // The PLANE CLAIM key (#29 HIGH 3, SPEC 13.13): ONE exact key, never `plane.>`/`plane.*` —
    // the cross-process single-plane exclusion row (two scanner tuples + held|released). Only
    // the barrier writes it; reads ride the leader-served MSG.GET above.
    "$KV.cotal_auth_d32m.plane",
    "$KV.cotal_records_d32m.lifecycle.>",
    // The retirement frontier record (#29 piece 4): the barrier is the frontier.<uid> writer
    // (§13.7 create-only, once, before the gate/head terminals) — exact arity, never frontier.>.
    "$KV.cotal_records_d32m.frontier.*",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  // The SEALED enumeration scanners (SPEC 13.9, sites 1-3): the ONLY CONSUMER.CREATE-capable
  // profiles on the authority streams. Every consumer is pinned to one literal name; the records
  // profile owns separate consumers confined to the `oblig.` and manager `goalidx` subtrees.
  "auth-scanner": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.INFO.KV_cotal_auth_d32m",
    "$JS.API.CONSUMER.CREATE.KV_cotal_auth_d32m.cotal-ledger-scan.$KV.cotal_auth_d32m.>",
    "$JS.API.CONSUMER.INFO.KV_cotal_auth_d32m.cotal-ledger-scan",
    "$JS.API.CONSUMER.MSG.NEXT.KV_cotal_auth_d32m.cotal-ledger-scan",
    "$JS.API.CONSUMER.DELETE.KV_cotal_auth_d32m.cotal-ledger-scan",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "records-scanner": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    "$JS.API.CONSUMER.CREATE.KV_cotal_records_d32m.cotal-records-scan.$KV.cotal_records_d32m.oblig.>",
    "$JS.API.CONSUMER.INFO.KV_cotal_records_d32m.cotal-records-scan",
    "$JS.API.CONSUMER.MSG.NEXT.KV_cotal_records_d32m.cotal-records-scan",
    "$JS.API.CONSUMER.DELETE.KV_cotal_records_d32m.cotal-records-scan",
    "$JS.API.CONSUMER.CREATE.KV_cotal_records_d32m.cotal-manager-goalidx-scan.$KV.cotal_records_d32m.goalidx.manager.>",
    "$JS.API.CONSUMER.INFO.KV_cotal_records_d32m.cotal-manager-goalidx-scan",
    "$JS.API.CONSUMER.MSG.NEXT.KV_cotal_records_d32m.cotal-manager-goalidx-scan",
    "$JS.API.CONSUMER.DELETE.KV_cotal_records_d32m.cotal-manager-goalidx-scan",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "auth-connect-reader": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.INFO.KV_cotal_auth_d32m",
    "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_auth_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "barrier-executor": { publish: [
    "cotal.d32m.epf.jobsrv.wrk.pa.>",
    "$KV.cotal_records_d32m.lease.jobsrv.pa.>",
    "cotal.d32m.epf.jobsrv.wrk.pb.>",
    "$KV.cotal_records_d32m.lease.jobsrv.pb.>",
    "$JS.API.STREAM.MSG.GET.EPF_d32m",
  ], subscribe: [] },
  // The FULL production executor-client profile (#29 piece 2, the credential split): the
  // settlement rows above PLUS the reads its own code path performs. Pinned here so a future
  // widen of retirementExecutorClientGrants fails this audit (distsys residual on b8803b2),
  // not only the confinement smoke.
  "retirement-executor": { publish: [
    "$JS.API.INFO",
    "$JS.API.STREAM.INFO.KV_cotal_records_d32m",
    "$JS.API.STREAM.MSG.GET.KV_cotal_records_d32m",
    // NO EPW MSG.GET (b8803b2 re-verify): the EPW live-entry read is unreachable from the
    // settlement code path, so the space-wide work-body read + reply-injection class is not granted.
    "cotal.d32m.epf.jobsrv.wrk.pa.>",
    "$KV.cotal_records_d32m.lease.jobsrv.pa.>",
    "cotal.d32m.epf.jobsrv.wrk.pb.>",
    "$KV.cotal_records_d32m.lease.jobsrv.pb.>",
    "$JS.API.STREAM.MSG.GET.EPF_d32m",
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  // The per-op DRAIN-REPAIR profiles (#29 HIGH 1): ONE exact coordinate each, validated against
  // the closed self-commit class / the exact EPW item shape BEFORE any mint (the confused-deputy
  // closure). No reads, no wildcards; a widened builder fails this pin.
  "drain-applier": { publish: [
    `$KV.cotal_records_d32m.goal.jobsrv.local.worker.${"u".repeat(26)}.g00001.spec`,
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "drain-reconciler": { publish: [
    `cotal.d32m.epw.jobsrv.pa.local.worker.${"u".repeat(26)}.acc001`,
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  "drain-canceller": { publish: [
    `cotal.d32m.epf.jobsrv.eff.local.worker.${"u".repeat(26)}.acc001`,
  ], subscribe: ["_INBOX_ibxconn0123456789.>"] },
  // P2 item 6: the per-session console/CLI CALLER cred — RAILS-ONLY for ONE §13.6 session. It pubs
  // the session's `in` rail and subs its `out` rail + its own reply inbox, and NOTHING else (no KV,
  // no JS-API, no store — so no subject-blind ledger read; the sessionId+epoch pin the exact pair).
  "session-caller": { publish: [
    `cotal.d32m.eps.manager.${SC_SID}.3.in`,
  ], subscribe: [
    `cotal.d32m.eps.manager.${SC_SID}.3.out`,
    "_INBOX_ibxconn0123456789.>",
  ] },
  // P2 item 6: the manager's per-session SERVING credential — the EXACT mirror of `session-caller`
  // with the rail directions swapped, for ONE session. It replaces a STANDING writer that held
  // `eps.manager.*.<epoch>.{in,out}` and so reached every live session's bytes at its epoch, against
  // SPEC §13.9 ("no standing EPS grant exists on either side", §13.6 session credentials). No KV and no JS-API at all: the
  // serving side drives bytes, and the ledger belongs to the standing credential below.
  "session-serving": { publish: [
    `cotal.d32m.eps.manager.${SC_SID}.3.out`,
  ], subscribe: [
    `cotal.d32m.eps.manager.${SC_SID}.3.in`,
    "_INBOX_ibxconn0123456789.>",
  ] },
  // P2 item 6: the manager's SESSION LEDGER — the DEDICATED sessions-bucket rows and NOTHING else,
  // with NO session rail of any shape. Standing, because SPEC 13.6 makes it the durable revocation
  // authority that must survive the serving endpoint; splitting it from the rails on that lifetime
  // boundary is what removes the wildcard. The dedicated bucket makes its bucket-blind
  // STREAM.MSG.GET expose ONLY `session.>` rows (never the auth bucket's creds/gates) — the §13.9
  // subject-blindness structural fix. The scoped write is pinned to the SERVING INSTANCE's own
  // subtree, so one manager's ledger credential writes its own session rows and no other manager's.
  // The one-token `session.*` beside it is the DATED compatibility row for the bare key an earlier
  // release writes, removed with that key (AGTEC-9287); it matches one token, so it reaches no scoped
  // key. The read stays bucket-wide: the key rides a STREAM.MSG.GET payload and cannot be limited.
  "session-ledger": { publish: [
    `$KV.cotal_sessions_d32m.session.sessledgerinstance00000000.*`,
    `$KV.cotal_sessions_d32m.session.*`,
    `$JS.API.STREAM.MSG.GET.KV_cotal_sessions_d32m`,
    `$JS.API.STREAM.INFO.KV_cotal_sessions_d32m`,
    `$JS.API.INFO`,
  ], subscribe: [
    "_INBOX_ibxconn0123456789.>",
  ] },
};

// ---- 1. regenerate every builder and pin against the fixture ----------------------------------
console.log("1. builder outputs match the reviewed fixture exactly");
const gen: Record<string, { publish: string[]; subscribe: string[] }> = {};
const put = (name: string, v: { publish?: string[]; subscribe?: string[] } | string[] | { pub: string[]; sub: string[] }) => {
  if (Array.isArray(v)) gen[name] = { publish: v, subscribe: [] };
  else if ("pub" in v) gen[name] = { publish: (v as { pub: string[] }).pub, subscribe: (v as { sub: string[] }).sub };
  else gen[name] = { publish: (v as { publish?: string[] }).publish ?? [], subscribe: (v as { subscribe?: string[] }).subscribe ?? [] };
};
put("canonicalizer", [...canonicalizerGrants(S, EPJ), ...canonicalizerWorkGrants(S, EPJ)]);
put("effects-bind", effectsBindGrants(S, EPJ));
put("recw-svc", recordWriterGrants(S, RECORD_KINDS.svc));
put("recw-goal", recordWriterGrants(S, RECORD_KINDS.goal));
put("timerw", timerWriterGrants(S));
put("pool-owner", poolOwnerBindGrants(S, EPJ, "pa"));
put("provisioner-consumers", provisionerConsumerGrants([
  { stream: epjStreamName(S), config: canonConsumerConfig(S, EPJ) },
  { stream: epfStreamName(S), config: effectsConsumerConfig(S, EPJ) },
  { stream: epwStreamName(S), config: poolConsumerConfig(S, EPJ, "pa") },
  { stream: eptReqStreamName(S), config: timerWriterConsumerConfig(S) },
  // The records-reader family the 13.9 provisioning row names (fact's a559d9c re-verify: the
  // REAL builders emit records-stream CREATE/DELETE for pre-created reader durables, so the
  // fixture must carry one or the sole-holder audit below passes by omission).
  { stream: recordsKvStreamName(S), config: recordReaderConfig(S, { uid: UID, grantId: "g0", index: 0, subtree: `$KV.cotal_records_${S}.svc.${EPJ}.>` }) },
]));
put("records-reader-bind", { publish: readerBindGrants(recordsKvStreamName(S), recordReaderConfig(S, { uid: UID, grantId: "g0", index: 0, subtree: `$KV.cotal_records_${S}.svc.${EPJ}.>` })), subscribe: [] });
put("mediator", admissionMediatorGrants(S, EPJ, CONN));
put("cleaner", retirementCleanerGrants(S, EPJ, ["pa", "pb"], CONN));
put("commit", commitPrincipalGrants(S, EPJ, CONN));
put("goal-writer", goalWriterGrants(S, EPJ, CONN));
put("contract-publisher", contractPublisherGrants(S, CONN));
put("activator", activatorGrants(S, EPJ, "pa", CONN));
put("caller", epCallerGrantRows(S, [cap], { owner: "u_abc", actor: "cli", uid: UID }));
put("serve-rows", epServeGrantRows(S, { endpoint: EP, instanceId: "i".repeat(26), epoch: 3, ephemeralCommands: ["status"] }));
put("auth-writer", authorityWriterGrants(S, CONN));
put("callout-replica", calloutReplicaGrants(S, CONN));
put("service-callout-writer", serviceCalloutWriterGrants(S, CONN));
put("environment-admission-writer", environmentManagerAdmissionWriterGrants(S, CONN));
put("environment-admission-index", environmentManagerAdmissionIndexGrants(S, CONN));
put("remote-manager-issuer", remoteManagerIssuerGrants(S, CONN));
put("auth-barrier", authorityBarrierGrants(S, CONN));
put("auth-scanner", authorityScannerGrants(S, CONN));
put("records-scanner", recordsScannerGrants(S, CONN));
put("auth-connect-reader", authConnectReaderGrants(S, CONN));
put("barrier-executor", { publish: barrierExecutorSettlementGrants(S, EPJ, ["pa", "pb"]).publish, subscribe: [] });
put("retirement-executor", retirementExecutorClientGrants(S, EPJ, ["pa", "pb"], CONN));
put("drain-applier", drainApplierGrants(S, `goal.${EPJ}.local.worker.${UID}.g00001.spec`, CONN));
put("drain-reconciler", drainReconcilerGrants(S, `cotal.${S}.epw.${EPJ}.pa.local.worker.${UID}.acc001`, CONN));
put("drain-canceller", drainCancellerGrants(S, `cotal.${S}.epf.${EPJ}.eff.local.worker.${UID}.acc001`, CONN));
{
  const scPerms = permissionsFor("session-caller", S, { owner: "u_abc", actor: "cli", connId: CONN }, { sessionCaller: { endpoint: EP, sessionId: SC_SID, epoch: 3 } }) as { pub: { allow: string[] }; sub: { allow: string[] } };
  put("session-caller", { publish: scPerms.pub.allow, subscribe: scPerms.sub.allow });
  const ssPerms = permissionsFor("session-serving", S, { owner: "u_abc", actor: "cli", connId: CONN }, { sessionServing: { endpoint: EP, sessionId: SC_SID, epoch: 3 } }) as { pub: { allow: string[] }; sub: { allow: string[] } };
  put("session-serving", { publish: ssPerms.pub.allow, subscribe: ssPerms.sub.allow });
  const slPerms = permissionsFor("session-ledger", S, { owner: "u_abc", actor: "cli", connId: CONN }, { sessionLedger: { instanceId: SL_IID } }) as { pub: { allow: string[] }; sub: { allow: string[] } };
  put("session-ledger", { publish: slPerms.pub.allow, subscribe: slPerms.sub.allow });
}

for (const name of Object.keys(FIXTURE)) {
  c(`fixture pin: ${name}`, JSON.stringify(gen[name]) === JSON.stringify(FIXTURE[name]), gen[name]);
}
c("no unreviewed principal appeared", Object.keys(gen).every((k) => FIXTURE[k] !== undefined), Object.keys(gen));
c("session receipt writes belong to the auth mint writer and callout replica, not derived host writers",
  gen["auth-writer"]!.publish.includes(`$KV.cotal_auth_${S}.sessionconn.*`) &&
  gen["callout-replica"]!.publish.includes(`$KV.cotal_auth_${S}.sessionconn.*`) &&
  !gen["environment-admission-writer"]!.publish.some((row) => row.includes("sessionconn")) &&
  !gen["remote-manager-issuer"]!.publish.some((row) => row.includes("sessionconn")));
c("connection record writes belong to the auth mint writer and callout replica, not derived host writers",
  gen["auth-writer"]!.publish.includes(`$KV.cotal_auth_${S}.conn.>`) &&
  gen["callout-replica"]!.publish.includes(`$KV.cotal_auth_${S}.conn.>`) &&
  !gen["environment-admission-writer"]!.publish.some((row) => row.includes(".conn.")) &&
  !gen["remote-manager-issuer"]!.publish.some((row) => row.includes(".conn.")));
const linkFamily = /\.agent(id|chain|link(proof|reserve|journal|binding|winner))\./;
c("a permanent agent ID is written by the auth mint writer alone, and nobody here can write its switch or a restore's adoption",
  gen["auth-writer"]!.publish.filter((row) => linkFamily.test(row)).length === 7 &&
  Object.entries(gen).every(([name, row]) => name === "auth-writer" || !row!.publish.some((subject) => linkFamily.test(subject))) &&
  !Object.values(gen).some((row) => row.publish.some((subject) =>
    subjectsOverlap(subject, `$KV.cotal_auth_${S}.agentlink.enable`) || subjectsOverlap(subject, `$KV.cotal_auth_${S}.agentlinkadopted.run`))));
c("the service callout writer's connection record row is exactly the four-token `conn.*.*.*.*`, never `conn.>`",
  JSON.stringify(gen["service-callout-writer"]!.publish.filter((row) => row.includes(".conn."))) === JSON.stringify([`$KV.cotal_auth_${S}.conn.*.*.*.*`]),
  gen["service-callout-writer"]!.publish.filter((row) => row.includes(".conn.")));

// ---- 2. the grep tests over the aggregate -----------------------------------------------------
console.log("2. the 13.9 normative grep tests");
const CS_STREAM = /(EPF_|EPW_|EPJ_|EPR_|EPT_REQ_|EPT_|EPC_|KV_cotal_records_|KV_cotal_auth_)d32m/;
const allRows: { principal: string; row: string }[] = [];
for (const [principal, v] of Object.entries(gen)) for (const row of [...v.publish, ...v.subscribe]) allRows.push({ principal, row });

// (2a) consumer-name literalness — NO exceptions. The former auth-store name-wildcard
// enumeration family is GONE (sites 1-3, #8274): dynamic enumeration lives only in the sealed
// scanner profiles, whose complete literal consumer set is pinned in (2a') below.
{
  const bad: string[] = [];
  for (const { principal, row } of allRows) {
    const m = /^\$JS\.API\.CONSUMER\.(?:DURABLE\.)?(?:CREATE|INFO|MSG\.NEXT|DELETE)\.([^.]+)\.(.+)$/.exec(row);
    if (!m) continue;
    const name = m[2].split(".")[0];
    if (name.includes("*") || name.includes(">")) bad.push(`${principal}: ${row}`);
  }
  // NO profile holds a bare ephemeral-create form (`CONSUMER.CREATE.<stream>` with no tail).
  for (const { principal, row } of allRows) {
    if (/^\$JS\.API\.CONSUMER\.CREATE\.[^.]+$/.test(row)) bad.push(`${principal}: ${row} (a bare ephemeral-create form)`);
  }
  c("every consumer-name token is literal (NO exceptions; no bare ephemeral-create form anywhere)", bad.length === 0, bad);
}

// (2a') the 13.9 authority-stream consumer surface, mechanically COMPLETE (fact/distsys/security/
// engineer's a559d9c re-verify). Every CONSUMER verb AND `$JS.ACK` on either authority stream is
// pinned to its exact (principal, row): the three sealed consumers' own-name lifecycle across the
// auth and records scanner profiles (the sole DYNAMIC-ENUMERATION CREATE holders), the
// provisioner's pre-created records-READER durable
// (CREATE+DELETE only), and the read mediator's BIND on it (INFO/MSG.NEXT/ACK). The `oblig`-partition
// is ENFORCED at the seam, not sampled: recordReaderConfig REFUSES an authority-control kind (2a''
// below proves it), so no reader durable can exist over `oblig.` and the records scanner is the
// provable sole holder there. Any new holder, verb, or ACK on either stream fails HERE.
{
  const authorityConsumerRows = allRows.filter(({ row }) =>
    /^\$JS\.API\.CONSUMER\.[A-Z.]+\.KV_cotal_(?:auth|records)_d32m(?:\.|$)/.test(row) ||
    /^\$JS\.ACK\.KV_cotal_(?:auth|records)_d32m(?:\.|$)/.test(row));
  const actual = authorityConsumerRows.map(({ principal, row }) => `${principal}: ${row}`).sort();
  const READER_D = `rec_${UID}-g0-0`;
  const expected = [
    "auth-scanner: $JS.API.CONSUMER.CREATE.KV_cotal_auth_d32m.cotal-ledger-scan.$KV.cotal_auth_d32m.>",
    "auth-scanner: $JS.API.CONSUMER.INFO.KV_cotal_auth_d32m.cotal-ledger-scan",
    "auth-scanner: $JS.API.CONSUMER.MSG.NEXT.KV_cotal_auth_d32m.cotal-ledger-scan",
    "auth-scanner: $JS.API.CONSUMER.DELETE.KV_cotal_auth_d32m.cotal-ledger-scan",
    "records-scanner: $JS.API.CONSUMER.CREATE.KV_cotal_records_d32m.cotal-records-scan.$KV.cotal_records_d32m.oblig.>",
    "records-scanner: $JS.API.CONSUMER.INFO.KV_cotal_records_d32m.cotal-records-scan",
    "records-scanner: $JS.API.CONSUMER.MSG.NEXT.KV_cotal_records_d32m.cotal-records-scan",
    "records-scanner: $JS.API.CONSUMER.DELETE.KV_cotal_records_d32m.cotal-records-scan",
    "records-scanner: $JS.API.CONSUMER.CREATE.KV_cotal_records_d32m.cotal-manager-goalidx-scan.$KV.cotal_records_d32m.goalidx.manager.>",
    "records-scanner: $JS.API.CONSUMER.INFO.KV_cotal_records_d32m.cotal-manager-goalidx-scan",
    "records-scanner: $JS.API.CONSUMER.MSG.NEXT.KV_cotal_records_d32m.cotal-manager-goalidx-scan",
    "records-scanner: $JS.API.CONSUMER.DELETE.KV_cotal_records_d32m.cotal-manager-goalidx-scan",
    `provisioner-consumers: $JS.API.CONSUMER.CREATE.KV_cotal_records_d32m.${READER_D}.$KV.cotal_records_d32m.svc.jobsrv.>`,
    `provisioner-consumers: $JS.API.CONSUMER.DELETE.KV_cotal_records_d32m.${READER_D}`,
    `records-reader-bind: $JS.API.CONSUMER.INFO.KV_cotal_records_d32m.${READER_D}`,
    `records-reader-bind: $JS.API.CONSUMER.MSG.NEXT.KV_cotal_records_d32m.${READER_D}`,
    `records-reader-bind: $JS.ACK.KV_cotal_records_d32m.${READER_D}.>`,
  ].sort();
  c("the authority-stream consumer surface is EXACTLY three sealed consumers across two scanner profiles: records CREATE filters are only oblig.> + goalidx.manager.>, plus the provisioner's reader CREATE/DELETE and the read mediator's reader bind (INFO/NEXT/ACK); ACK included, nothing else",
    JSON.stringify(actual) === JSON.stringify(expected), actual);
}

// (2a'') the partition is ENFORCED at the reader-config SEAM, driven by the CANONICAL collection
// (panel + freelance a559d9c re-verify): the records scanner profile's two CREATE filters are
// confined to `oblig.>` and `goalidx.manager.>` by the complete equality above, and
// recordReaderConfig is an ALLOWLIST — it refuses every kind that is not a
// caller-readable record kind. Iterating AUTHORITY_KIND_DEFS (the same collection the registry is
// built from) proves the exclusion is by construction, not a hand-kept parallel list: a new
// authority def is covered automatically. Dual-token `lifecycle` admits deeper audit but head-guards.
{
  const tryReader = (subtree: string): boolean => {
    try { recordReaderConfig(S, { uid: UID, grantId: "g9", index: 0, subtree }); return true; } catch { return false; }
  };
  const pureAuthRefused = AUTHORITY_KIND_DEFS.filter((d) => !callerReadableRecordKind(d.kind))
    .every((d) => !tryReader(`$KV.cotal_records_${S}.${d.kind}.${EPJ}.>`));
  const svcOk = tryReader(`$KV.cotal_records_${S}.svc.${EPJ}.>`);                         // caller kind admits
  const unregisteredRefused = !tryReader(`$KV.cotal_records_${S}.futureauth.${EPJ}.>`);    // allowlist rejects
  const lifecycleHeadRefused = !tryReader(`$KV.cotal_records_${S}.lifecycle.u_abc.worker`) // dual-token head
    && !tryReader(`$KV.cotal_records_${S}.lifecycle.>`);
  const lifecycleAuditOk = tryReader(`$KV.cotal_records_${S}.lifecycle.u_abc.worker.${UID}.spec`); // audit detail
  c("recordReaderConfig is an ALLOWLIST driven by AUTHORITY_KIND_DEFS: refuses every pure-authority kind + unregistered kinds + the lifecycle authority head, admits caller kinds + the lifecycle audit detail",
    pureAuthRefused && svcOk && unregisteredRefused && lifecycleHeadRefused && lifecycleAuditOk);
}

// (2b) the complete STREAM.MSG.GET holder set is exactly the enumerated trusted list.
{
  const holders = new Set(allRows.filter(({ row }) => row.startsWith("$JS.API.STREAM.MSG.GET."))
    .map(({ principal, row }) => `${principal}:${row.slice("$JS.API.STREAM.MSG.GET.".length)}`));
  const expected = new Set([
    "canonicalizer:EPW_d32m",
    "mediator:KV_cotal_records_d32m", "mediator:EPF_d32m", "mediator:EPW_d32m",
    "cleaner:EPF_d32m",
    "commit:EPF_d32m", "commit:KV_cotal_records_d32m",
    // The self-mediated goal-writer carries the commit principal's two reads AND a third:
    // a bucket-blind leader read of the AUTHORITY store for its own gate row. It is the only
    // endpoint-side principal in this list that reads `KV_cotal_auth`, and it is listed here
    // so that fact is a reviewed entry rather than something a reader would have to derive.
    "goal-writer:EPF_d32m", "goal-writer:KV_cotal_records_d32m", "goal-writer:KV_cotal_auth_d32m",
    "auth-writer:KV_cotal_auth_d32m", "auth-writer:KV_cotal_records_d32m",
    "callout-replica:KV_cotal_auth_d32m", "callout-replica:KV_cotal_records_d32m", "callout-replica:KV_cotal_sessions_d32m",
    "service-callout-writer:KV_cotal_auth_d32m", "service-callout-writer:KV_cotal_records_d32m",
    "environment-admission-writer:KV_cotal_auth_d32m", "environment-admission-writer:KV_cotal_records_d32m",
    "environment-admission-index:KV_cotal_environment_managers_d32m",
    "auth-barrier:KV_cotal_auth_d32m", "auth-barrier:KV_cotal_records_d32m",
    "auth-connect-reader:KV_cotal_auth_d32m", "auth-connect-reader:KV_cotal_records_d32m",
    // The host issuer: the authority writer's two reads, the run-admission read, and (#2312) the
    // sessions-store read for user-mode attach redemption. Server-side only; no participant holds it.
    "remote-manager-issuer:KV_cotal_auth_d32m", "remote-manager-issuer:KV_cotal_records_d32m",
    "remote-manager-issuer:KV_cotal_admission_d32m", "remote-manager-issuer:KV_cotal_sessions_d32m",
    "barrier-executor:EPF_d32m",
    // The full production executor client (#29 piece 2): the settlement EPF read plus the
    // leader-served records-lease read its own code path performs. NO EPW (dead grant removed, b8803b2).
    "retirement-executor:EPF_d32m", "retirement-executor:KV_cotal_records_d32m",
    // P2 item 6: the session LEDGER reads its rows over a bucket-blind STREAM.MSG.GET — but ONLY on
    // the DEDICATED sessions bucket. It holds NO MSG.GET on KV_cotal_auth (creds/gates) or
    // KV_cotal_records: the dedicated bucket is the §13.9 subject-blindness structural fix. The
    // per-session SERVING credential holds no store read at all, so it is absent from this list.
    "session-ledger:KV_cotal_sessions_d32m",
    // The mint writer reads the same store for the §13.6 expiry sweep's leader-served walk, which
    // preserves the KV-Operation markers `keys()` filters out. It is the only sweeping principal.
    "auth-writer:KV_cotal_sessions_d32m",
  ]);
  c("the STREAM.MSG.GET holder set equals the enumerated trusted list exactly",
    holders.size === expected.size && [...holders].every((h) => expected.has(h)), [...holders].sort());
}

// (2b') EXACTLY ONE principal may hold BOTH sides of the goal fact chain. SPEC §13.9 splits the
// `.bind` leaf from the commit principal's `.result` and says so in the row itself ("no writer
// overlap"); the self-mediated goal-writer (P2 item 2) unions them ON PURPOSE, because a Model-B
// endpoint accepts and commits on one connection. That union is safe only while it is UNIQUE and
// only while neither holder can also forge a DECISION — so both halves are asserted here rather
// than left to the reader of a fixture. Assert the SET, not just the count: a second holder and a
// different single holder would tie on a count alone.
{
  const both = allRows.reduce((acc, { principal, row }) => {
    if (row.endsWith(".bind")) (acc[principal] ??= new Set()).add("bind");
    if (row.endsWith(".result")) (acc[principal] ??= new Set()).add("result");
    return acc;
  }, {} as Record<string, Set<string>>);
  const holders = Object.entries(both).filter(([, k]) => k.has("bind") && k.has("result")).map(([n]) => n).sort();
  const decOrQuar = allRows.filter(({ principal, row }) => holders.includes(principal) && /\.(dec|quar)\./.test(row));
  c("the goal-writer is the ONE principal holding both the `.bind` leaf and the `.result` terminal, and it can forge NO decision",
    JSON.stringify(holders) === JSON.stringify(["goal-writer"]) && decOrQuar.length === 0, { holders, decOrQuar });
}

// (2c) Direct-Get tails are fully qualified; the body-selected records pair is auth-path-only.
// RECORDED EXCEPTION, not a pass: the host issuer (`remote-manager-issuer`) predates this audit and
// carries five body-selected Direct-Gets, the writer's records pair it inherits plus its contract-store
// and run-admission reads. They are listed by exact row so the set cannot grow unreviewed; whether the
// EPC and admission reads should be subject-confined is an open question for that grant's owner.
const ISSUER_BODY_DIRECT_GET = new Set([
  "$JS.API.DIRECT.GET.KV_cotal_records_d32m",
  "$JS.API.DIRECT.GET.KV_cotal_records_d32m.>",
  "$JS.API.DIRECT.GET.EPC_d32m",
  "$JS.API.DIRECT.GET.KV_cotal_admission_d32m",
  "$JS.API.DIRECT.GET.KV_cotal_admission_d32m.>",
]);
{
  const bad: string[] = [];
  for (const { principal, row } of allRows) {
    const m = /^\$JS\.API\.DIRECT\.GET\.([^.]+)(?:\.(.+))?$/.exec(row);
    if (!m) continue;
    const stream = m[1], tail = m[2];
    const bodySelected = tail === undefined || tail === ">";
    if (!bodySelected) continue; // subject-appended, broker-confined
    if (principal === "remote-manager-issuer" && ISSUER_BODY_DIRECT_GET.has(row)) continue;
    if (stream !== "KV_cotal_records_d32m" || !["auth-writer", "auth-barrier", "environment-admission-writer", "callout-replica", "service-callout-writer"].includes(principal))
      bad.push(`${principal}: ${row}`);
  }
  c("body-selected Direct-Get exists ONLY as the auth path's records pair (every other tail fully qualified)", bad.length === 0, bad);
}

// (2d) cross-principal namespace disjointness on the EPF fact families — by real pattern
// INTERSECTION (C6), so a broadened fixture that SUBSUMES a foreign family fails the audit.
{
  const canonSubjects = gen["canonicalizer"].publish.filter((r) => r.startsWith("cotal."));
  const commitSubjects = gen["commit"].publish.filter((r) => r.startsWith("cotal."));
  const overlaps = canonSubjects.flatMap((a) => commitSubjects.filter((b) => subjectsOverlap(a, b)).map((b) => `${a} ∩ ${b}`));
  // WHAT THIS COMPARES TODAY, said exactly, because the label used to name three families the set
  // does not contain. `canonSubjects` resolves to ONE row — `cotal.<space>.epw.<e>.>` — since the
  // canonicalizer's builders emit its EPJ consumer rows plus the EPW work publish and nothing else.
  // The dec/quar/bind publish SPEC §13.4 gives the canonicalizer is not in any builder yet (see
  // the recorded gap in this file's header), so it cannot be on either side of this intersection.
  // The cell still earns its place — a builder broadened to an ancestor that SUBSUMES a foreign
  // family fails here, which is its stated purpose — but it is a subsumption guard over the rows
  // that exist, not the cross-family proof its old label advertised.
  c("the canonicalizer's subject rows and the commit principal's do not INTERSECT (today: the EPW work publish vs the five EPF commit families; subsumption caught, not just exact dupes)",
    overlaps.length === 0, { overlaps, canonSubjects, commitSubjects });
  // The commit families must not COVER a canonicalizer decision subject either (an open ancestor
  // `epf.<e>.>` would subsume `.dec.`/`.quar.` without containing the substring).
  const decQuar = [`cotal.${S}.epf.${EPJ}.dec.x`, `cotal.${S}.epf.${EPJ}.quar.x`];
  c("no commit row COVERS a canonicalizer dec/quar decision subject (ancestor-subsumption caught)",
    decQuar.every((d) => !commitSubjects.some((r) => subjectsOverlap(r, d))), commitSubjects);
  c("per-kind record writers stay disjoint (svc vs goal full-tail filters)",
    JSON.stringify(gen["recw-svc"]) !== JSON.stringify(gen["recw-goal"])
    && !gen["recw-svc"].publish.some((r) => subjectsOverlap(r, `cotal.${S}.epf.${EPJ}.goal.x.x.x.x.bind`)));
  c("the cleaner holds NO write authority (no subject publish, no $KV, no wrk) and the executor carries it instead",
    gen["cleaner"].publish.every((r) => r.startsWith("$JS.")) && gen["barrier-executor"].publish.some((r) => r.includes(".wrk.")));
  // C6 (fact): $JS. is not proof of non-write — NO principal may hold a destructive stream verb.
  const destructive = allRows.filter(({ row }) => DESTRUCTIVE_JS.test(row)).map(({ principal, row }) => `${principal}: ${row}`);
  c("NO principal holds a destructive JetStream stream verb (STREAM.PURGE / STREAM.DELETE / STREAM.MSG.DELETE)", destructive.length === 0, destructive);
  // (2e) the PLANE CLAIM key (#29 HIGH 3, SPEC 13.13): the barrier is its SOLE writer, at exact
  // arity — a `plane.>`/`plane.*` widen or a second holder would hand the cross-process
  // single-plane exclusion to another profile.
  const planeRows = allRows.filter(({ row }) => row.includes(".plane"));
  c("the plane-claim write surface is EXACTLY the barrier's one exact-arity row (no widen, no second holder)",
    JSON.stringify(planeRows) === JSON.stringify([{ principal: "auth-barrier", row: "$KV.cotal_auth_d32m.plane" }]), planeRows);
}

// ---- 3. the minted UNTRUSTED profiles hold nothing on control-surface resources ---------------
console.log("3. minted untrusted profiles (agent / observer / admin)");
const auth = await createSpaceAuth(S);
const decode = (creds: string): { pub: string[]; sub: string[] } => {
  const jwt = /BEGIN NATS USER JWT-+\s+(\S+)/.exec(creds)![1];
  const payload = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  const nats = (JSON.parse(Buffer.from(payload, "base64").toString()) as { nats: { pub: { allow: string[] }; sub: { allow: string[] } } }).nats;
  return { pub: nats.pub.allow ?? [], sub: nats.sub.allow ?? [] };
};
const untrusted: Record<string, { pub: string[]; sub: string[] }> = {
  agent: decode(await mintCreds(auth, newIdentity(), "agent", { principal: { owner: "u_abc", actor: "cli" }, endpointCapabilities: [cap], lifecycleUid: UID })),
  observer: decode(await mintCreds(auth, newIdentity(), "observer", { principal: { owner: "u_abc", actor: "obs" } })),
  admin: decode(await mintCreds(auth, newIdentity(), "admin", { principal: { owner: "u_abc", actor: "adm" } })),
};
// The ONE deliberate untrusted-profile read on a control-surface stream (P2 item 1, 1c): the
// §13.7 CONTRACT store fetch, EXACTLY the epc-subject-scoped Direct Get row the agent baseline
// mints. Safe by the store's construction — content-addressed public artifacts (schemas /
// manifests / cluster documents; no secrets, no authority rows), create-only with
// deny_delete/deny_purge, verify-on-read as the tamper boundary — and by the row's shape: the
// subject-scoped form reads epc subjects only, never another stream's bodies. Any OTHER read
// verb, any broader Direct Get form, and every non-EPC stream stay prohibited below.
const EPC_FETCH_ROW = `$JS.API.DIRECT.GET.EPC_${S}.cotal.${S}.epc.>`;
for (const [profile, rows] of Object.entries(untrusted)) {
  const reach = [...rows.pub, ...rows.sub].filter((r) =>
    r !== EPC_FETCH_ROW && CS_STREAM.test(r) && /(CONSUMER\.CREATE|CONSUMER\.MSG\.NEXT|DIRECT\.GET|STREAM\.MSG\.GET)/.test(r));
  c(`${profile}: no CONSUMER.CREATE/MSG.NEXT/DIRECT.GET/STREAM.MSG.GET on any control-surface stream (sole exemption: the epc-subject-scoped store fetch)`, reach.length === 0, reach);
  const kvWrites = rows.pub.filter((r) => r.startsWith("$KV.cotal_records_d32m") || r.startsWith("$KV.cotal_auth_d32m"));
  c(`${profile}: no records/auth KV write rows`, kvWrites.length === 0, kvWrites);
}
// The agent's ep reach = its minted caller rows PLUS the normative Appendix-B baseline
// (wildcard describe + delivery join/leave/list + the self-mode lifecycle set: stop, the native
// participation opt-in (SPEC "Native personal participation"), the turn relay and its unconfirmed
// handoff report, and caller-bound run-answer), pinned EXACTLY here so a widened baseline (or a stray extra
// row) fails this audit, not just the grants smoke.
const BASELINE_PUB = [
  `cotal.${S}.ep.one.*.describe.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.one.delivery.join.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.one.delivery.leave.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.one.delivery.list.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.one.manager.stop.self.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.one.manager.turn-participate.self.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.one.manager.turn-pending.self.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.one.manager.turn-yield.self.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.one.manager.turn-unconfirmed.self.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.one.manager.run-answer.self.u_abc.cli.${UID}.*`,
  `cotal.${S}.ep.prin-reply.agent.u_abc.cli.${UID}.*.*.*.*.*`,
];
c("the agent's control-surface reach is exactly its caller rows + the Appendix-B baseline (request/journal publish, own reply read and SPEC §13.21 principal reply publish)",
  untrusted.agent.pub.filter((r) => r.includes(".ep.") || r.includes(".epj.")).every((r) => gen["caller"].publish.includes(r) || BASELINE_PUB.includes(r))
  && BASELINE_PUB.every((r) => untrusted.agent.pub.includes(r))
  && untrusted.agent.sub.filter((r) => r.includes(".ep.reply.")).every((r) => gen["caller"].subscribe.includes(r)),
  untrusted.agent.pub.filter((r) => (r.includes(".ep.") || r.includes(".epj.")) && !gen["caller"].publish.includes(r) && !BASELINE_PUB.includes(r)));

// ---- 4. the #29 piece-3 rail profiles: requester mint + listener, pinned EXACTLY ---------------
// The rail moved off `ctl.auth-admin` onto the `ep` surface (#350: §13.11's hard cut is normative
// and admits no carve-out). Every literal below is spelled out in the GRAMMAR rather than built by
// calling the same helper the code calls — a matrix audit that asks the builder whether it agrees
// with itself proves nothing. The uids are minted so the arity and token classes are real.
console.log("4. the auth endpoint rail profiles (piece 3)");
{
  const T = { owner: "local", actor: "w1", lifecycleUid: mintLifecycleUid() };
  const CALLER = { owner: "local", actor: "mgr0", uid: mintLifecycleUid() };
  const req = decode(await mintCreds(auth, newIdentity(), "retirement-requester", {
    retirementRequester: { ...CALLER, target: T },
  }));
  c("the retirement-requester mint is EXACTLY its own exact-mode request subject + the describe wildcard + the epc direct-get row + own reply-plane filter + inbox (no store WRITE, no executing right)",
    JSON.stringify(req.pub) === JSON.stringify([
      `cotal.${S}.ep.one.auth.retire-lifecycle.exact.${T.owner}.${T.actor}.${T.lifecycleUid}.${CALLER.owner}.${CALLER.actor}.${CALLER.uid}.*`,
      `cotal.${S}.ep.one.*.describe.${CALLER.owner}.${CALLER.actor}.${CALLER.uid}.*`,
      `$JS.API.DIRECT.GET.EPC_${S}.cotal.${S}.epc.>`,
    ])
    && req.sub.length === 2
    && req.sub[0] === `cotal.${S}.ep.reply.*.*.*.${CALLER.owner}.${CALLER.actor}.${CALLER.uid}.*`
    && req.sub[1]!.startsWith("_INBOX_"),
    req);
  c("the requester's TARGET is grant-pinned: it cannot ask to retire a DIFFERENT incarnation (the target triple is literal, only the nonce wildcards)",
    req.pub[0] === `cotal.${S}.ep.one.auth.retire-lifecycle.exact.${T.owner}.${T.actor}.${T.lifecycleUid}.${CALLER.owner}.${CALLER.actor}.${CALLER.uid}.*`
    && req.pub[0]!.includes(`.exact.${T.owner}.${T.actor}.${T.lifecycleUid}.`)
    && (req.pub[0]!.match(/\*/g) ?? []).length === 1 && req.pub[0]!.endsWith(".*"));
  const RESP = { instanceId: mintLifecycleUid(), epoch: 0 };
  const listener = authAdminListenerGrants(S, CONN, RESP);
  c("the auth listener grant is EXACTLY the serve-egress rows (both reply rails, events, timer schedule, records) + $JS.API.INFO + the ONE serve-gate read + inbox, subscribing only the queue-qualified class rail on both rails plus the derived describe rows and the epoch-pinned timer fire",
    JSON.stringify(listener) === JSON.stringify({
      publish: [
        `cotal.${S}.ep.reply.auth.${RESP.instanceId}.0.*.*.*.*`,
        `cotal.${S}.ep.v1.reply.auth.${RESP.instanceId}.0.*.*.*.*.*`,
        `cotal.${S}.epe.auth.${RESP.instanceId}.0.>`,
        `cotal.${S}.ept.auth.${RESP.instanceId}.0.*.schedule`,
        `cotal.${S}.epr.auth.${RESP.instanceId}.0.>`,
        "$JS.API.INFO",
        `$JS.API.STREAM.MSG.GET.KV_cotal_auth_${S}`,
      ],
      subscribe: [
        `cotal.${S}.ep.one.auth.retire-lifecycle.> auth`,
        `cotal.${S}.ep.all.auth.retire-lifecycle.>`,
        `cotal.${S}.ep.inst.auth.${RESP.instanceId}.retire-lifecycle.>`,
        `cotal.${S}.ep.v1.one.auth.retire-lifecycle.> auth`,
        `cotal.${S}.ep.v1.all.auth.retire-lifecycle.>`,
        `cotal.${S}.ep.v1.inst.auth.${RESP.instanceId}.retire-lifecycle.>`,
        ...["label-add", "label-remove", "label-set", "label-claim", "label-list", "label-list-many", "label-purge"].flatMap(command => [
          `cotal.${S}.ep.one.auth.${command}.> auth`,
          `cotal.${S}.ep.all.auth.${command}.>`,
          `cotal.${S}.ep.inst.auth.${RESP.instanceId}.${command}.>`,
          `cotal.${S}.ep.v1.one.auth.${command}.> auth`,
          `cotal.${S}.ep.v1.all.auth.${command}.>`,
          `cotal.${S}.ep.v1.inst.auth.${RESP.instanceId}.${command}.>`,
        ]),
        `cotal.${S}.ep.one.auth.describe.> auth`,
        `cotal.${S}.ep.all.auth.describe.>`,
        `cotal.${S}.ep.inst.auth.${RESP.instanceId}.describe.>`,
        `cotal.${S}.ep.v1.one.auth.describe.> auth`,
        `cotal.${S}.ep.v1.all.auth.describe.>`,
        `cotal.${S}.ep.v1.inst.auth.${RESP.instanceId}.describe.>`,
        `cotal.${S}.ept.auth.${RESP.instanceId}.0.*.fire`,
        `_INBOX_${CONN}.>`,
      ],
    }), listener);
  // THIS CELL EXISTS BECAUSE ITS PREDECESSOR WAS VACUOUS: it asserted a PLAIN subject row while its
  // own name claimed "queue-qualified", and passed 55/55 asserting the opposite of what it said.
  // The class rail's whole protection is that no credential may PLAIN-subscribe it (a plain row
  // sees every request's nonce), so the qualification is the security property, not a formatting
  // detail — and a runtime `queue:` option does not substitute: it binds the process, not the cred.
  c("the class-rail subscribe row is QUEUE-QUALIFIED (the NATS `<subject> <queue>` form) — a plain row would see every nonce",
    listener.subscribe.some((r) => r.startsWith(`cotal.${S}.ep.one.auth.`) && / auth$/.test(r))
    && !listener.subscribe.some((r) => r.startsWith(`cotal.${S}.ep.one.`) && !r.includes(" ")));
  c("the class-rail grant is PER-COMMAND, never a cross-command endpoint wildcard",
    !listener.subscribe.some((r) => r.startsWith(`cotal.${S}.ep.one.auth.>`)));
  // The self-forge closure SURVIVES the rail change, in the stronger form the ep grammar allows:
  // on `ctl` the request and reply shared one subtree, so the check was "no publish row reaches a
  // bare request subject". Here the planes are disjoint (reply/event/timer-schedule/record egress
  // vs. the request planes), so the equivalent is that no publish row touches the REQUEST plane
  // (`ep.one`/`ep.all`/`ep.inst`, either rail) at all — the serve-egress rows (`epe`/`ept`/`epr`)
  // are egress planes the requester never reads, not a request subject.
  c("the listener publish CANNOT reach a request subject (self-forge closed by the GRAMMAR): no publish row touches the ep.(one|all|inst) request plane on either rail",
    !listener.publish.some((r) => /\.ep(\.v1)?\.(one|all|inst)\./.test(r)));
  c("the listener's reply publish is instance- and epoch-PINNED (only the caller suffix spans)",
    listener.publish.some((r) => r.startsWith(`cotal.${S}.ep.reply.auth.${RESP.instanceId}.0.`))
    && !listener.publish.some((r) => /\.ep\.reply\.(\*|>)/.test(r)));
  c("the listener holds NO consumer authority and NO KV write anywhere",
    listener.publish.every((r) => !r.includes("CONSUMER.") && !r.startsWith("$KV.")));
}

// ---- 5. the endpoint-evictor profile (P2 item 3, slice 3a): scoped delivery-admin, pinned EXACTLY -
console.log("5. the endpoint-evictor profile (P2 item 3): a re-registration's verify-evict caller");
{
  const evId = newIdentity();
  const ev = decode(await mintCreds(auth, evId, "endpoint-evictor", {}));
  const rail = `cotal.${S}.ctl.delivery-admin.${DEV_OWNER}.${evId.id}`;
  c("the endpoint-evictor mint is EXACTLY its OWN delivery-admin request + $JS.API.INFO, own reply + inbox (no lease/presence/store/consumer/KV/executing right)",
    JSON.stringify(ev.pub) === JSON.stringify([rail, "$JS.API.INFO"])
    && ev.sub.length === 2 && ev.sub[0] === `${rail}.reply.>` && ev.sub[1]!.startsWith("_INBOX_"),
    ev);
  c("the endpoint-evictor is NARROWER than supervisor: NO lease, presence, chat/inst/svc, consumer, or KV write anywhere",
    ev.pub.every((r) => r === rail || r === "$JS.API.INFO")
    && !ev.pub.some((r) => r.includes("CONSUMER.") || r.startsWith("$KV.") || r.includes(".chat.") || r.includes(".inst.") || r.includes(".svc.") || r.toUpperCase().includes("LEASE") || r.includes(".presence.")));
}

// ---- 6. raw driver: one journal and run-owned writes, no broker-wide reads ------------------
console.log("6. the raw run-driver credential");
{
  const RUN = "run-aa11", TK = "tk0001", IID = "i".repeat(26), EPOCH = 3;
  const pin = { endpoint: EP, runId: RUN, takeoverId: TK, instanceId: IID, epoch: EPOCH };
  const g = runDriverGrants(S, pin, CONN);
  c("the raw driver holds exactly its own journal/replay and record writes",
    JSON.stringify(g) === JSON.stringify({
      publish: [
        `cotal.${S}.wfj.${RUN}`,
        `$JS.API.CONSUMER.CREATE.WFJ_${S}.wfj_${RUN}_${TK}.cotal.${S}.wfj.${RUN}`,
        `$JS.API.CONSUMER.INFO.WFJ_${S}.wfj_${RUN}_${TK}`,
        `$JS.API.CONSUMER.MSG.NEXT.WFJ_${S}.wfj_${RUN}_${TK}`,
        `$JS.ACK.WFJ_${S}.wfj_${RUN}_${TK}.>`,
        `$JS.API.CONSUMER.DELETE.WFJ_${S}.wfj_${RUN}_${TK}`,
        `$KV.cotal_records_${S}.run.${EP}.${RUN}.>`,
        `$KV.cotal_records_${S}.program.${EP}.${RUN}`,
        `$KV.cotal_records_${S}.notice.${EP}.${RUN}.>`,
        `$KV.cotal_records_${S}.migration.${EP}.${RUN}.>`,
        "$JS.API.INFO",
      ],
      subscribe: [`_INBOX_${CONN}.>`],
    }), g);
  c("no raw driver row holds a point read, checkpoint write, chat consumer or registry authority",
    g.publish.every((row) => !row.includes("STREAM.MSG.GET") && !row.includes("DIRECT.GET")
      && !row.includes(".cp.") && !row.includes("CHAT_") && !row.includes("cotal_channels_") && !row.includes("cotal_members_")), g);
  const minted = decode(await mintCreds(auth, newIdentity(), "run-driver", { runDriver: pin }));
  c("mintCreds(run-driver) emits the narrow builder and only its own reply inbox",
    JSON.stringify(minted.pub) === JSON.stringify(g.publish) && minted.sub.length === 1 && minted.sub[0]!.startsWith("_INBOX_"), minted);
}

// Host residuals are explicit here; the driver receives no connection carrying these rows.
console.log("6b. the trusted run-mediator profile: operations stay on the host");
{
  const RUN = "run-aa11", TK = "tk0001", IID = "i".repeat(26), EPOCH = 3;
  const g = runMediatorGrants(S, { endpoint: EP, runId: RUN, takeoverId: TK, instanceId: IID, epoch: EPOCH }, CONN);
  // The caller triple is DERIVED from the run id; spell the derivation out rather than call it.
  const h = createHash("sha256").update(RUN, "utf8").digest("hex");
  const cO = DEV_OWNER, cA = `wf_${h.slice(0, 12)}`, cU = h.slice(12, 38);
  c("the run-driver caller triple is the run id's own digest (owner local, actor wf_<12 hex>, uid <26 hex>)",
    JSON.stringify(runDriverCaller(RUN)) === JSON.stringify({ owner: cO, actor: cA, uid: cU }), runDriverCaller(RUN));
  c("the run-mediator mint is EXACTLY its journal replay + run-pinned records + checkpoint plane + channel/presence reads + conclave registries + the admission read + its own manager rails + the store fetch, and nothing else",
    JSON.stringify(g) === JSON.stringify({
      publish: [
        `$JS.API.CONSUMER.CREATE.WFJ_${S}.wfj_${RUN}_${TK}.cotal.${S}.wfj.${RUN}`,
        `$JS.API.CONSUMER.INFO.WFJ_${S}.wfj_${RUN}_${TK}`,
        `$JS.API.CONSUMER.MSG.NEXT.WFJ_${S}.wfj_${RUN}_${TK}`,
        `$JS.ACK.WFJ_${S}.wfj_${RUN}_${TK}.>`,
        `$JS.API.CONSUMER.DELETE.WFJ_${S}.wfj_${RUN}_${TK}`,
        `$KV.cotal_records_${S}.run.${EP}.${RUN}.>`,
        `$KV.cotal_records_${S}.program.${EP}.${RUN}`,
        `$KV.cotal_records_${S}.notice.${EP}.${RUN}.>`,
        `$KV.cotal_records_${S}.migration.${EP}.${RUN}.>`,
        `$KV.cotal_records_${S}.cp.${EP}.>`,
        `$JS.API.STREAM.MSG.GET.KV_cotal_records_${S}`,
        `cotal.${S}.epf.${EP}.cp.>`,
        `$JS.API.STREAM.MSG.GET.EPF_${S}`,
        `cotal.${S}.ept.${EP}.${IID}.${EPOCH}.*.schedule`,
        `$JS.API.STREAM.MSG.GET.EPT_${S}`,
        `$JS.API.STREAM.INFO.CHAT_${S}`,
        `$JS.API.STREAM.MSG.GET.CHAT_${S}`,
        `$JS.API.CONSUMER.CREATE.CHAT_${S}.>`,
        `$JS.API.CONSUMER.INFO.CHAT_${S}.>`,
        `$JS.API.CONSUMER.MSG.NEXT.CHAT_${S}.>`,
        `$JS.ACK.CHAT_${S}.>`,
        `$JS.API.CONSUMER.DELETE.CHAT_${S}.>`,
        `$JS.API.STREAM.INFO.KV_cotal_presence_${S}`,
        `$JS.API.CONSUMER.CREATE.KV_cotal_presence_${S}.>`,
        `$JS.API.CONSUMER.INFO.KV_cotal_presence_${S}.>`,
        `$JS.API.CONSUMER.DELETE.KV_cotal_presence_${S}.>`,
        "$JS.FC.>",
        `$KV.cotal_channels_${S}.>`,
        `$JS.API.STREAM.MSG.GET.KV_cotal_channels_${S}`,
        `$KV.cotal_members_${S}.>`,
        `$JS.API.STREAM.MSG.GET.KV_cotal_members_${S}`,
        `$JS.API.STREAM.MSG.GET.KV_cotal_acl_${S}`,
        `cotal.${S}.ep.one.*.describe.${cO}.${cA}.${cU}.*`,
        `cotal.${S}.ep.one.${EP}.spawn.${cO}.${cA}.${cU}.*`,
        `cotal.${S}.ep.one.${EP}.inspect.${cO}.${cA}.${cU}.*`,
        `cotal.${S}.ep.one.${EP}.turn.owner.${cO}.${cO}.${cA}.${cU}.*`,
        `cotal.${S}.ep.one.${EP}.cancel.${cO}.${cA}.${cU}.*`,
        `cotal.${S}.ep.one.${EP}.despawn.owner.${cO}.${cO}.${cA}.${cU}.*`,
        `$JS.API.DIRECT.GET.EPC_${S}.cotal.${S}.epc.>`,
        // SPEC 14.8: the run's admission and revocation state, leader-served, read before every
        // channel effect. A read only; the writer is the per-run `run-admitter`.
        `$JS.API.STREAM.MSG.GET.KV_cotal_admission_${S}`,
        "$JS.API.INFO",
      ],
      subscribe: [`cotal.${S}.ep.reply.*.*.*.${cO}.${cA}.${cU}.*`, `_INBOX_${CONN}.>`],
    }), g);
  const rows = [...g.publish, ...g.subscribe];
  c("NO consumer verb and NO ACK on the records or auth authority streams: its enumeration of notices and migrations is a consumer-free STREAM.MSG.GET walk",
    !rows.some((r) => /^\$JS\.API\.CONSUMER\.[A-Z.]+\.KV_cotal_(?:auth|records)_/.test(r) || /^\$JS\.ACK\.KV_cotal_(?:auth|records)_/.test(r)), rows);
  c("NO bare ephemeral-create form anywhere (the settle watcher polls the fact; it binds no EPF consumer)",
    !rows.some((r) => /^\$JS\.API\.CONSUMER\.CREATE\.[^.]+$/.test(r)), rows);
  c("NO read of the journal stream except through its own filtered replay durable (no STREAM.MSG.GET / DIRECT.GET on WFJ)",
    !rows.some((r) => /^\$JS\.API\.(?:STREAM\.MSG\.GET|DIRECT\.GET)\.WFJ_/.test(r)), rows);
  c("NO destructive stream verb, NO auth-store read, NO goal fact publish, NO epj submission, NO chat publish",
    !rows.some((r) => DESTRUCTIVE_JS.test(r) || r.includes("KV_cotal_auth_") || /\.epf\.[^.]+\.goal\./.test(r) || r.includes(".epj.") || /\.chat\./.test(r)), rows);
  const other = runMediatorGrants(S, { endpoint: EP, runId: "run-bb22", takeoverId: TK, instanceId: IID, epoch: EPOCH }, CONN);
  const runPinned = (rs: string[]) => rs.filter((r) => r.includes(RUN) || r.includes("run-bb22"));
  c("a second run's credential shares NO run-pinned row (journal, replay durable, run/program/notice/migration records, caller rails) with the first",
    runPinned(other.publish).every((r) => !g.publish.includes(r)) && runPinned([...other.subscribe]).every((r) => !g.subscribe.includes(r))
    && !other.publish.some((r) => r.includes(cA)) && runPinned(g.publish).length === 9,
    { mine: runPinned(g.publish), theirs: runPinned(other.publish) });
  c("the takeover id is pinned: a different attempt names a different replay durable and this one is refused a foreign one",
    !runMediatorGrants(S, { endpoint: EP, runId: RUN, takeoverId: "tk0002", instanceId: IID, epoch: EPOCH }, CONN).publish.some((r) => r.includes(`wfj_${RUN}_${TK}`)));
  c("the timer schedule row is pinned to THIS attempt's instance and epoch (a resumed attempt mints its own)",
    g.publish.filter((r) => r.includes(".ept.")).length === 1 && g.publish.some((r) => r === `cotal.${S}.ept.${EP}.${IID}.${EPOCH}.*.schedule`)
    && !runMediatorGrants(S, { endpoint: EP, runId: RUN, takeoverId: TK, instanceId: IID, epoch: EPOCH + 1 }, CONN).publish.includes(`cotal.${S}.ept.${EP}.${IID}.${EPOCH}.*.schedule`));
  const minted = decode(await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: { endpoint: EP, runId: RUN, takeoverId: TK, instanceId: IID, epoch: EPOCH } }));
  c("mintCreds(run-mediator) emits exactly the builder's rows (the inbox keyed on the connection nkey)",
    JSON.stringify(minted.pub) === JSON.stringify(g.publish) && minted.sub.length === 2 && minted.sub[0] === g.subscribe[0] && minted.sub[1]!.startsWith("_INBOX_"), minted);
  const refused = await mintCreds(auth, newIdentity(), "run-mediator", {}).then(() => undefined, (e: Error) => e.message);
  c("and refuses to mint without the run/takeover/instance pin", typeof refused === "string" && refused.includes("opts.runMediator"), refused);
  c("the driver holds NO write on the answer record: an answer is filed by a resolver under the operator profile, and the driver only reads the one a settle names",
    !g.publish.some((r) => r.includes(`.answer.`)), g.publish);
}

// ---- 7. the run-operator profile (SPEC 14.3): one served read or answer, pinned EXACTLY -------------
// Two forms of one profile: a READ (run-status, run-ps, and the first half of run-answer) holds the
// records point read and, when a run is named, that run's replay durable, and NOTHING it can write;
// an ANSWER (the second half of run-answer) is minted for ONE checkpoint token, found by the read,
// and holds that pause's answer record, its checkpoint status, its settle fact, and the fact read
// the settle's convergence performs. Every other read a served call could make is absent from both,
// and no answering row spans a second pause.
console.log("7. the run-operator profile (SPEC 14.3): a read form and an answering form");
{
  const RUN = "run-cc33", TK = "tk0009", TOKEN = "t".repeat(43);
  const read = runOperatorGrants(S, { endpoint: EP, runId: RUN, takeoverId: TK }, CONN);
  const replay = [
    `$JS.API.CONSUMER.CREATE.WFJ_${S}.wfj_${RUN}_${TK}.cotal.${S}.wfj.${RUN}`,
    `$JS.API.CONSUMER.INFO.WFJ_${S}.wfj_${RUN}_${TK}`,
    `$JS.API.CONSUMER.MSG.NEXT.WFJ_${S}.wfj_${RUN}_${TK}`,
    `$JS.ACK.WFJ_${S}.wfj_${RUN}_${TK}.>`,
    `$JS.API.CONSUMER.DELETE.WFJ_${S}.wfj_${RUN}_${TK}`,
  ];
  c("a READ of one run is EXACTLY the records point read + that run's replay durable + INFO, and nothing it can write",
    JSON.stringify(read) === JSON.stringify({
      publish: [`$JS.API.STREAM.MSG.GET.KV_cotal_records_${S}`, `$JS.API.STREAM.MSG.GET.KV_cotal_admission_${S}`, ...replay, "$JS.API.INFO"],
      subscribe: [`_INBOX_${CONN}.>`],
    }), read);
  const list = runOperatorGrants(S, { endpoint: EP, takeoverId: TK }, CONN);
  c("a run-ps (no run named) holds the records point read, the batched records Direct Get and INFO: no replay durable of any run, since a durable name is one token no pattern spans",
    JSON.stringify(list.publish) === JSON.stringify([
      `$JS.API.STREAM.MSG.GET.KV_cotal_records_${S}`,
      `$JS.API.DIRECT.GET.KV_cotal_records_${S}`,
      `$JS.API.STREAM.MSG.GET.KV_cotal_admission_${S}`,
      "$JS.API.INFO",
    ]), list.publish);
  const ans = runOperatorGrants(S, { endpoint: EP, takeoverId: TK, answers: { token: TOKEN } }, CONN);
  c("an ANSWER of one pause is EXACTLY the records point read + THAT token's answer record, checkpoint status and settle fact + the EPF fact read + INFO: no replay row, and no row that spans a second token",
    JSON.stringify(ans.publish) === JSON.stringify([
      `$JS.API.STREAM.MSG.GET.KV_cotal_records_${S}`,
      `$JS.API.STREAM.MSG.GET.KV_cotal_admission_${S}`,
      `$KV.cotal_records_${S}.answer.${EP}.${TOKEN}.>`, `$KV.cotal_records_${S}.cp.${EP}.${TOKEN}.>`, `cotal.${S}.epf.${EP}.cp.${TOKEN}`, `$JS.API.STREAM.MSG.GET.EPF_${S}`,
      "$JS.API.INFO",
    ]), ans.publish);
  const otherTok = runOperatorGrants(S, { endpoint: EP, takeoverId: TK, answers: { token: "u".repeat(43) } }, CONN);
  c("an answer minted for another pause shares NO write row with this one (the token pins every write)",
    !ans.publish.filter((r) => r.includes(TOKEN)).some((r) => otherTok.publish.includes(r)) && ans.publish.filter((r) => r.includes(TOKEN)).length === 3, { mine: ans.publish, theirs: otherTok.publish });
  c("neither form holds a journal publish, a run or program record write, a consumer verb on the records store, a destructive stream verb, or an endpoint-wide `cp`/`answer`/settle row",
    [...read.publish, ...ans.publish].every((r) => !/^cotal\.[^.]+\.wfj\./.test(r) && !/\.(?:run|program)\./.test(r) && !/^\$JS\.API\.CONSUMER\.[A-Z.]+\.KV_cotal_records_/.test(r) && !DESTRUCTIVE_JS.test(r)
      && !/\.(?:cp|answer)\.[^.]+\.>$/.test(r) && !/\.epf\.[^.]+\.cp\.>$/.test(r)), { read: read.publish, ans: ans.publish });
  const badTok = (() => { try { runOperatorGrants(S, { endpoint: EP, takeoverId: TK, answers: { token: "not a token" } }, CONN); return undefined; } catch (e) { return (e as Error).message; } })();
  c("an answering form with a malformed token is refused at the builder (the token is a subject token, never interpolated unchecked)", typeof badTok === "string" && badTok.includes("checkpoint token"), badTok);
  const minted = decode(await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: EP, takeoverId: TK, answers: { token: TOKEN } } }));
  c("mintCreds(run-operator) emits exactly the builder's rows (the inbox keyed on the connection nkey)",
    JSON.stringify(minted.pub) === JSON.stringify(ans.publish) && minted.sub.length === 1 && minted.sub[0]!.startsWith("_INBOX_"), minted);
}

console.log(fail === 0 ? `\nD32 MATRIX AUDIT OK ✅  (${ok} passed, ${fail} failed)` : `\nD32 MATRIX AUDIT FAILED ❌  (${ok} passed, ${fail} failed)`);
if (fail > 0) process.exit(1);
