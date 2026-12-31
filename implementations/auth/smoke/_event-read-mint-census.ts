import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  admissionMediatorGrants, chatStream, DEV_OWNER, epgateKey, eventChannel, eventPayloadStream, eventPayloadSubject, GOVERN_HEAD,
  historyReaderConsumer, permissionsFor, recordAtomicKey, RECORD_KINDS, recordSpecKey, REGISTRY_ENDPOINT, retirementCleanerGrants,
  subjectPatternCovers, subjectsOverlap, type MintOpts, type Profile,
} from "@cotal-ai/core";
import { bare, binScripts, binSources, listDiff, shippedSources, usesOf, type Parsed } from "../../../bin/smoke/_mint-source-census.js";
import { PROFILE_MINTS, SWEEP_ENDPOINT, SWEEP_EPOCH, SWEEP_IID, SWEEP_PRINCIPAL, SWEEP_SPACE, SWEEP_UID } from "../../../packages/core/smoke/_profile-permissions.js";
import { authAdminListenerGrants } from "../src/auth-admin.js";
import { AUTH_SERVICE_ENDPOINT } from "../src/auth-service-contract.js";
import {
  authorityBarrierGrants, authorityWriterGrants, calloutReplicaGrants, platformReadinessGrants, registrationExecutorGrants,
  remoteManagerIssuerGrants, serviceCalloutWriterGrants, serviceHostDiscoveryGrants, serviceHostEffectGrants,
} from "../src/authority-client.js";
import { authConnectReaderGrants } from "../src/connect-reader.js";
import { displayLabelStoreGrants } from "../src/display-label-service.js";
import { drainApplierGrants, drainCancellerGrants, drainReconcilerGrants } from "../src/drain-repair.js";
import { authorityScannerGrants } from "../src/ledger-scanner.js";
import { managerEndGrants } from "../src/manager-end.js";
import { managerKeysSinceGrants } from "../src/manager-keys.js";
import { managerTransferStoreGrants } from "../src/manager-transfer-store.js";
import { readRemovalGrants } from "../src/policy-read-steps.js";
import { recordsScannerGrants } from "../src/records-scanner.js";
import { retirementExecutorClientGrants } from "../src/retirement-cleaner.js";
import { serviceCallerPayloadBootstrapGrants } from "../src/service-caller-payload-bootstrap.js";
import { intentIndexKey, intentKey } from "../src/service-host-kernel.js";
import { spawnRoutingObservationGrants } from "../src/spawn-routing-observation.js";
import { toolResultRevocationWriterGrants, toolResultSnapshotReaderGrants, toolResultStoreCreationGrants } from "../src/tool-result-prerequisites.js";

/** An agent of an owner that no login below belongs to. */
const FOREIGN = { owner: `u_${"b".repeat(26)}`, actor: "worker" };
const NAME = eventChannel(FOREIGN);
const DETAILS = eventPayloadSubject(SWEEP_SPACE, FOREIGN.owner, FOREIGN.actor);
const STREAM = eventPayloadStream(SWEEP_SPACE);
/** The requests that return this agent's stored tool details. `*` stands for any consumer name. */
const STORED = [
  `$JS.API.CONSUMER.CREATE.${STREAM}`, `$JS.API.CONSUMER.CREATE.${STREAM}.*`, `$JS.API.CONSUMER.CREATE.${STREAM}.*.${DETAILS}`,
  `$JS.API.CONSUMER.DURABLE.CREATE.${STREAM}.*`, `$JS.API.CONSUMER.MSG.NEXT.${STREAM}.${historyReaderConsumer("somebody_else", 0)}`,
  `$JS.API.STREAM.MSG.GET.${STREAM}`, `$JS.API.DIRECT.GET.${STREAM}`, `$JS.API.DIRECT.GET.${STREAM}.${DETAILS}`, `$JS.API.STREAM.SNAPSHOT.${STREAM}`,
];
/** The requests that make, change or restore a stream. */
const STREAM_SETUP = ["CREATE", "UPDATE", "RESTORE"];
const SET_UP = STREAM_SETUP.map((verb) => `$JS.API.STREAM.${verb}.*`);
const VIA_STREAM = "stored, through a stream it sets up";

/** A login with stream setup rights can reach stored tool details because a stream can copy another stream. */
const READER_GROUPS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "Reads by its own rows": {
    admin: "live and stored",
    "agent with the exact name": "live and stored",
    "person with the exact name": "live and stored",
    "governed observer with the exact name": "live and stored",
    "backup of the stream": "stored",
  },
  // A login is inside the boundary only when the process that holds it is run by the space's host and already holds the space's signing key, or may by its own job already read every stored message of that kind.
  "Held by the host": {
    provisioner: VIA_STREAM,
    restore: VIA_STREAM,
    "host: auth writer": VIA_STREAM,
    "host: remote manager issuer": VIA_STREAM,
    "host: service callout writer": VIA_STREAM,
    "host: display label store": VIA_STREAM,
    "host: tool result store creation": VIA_STREAM,
    "host: manager transfer store": VIA_STREAM,
  },
  "Stream setup outside the host boundary": {
    "channel-writer": VIA_STREAM,
    delivery: VIA_STREAM,
    // Released Managers create their own stream with this login; the host makes and checks that stream before it signs, and the server refuses a create that differs from an existing stream.
    "transfer-reader": VIA_STREAM,
  },
};

interface Side { allow?: string[]; deny?: string[] }
interface Permissions { pub?: Side; sub?: Side }
/** Whether some request on `subject` passes. A side or a list that is missing restricts nothing. */
function passes(side: Side | undefined, subject: string): boolean {
  if (side?.deny?.some((row) => subjectPatternCovers(row, subject))) return false;
  return side?.allow === undefined || side.allow.some((row) => subjectsOverlap(row, subject));
}
function readsOf(permissions: Permissions): { direct: string; throughStream: boolean } {
  const may = (subjects: readonly string[]) => subjects.some((subject) => passes(permissions.pub, subject));
  const direct = [...(passes(permissions.sub, DETAILS) ? ["live"] : []), ...(may(STORED) ? ["stored"] : [])].join(" and ");
  return { direct, throughStream: may(SET_UP) };
}

/** The host grants use the same permission shape that the authority client signs. */
function hostLogins(): [string, Permissions][] {
  const { connId } = SWEEP_PRINCIPAL, space = SWEEP_SPACE, iid = SWEEP_IID;
  const retirementEndpoint = "jobsrv", pools = ["pa", "pb"];
  const serviceEndpoint = "notes", selector = [serviceEndpoint, iid];
  const records = [recordSpecKey(RECORD_KINDS.svc, selector), recordAtomicKey(GOVERN_HEAD, [serviceEndpoint])];
  const registrations = (endpoint: string) => registrationExecutorGrants(space, connId, endpoint, iid);
  const grants = {
    "auth writer": authorityWriterGrants(space, connId),
    "remote manager issuer": remoteManagerIssuerGrants(space, connId),
    "auth barrier": authorityBarrierGrants(space, connId),
    "auth connect reader": authConnectReaderGrants(space, connId),
    "auth ledger scanner": authorityScannerGrants(space, connId),
    "records scanner": recordsScannerGrants(space, connId),
    "callout replica": calloutReplicaGrants(space, connId),
    "service callout writer": serviceCalloutWriterGrants(space, connId),
    "service host discovery": serviceHostDiscoveryGrants(space, connId),
    "service host effect": serviceHostEffectGrants(space, connId, {
      records, auth: [intentKey("0".repeat(32)), intentIndexKey(serviceEndpoint, iid), epgateKey(serviceEndpoint, iid)], authFamilies: [],
    }, { records, contract: ["0".repeat(64)] }),
    "platform readiness": platformReadinessGrants(space, connId, { owner: DEV_OWNER, actor: `manager_ready_${iid}`, uid: SWEEP_UID }, iid),
    "registry registration": registrations(REGISTRY_ENDPOINT),
    "auth registration": registrations(AUTH_SERVICE_ENDPOINT),
    "host registration": registrations(SWEEP_ENDPOINT),
    "auth admin listener": authAdminListenerGrants(space, connId, { instanceId: iid, epoch: SWEEP_EPOCH }),
    "display label store": displayLabelStoreGrants(space, connId),
    "tool result snapshot reader": toolResultSnapshotReaderGrants(space, connId),
    "tool result revocation writer": toolResultRevocationWriterGrants(space, connId),
    "tool result store creation": toolResultStoreCreationGrants(space, connId),
    "manager end": managerEndGrants(space, connId),
    "manager keys after a restore": managerKeysSinceGrants(space, connId),
    "manager transfer store": managerTransferStoreGrants(space, iid, connId, true),
    "policy read removal": readRemovalGrants(space, connId, { ...FOREIGN, lifecycleUid: SWEEP_UID }),
    "manager transfer store check": managerTransferStoreGrants(space, iid, connId, false),
    "service caller payload bootstrap": serviceCallerPayloadBootstrapGrants(space, connId),
    "spawn routing observation": spawnRoutingObservationGrants(space, connId),
    "admission mediator": admissionMediatorGrants(space, retirementEndpoint, connId),
    "retirement cleaner": retirementCleanerGrants(space, retirementEndpoint, pools, connId),
    "retirement executor": retirementExecutorClientGrants(space, retirementEndpoint, pools, connId),
    "drain applier": drainApplierGrants(space, `goal.${retirementEndpoint}.local.worker.${SWEEP_UID}.g00001.spec`, connId),
    "drain reconciler": drainReconcilerGrants(space, `cotal.${space}.epw.${retirementEndpoint}.pa.local.worker.${SWEEP_UID}.acc001`, connId),
    "drain canceller": drainCancellerGrants(space, `cotal.${space}.epf.${retirementEndpoint}.eff.local.worker.${SWEEP_UID}.acc001`, connId),
  };
  return Object.entries(grants).map(([name, { publish, subscribe }]) => [`host: ${name}`, { pub: { allow: publish }, sub: { allow: subscribe } }]);
}

/** Every profile of the shared table, which does not compile until a new profile has its line, and each profile that takes a read list
 *  with lists that cover this agent's event channel. A person, a managed agent and a chat session are signed as `agent`. */
function logins(): Map<string, Permissions> {
  const all = new Map(Object.values(PROFILE_MINTS).flatMap((make) => make()).map((mint) => [mint.name, mint.permissions as Permissions]));
  const add = (name: string, profile: Profile, opts: MintOpts, readerId?: string) => all.set(name, permissionsFor(profile, SWEEP_SPACE,
    { ...SWEEP_PRINCIPAL, ...(readerId === undefined ? {} : { readerId }) }, { ...opts, pluginChannelsEnabled: false }) as Permissions);
  const governed = (allowSubscribe: string[]) => ({ governedRead: { allowSubscribe, literalSubscribe: [], denySubscribe: [], eventActors: [FOREIGN.actor] } });
  for (const channel of [">", "events.>", `events.*.${FOREIGN.actor}`, `events.${FOREIGN.owner}.>`, `events.${FOREIGN.owner}.*`, NAME]) {
    const list = channel === NAME ? "the exact name" : channel;
    add(`agent with ${list}`, "agent", { allowSubscribe: [channel] });
    add(`person with ${list}`, "agent", { allowSubscribe: [channel], ledgerKind: "interactive" }, "callout_reader");
    add(`agent with ${list} for activity only`, "agent", { literalSubscribe: [channel] });
    add(`governed observer with ${list}`, "observer", governed([channel]));
    add(`governed admin with ${list}`, "admin", governed([channel]));
  }
  add("agent with the exact name under a deny", "agent", { allowSubscribe: [NAME], denySubscribe: [NAME] });
  add("backup of the stream", "backup", { backup: { operation: "snapshot", stream: STREAM, deliverSubject: `_INBOX_${SWEEP_PRINCIPAL.connId}.snap` } });
  return new Map([...all, ...hostLogins()]);
}
function assertReaders(all: ReadonlyMap<string, Permissions>): void {
  const readers = [...all].map(([name, permissions]) => {
    const { direct, throughStream } = readsOf(permissions);
    return [name, [direct, throughStream ? VIA_STREAM : ""].filter(Boolean).join("; ")] as const;
  }).filter(([, reads]) => reads !== "");
  assert.deepEqual(Object.fromEntries(readers), Object.assign({}, ...Object.values(READER_GROUPS)));
}
/** Made-up logins with one row each. The check above must refuse every one of them. */
const LEAKS: readonly Permissions[] = [
  { sub: { allow: [`cotal.${SWEEP_SPACE}.>`] }, pub: { allow: [] } },
  ...["$JS.API.>", `$JS.API.CONSUMER.CREATE.${STREAM}.>`, `$JS.API.CONSUMER.MSG.NEXT.${STREAM}.*`, "$JS.API.STREAM.MSG.GET.*", `$JS.API.DIRECT.GET.${STREAM}.>`,
    ...STREAM_SETUP.flatMap((verb) => [STREAM, chatStream(SWEEP_SPACE)].map((stream) => `$JS.API.STREAM.${verb}.${stream}`))]
    .map((row) => ({ sub: { allow: [] }, pub: { allow: [row] } })),
];

/** The callers of the functions that turn a read list into reads of tool details, and of the two resolvers that limit such a list. */
const CALLERS: readonly string[] = [
  "channelPolicy @ packages/core/src/provision-permissions.ts in function profilePermissions",
  "channelPolicy @ packages/core/src/provision-observer-permissions.ts in function governedRows",
  "eventPayloadReadSubjects @ packages/core/src/channel-policy.ts in function channelPolicy",
  "eventPayloadReadSubjects @ packages/core/src/provision-observer-permissions.ts in function observerPermissions",
  "eventReadAcl @ implementations/auth/src/ledger.ts in function ledgerAclResolver",
  "eventReadAcl @ implementations/auth/src/chat-session-authority.ts in function chatAwareAclResolver",
  "ledgerAclResolver @ implementations/auth/src/callout-authority.ts in function serveCallout",
  "ledgerAclResolver @ implementations/auth/src/index.ts in <module>",
  "chatAwareAclResolver @ implementations/auth/src/callout-authority.ts in function serveCallout",
  "chatAwareAclResolver @ implementations/auth/src/callout-authority.ts in function serveCallout",
  // Not core's function but a callback of the same name that the host passes in. It says which rights the host's policy permits one agent, and holds no read list.
  "channelPolicy @ implementations/auth/src/service-live-rights.ts in function serviceLiveRights",
  // The call of that callback, before an agent's live rights are read or changed. The answer is a decision, and no login is signed from it.
  "channelPolicy @ implementations/auth/src/service-live-rights.ts in function serviceLiveRights",
];

const AUTHORITY_CALLERS: readonly string[] = [
  "openAuthorityClient @ implementations/auth/src/auth-admin.ts in function openAuthAdminListener: authAdminListenerGrants",
  "openAuthorityClientInternal @ implementations/auth/src/authority-client.ts in function openAuthorityClient: opts.grants",
  "openAuthorityClient @ implementations/auth/src/authority-client.ts in function openSupervisedConnectReader: authConnectReaderGrants",
  "openAuthorityClient @ implementations/auth/src/callout-lane.ts in function admitsServiceEndpoints: calloutReplicaGrants",
  "openAuthorityClientInternal @ implementations/auth/src/callout-lane.ts in function openCalloutLaneInternal: authConnectReaderGrants, calloutReplicaGrants",
  "openAuthorityClient @ implementations/auth/src/display-label-service.ts in function openDisplayLabelService: displayLabelStoreGrants",
  "openAuthorityClient @ implementations/auth/src/display-label-service.ts in function registerAuthSurface: registrationExecutorGrants",
  "openAuthorityClient @ implementations/auth/src/drain-repair.ts in function makeDrainRepairers: drainApplierGrants",
  "openAuthorityClient @ implementations/auth/src/drain-repair.ts in function makeDrainRepairers: drainReconcilerGrants",
  "openAuthorityClient @ implementations/auth/src/drain-repair.ts in function makeDrainRepairers: drainCancellerGrants",
  "openAuthorityClient @ implementations/auth/src/ledger-scanner.ts in function openAuthLedgerScannerCandidate: authorityScannerGrants",
  "openAuthorityClient @ implementations/auth/src/manager-end.ts in function endOwnManagers: managerEndGrants",
  "openAuthorityClient @ implementations/auth/src/manager-keys.ts in function forgetManagerKeysSince: managerKeysSinceGrants",
  "openAuthorityClient @ implementations/auth/src/manager-transfer-store.ts in function provisionManagerTransferStore: Boolean, managerTransferStoreGrants",
  "openAuthorityClient @ implementations/auth/src/policy-read-steps.ts in function withClient: readRemovalGrants",
  "openAuthorityClient @ implementations/auth/src/records-scanner.ts in function openRecordsScannerCandidate: recordsScannerGrants",
  "openAuthorityClient @ implementations/auth/src/registry-host.ts in function startRegistryLane: registrationExecutorGrants",
  "openAuthorityClient @ implementations/auth/src/retirement-cleaner.ts in function makeRetirementCleaners: retirementCleanerGrants, retirementExecutorClientGrants",
  "openAuthorityClient @ implementations/auth/src/service-caller-payload-bootstrap.ts in function bootstrapServiceCallerPayload: serviceCallerPayloadBootstrapGrants",
  "openAuthorityClient @ implementations/auth/src/service-host-ops.ts in function openServiceHostEffect: serviceHostEffectGrants",
  "openAuthorityClient @ implementations/auth/src/service-host.ts in function startAuthContext: platformReadinessGrants",
  "openAuthorityClient @ implementations/auth/src/service.ts in function buildAuthAuthorityPlane: authorityWriterGrants",
  "openAuthorityClient @ implementations/auth/src/service.ts in function buildAuthAuthorityPlane: remoteManagerIssuerGrants",
  "openAuthorityClient @ implementations/auth/src/service.ts in function buildAuthAuthorityPlane: authorityBarrierGrants",
  "openAuthorityClient @ implementations/auth/src/service.ts in function buildAuthAuthorityPlane: admissionMediatorGrants",
  "openAuthorityClient @ implementations/auth/src/service.ts in function buildAuthAuthorityPlane: serviceHostDiscoveryGrants",
  "openAuthorityClient @ implementations/auth/src/service.ts in function buildAuthAuthorityPlane: serviceCalloutWriterGrants",
  "openAuthorityClient @ implementations/auth/src/service.ts in function buildAuthAuthorityPlane: registrationExecutorGrants",
  "openAuthorityClient @ implementations/auth/src/spawn-routing-observation.ts in function readLocalSpawnRouting: spawnRoutingObservationGrants",
  "openAuthorityClient @ implementations/auth/src/tool-result-prerequisites.ts in function createToolResultRevocationCustody: toolResultRevocationWriterGrants, toolResultSnapshotReaderGrants, toolResultStoreCreationGrants",
];
const AUTHORITY_DOORS = ["openAuthorityClient", "openAuthorityClientInternal"];

function callsUnder(root: ts.Node): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return calls;
}

const grantNames = (value: ts.Expression): string[] => {
  const expression = bare(value);
  if (ts.isIdentifier(expression)) return [expression.text];
  return callsUnder(expression).flatMap(call => ts.isIdentifier(call.expression) ? [call.expression.text] : []);
};

/** For a forwarded callback parameter, name the grants at the local wrapper's call sites. */
function resolveGrantNames(value: ts.Expression, call: ts.CallExpression, scope: ts.Node): string {
  const names = grantNames(value);
  for (let node: ts.Node | undefined = call.parent; node && node !== scope; node = node.parent) {
    if (!ts.isArrowFunction(node) || !ts.isVariableDeclaration(node.parent) || !ts.isIdentifier(node.parent.name)) continue;
    const index = node.parameters.findIndex(parameter => ts.isIdentifier(parameter.name) && names.includes(parameter.name.text));
    if (index === -1) continue;
    const wrapper = node.parent.name.text;
    const forwarded = callsUnder(scope).filter(site => ts.isIdentifier(site.expression) && site.expression.text === wrapper);
    assert.ok(forwarded.length, `No calls pass grants to ${wrapper}`);
    return forwarded.flatMap(site => {
      const callback = site.arguments[index];
      assert.ok(callback, `No grant callback passed to ${wrapper}`);
      const concrete = grantNames(callback);
      assert.ok(concrete.length, `No named grants passed to ${wrapper}`);
      return concrete;
    }).sort().join(", ");
  }
  assert.ok(names.length, `No named grants in ${value.getText()}`);
  return names.sort().join(", ");
}

function authorityCallers(sources: readonly Parsed[]): string[] {
  return sources.flatMap(({ file, sf }) => callsUnder(sf).flatMap(call => {
    const callee = call.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.getText() : undefined;
    if (!name || !AUTHORITY_DOORS.includes(name)) return [];
    let scope: ts.Node = call.parent;
    while (scope.parent && !ts.isFunctionDeclaration(scope)) scope = scope.parent;
    const inside = ts.isFunctionDeclaration(scope) && scope.name ? `function ${scope.name.text}` : "<module>";
    const options = call.arguments[0];
    assert.ok(options, `${file} in ${inside} must pass authority options`);
    const value = bare(options);
    const site = `${name} @ ${file} in ${inside}`;
    if (ts.isIdentifier(value)) return [`${site}: ${value.text}.grants`];
    assert.ok(ts.isObjectLiteralExpression(value), `${site} must name grants`);
    const field = value.properties.findLast(property => property.name?.getText() === "grants");
    assert.ok(field && (ts.isShorthandPropertyAssignment(field) || ts.isPropertyAssignment(field)), `${site} must pass grants`);
    const grants = ts.isShorthandPropertyAssignment(field) ? field.name : field.initializer;
    return [`${site}: ${resolveGrantNames(grants, call, scope)}`];
  }));
}

/** Verify the readers and the shipped call sites, then return the check's receipt. */
export function assertEventReadMintCensus(): string {
  const all = logins();
  assertReaders(all);
  for (const leak of LEAKS) assert.throws(() => assertReaders(new Map(all).set("made-up login", leak)), /made-up login/);
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const sources = [...shippedSources(root), ...binSources(root), ...binScripts(root)];
  const site = (use: ReturnType<typeof usesOf>[number]) => `${use.name} @ ${use.file} in ${use.inside}`;
  const callers = usesOf(sources, ["channelPolicy", "eventPayloadReadSubjects", "eventReadAcl", "ledgerAclResolver", "chatAwareAclResolver"])
    .filter((use) => use.kind !== "import" && use.kind !== "declaration").map(site);
  assert.deepEqual(listDiff(callers, CALLERS), { added: [], removed: [] });
  const indirect = usesOf(sources, AUTHORITY_DOORS).filter(use => use.kind !== "import" && use.kind !== "declaration" && use.kind !== "call").map(site);
  assert.deepEqual(indirect, []);
  assert.deepEqual(listDiff(authorityCallers(sources), AUTHORITY_CALLERS), { added: [], removed: [] });
  const groups = Object.entries(READER_GROUPS).map(([heading, readers]) => `${heading}: ${Object.keys(readers).join(", ").replaceAll("-", " ") || "none"}`);
  return `${all.size} logins checked for foreign tool details. ${groups.join("; ")}`;
}
