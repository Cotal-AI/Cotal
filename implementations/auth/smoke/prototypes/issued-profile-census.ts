import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import {
  CREDENTIAL_LIFETIMES, permissionsFor, epServeGrantRows, effectsBindGrants, poolOwnerBindGrants, patternCovers,
  chatStream, dmStream, dlvStream, inboxStream, taskStream,
  epcStreamName, epeStreamName, epfStreamName, epjStreamName, eprStreamName,
  eptStreamName, eptReqStreamName, epwStreamName,
  channelBucket, presenceBucket, membershipBucket, deliveryBucket, managerBucket,
  membersBucket, aclBucket, epAuthBucket, recordsBucket, sessionsBucket, anycastBucket, transferBucket, objectStoreStream,
  artifactBucket, artifactIndexBuckets, displayLabelStream, displayLabelBucket,
  type Profile, type MintOpts, type MintPrincipal, type EpCapability, sessionTransferActor,
} from "@cotal-ai/core";
import { calloutPermissions } from "../../src/permissions.js";
import { USER_TOKEN_VER, USER_TOKEN_VIEWS, VIEW_REQUIRED_SCOPE } from "../../src/token.js";
import { deriveOwnerToken } from "../../src/derive.js";

export interface ProfileFixture {
  profile: Profile;
  variant: string;
  permissions: Record<string, unknown>;
  producer: "permissionsFor" | "epServeGrantRows" | "calloutPermissions";
}
/** The manager instance every instance-pinned fixture names, so {@link streamSubjects} can model its
 *  transfer bucket. */
const CENSUS_INSTANCE = "i".repeat(26);
export async function profileFixtures(space: string): Promise<ProfileFixture[]> {
  const uid = "u".repeat(26), instance = CENSUS_INSTANCE, session = "s".repeat(26);
  const principal: MintPrincipal = { owner: "local", actor: "census", connId: "census0123456789abcdef", lifecycleUid: uid };
  const rows: ProfileFixture[] = [];
  const one = (profile: Profile, opts: MintOpts = {}, variant = "default", pr = principal): void => {
    rows.push({ profile, variant, permissions: permissionsFor(profile, space, pr, opts), producer: "permissionsFor" });
  };
  const run = { endpoint: "manager", runId: "census-run", takeoverId: "take0001", instanceId: instance, epoch: 1 };
  const environment = (profile: Profile, actor: string) => {
    const owner = `u_${"a".repeat(26)}`;
    one(profile, { environmentManager: { owner, instanceId: instance, lifecycleUid: uid,
      authorityEndpoint: "test.example.environment", authorityInstanceId: instance,
      expiresAt: Math.floor(Date.now() / 1000) + 300 } }, "manager-only", { ...principal, owner, actor });
  };
  const producers: Record<Profile, () => void> = {
    agent() {
      one("agent");
      one("agent", { capabilities: ["spawn", "run"], role: "worker", allowPublish: [">"], allowSubscribe: [">"] }, "spawn-run-role");
      one("agent", { allowPublish: [], allowSubscribe: [] }, "empty-channel-scope");
    },
    observer: () => one("observer"), admin: () => one("admin"), supervisor: () => one("supervisor"),
    "manager-caller"() {
      one("manager-caller", { managerInstanceId: instance });
      one("manager-caller", { managerInstanceId: instance, capabilities: ["spawn", "run", "admin"] }, "spawn-run-admin");
    },
    provisioner: () => one("provisioner"),
    deprovisioner: () => one("deprovisioner", { deprovisionTarget: { principal: "local.worker", lifecycleUid: uid } }),
    "boundary-pauser": () => one("boundary-pauser", { boundaryTarget: { principal: "local.worker", lifecycleUid: uid } }),
    "retirement-requester": () => one("retirement-requester", { retirementRequester: { owner: "local", actor: "census", uid, target: { owner: "local", actor: "worker", lifecycleUid: uid } } }),
    "presence-keeper": () => one("presence-keeper", { presenceKeeper: { owner: "local", actor: "worker", lifecycleUid: uid } }),
    "lifecycle-executor": () => one("lifecycle-executor", { lifecycleExecutor: { owner: "local", actor: "worker", lifecycleUid: uid, alias: "worker" } }),
    "endpoint-serve-executor": () => one("endpoint-serve-executor", { endpointServeExecutor: { endpoint: "manager", instanceId: instance } }),
    operator: () => one("operator"), purger: () => one("purger"),
    backup: () => one("backup", { backup: { operation: "inspect", selection: "full" } }),
    restore: () => one("restore", { restore: { operation: "initiate", stream: `CHAT_${space}` } }),
    delivery: () => one("delivery"), "membership-rw": () => one("membership-rw"),
    "space-quiescence-reader": () => one("space-quiescence-reader"),
    probe: () => one("probe"), "channel-writer": () => one("channel-writer"), "channel-purger": () => one("channel-purger"),
    "static-label-purger": () => one("static-label-purger"),
    "display-label-history-reader": () => one("display-label-history-reader"),
    teardown: () => one("teardown"), "issued-store-recreate": () => one("issued-store-recreate"),
    "membership-store-recreate": () => one("membership-store-recreate"),
    "control-caller-privileged": () => one("control-caller-privileged"),
    "control-caller-admin": () => one("control-caller-admin"),
    deployer() { one("deployer"); one("deployer", { controlTier: "privileged" }, "privileged-tier"); },
    "agent-caller": () => one("agent-caller"),
    "file-sharer": () => one("file-sharer"),
    "session-transfer"() { for (const side of ["in", "out"] as const) one("session-transfer", {}, side, { ...principal, actor: sessionTransferActor("0".repeat(32), side) }); },
    "endpoint-serve"() {
      const grant = epServeGrantRows(space, { endpoint: "manager", instanceId: instance, epoch: 1, ephemeralCommands: ["ps", "run-start", "run-resume"] });
      rows.push({ profile: "endpoint-serve", variant: "raw-serve-rows", permissions: { pub: { allow: grant.pub }, sub: { allow: grant.sub } }, producer: "epServeGrantRows" });
      // What a real fenced mint composes on top of those rows: the journal-class effects bind, one
      // owned pool bind, `$JS.API.INFO`, and the connection inbox. The fence itself belongs to
      // endpoint-serve-auth.smoke.ts; this row covers the widest shape the fence can release.
      const binds = [...effectsBindGrants(space, "manager"), ...poolOwnerBindGrants(space, "manager", "work"), "$JS.API.INFO"];
      rows.push({
        profile: "endpoint-serve", variant: "serve-rows-with-binds", producer: "epServeGrantRows",
        permissions: { pub: { allow: [...grant.pub, ...binds] }, sub: { allow: [...grant.sub, `_INBOX_${instance}.>`] } },
      });
    },
    "goal-writer": () => one("goal-writer", { goalWriter: { endpoint: "manager" } }),
    "session-caller": () => one("session-caller", { sessionCaller: { endpoint: "manager", sessionId: session, epoch: 1 } }),
    "dm-reader": () => one("dm-reader"),
    "session-serving": () => one("session-serving", { sessionServing: { endpoint: "manager", sessionId: session, epoch: 1 } }),
    "session-ledger": () => one("session-ledger", { sessionLedger: { instanceId: instance } }),
    "run-driver": () => one("run-driver", { runDriver: run }),
    "run-mediator": () => one("run-mediator", { runMediator: run }),
    "run-operator": () => one("run-operator", { runOperator: { endpoint: "manager", takeoverId: "take0001" } }),
    "endpoint-evictor": () => one("endpoint-evictor"),
    issuer: () => one("issuer"),
    "registry-reader": () => one("registry-reader"),
    "run-admitter": () => one("run-admitter", { runAdmitter: { endpoint: "manager", runId: "census-run" } }),
    "run-channel-reader": () => one("run-channel-reader", { runChannelReader: { stream: `CHAT_${space}`, consumer: `wfr_${"0".repeat(32)}`, subject: `cotal.${space}.chat.*.*.public` } }),
    "transfer-writer": () => one("transfer-writer", { transferWriter: { instanceId: instance, hex: "0".repeat(64) } }),
    "transfer-reader": () => one("transfer-reader", { transferReader: { instanceId: instance } }),
    "artifact-data": () => one("artifact-data"),
    "artifact-sweeper": () => one("artifact-sweeper"),
    "remote-manager"() {
      for (const actor of [`manager_${instance}`, `manager_exec_${instance}`]) {
        one("remote-manager", { remoteManager: { owner: "local", instanceId: instance, actor } }, actor.startsWith("manager_exec") ? "executor" : "server", { ...principal, actor });
      }
    },
    "environment-bootstrap": () => environment("environment-bootstrap", `manager_bootstrap_${instance}`),
    "environment-manager-supervisor": () => environment("environment-manager-supervisor", `manager_${instance}`),
    "environment-manager-executor": () => environment("environment-manager-executor", `manager_exec_${instance}`),
    "environment-manager-goal-writer": () => environment("environment-manager-goal-writer", `manager_goal_${instance}`),
  };
  const nonProfiles = ["membership-observer", "account-census", "connection-evictor"];
  assert.deepEqual(Object.keys(producers).sort(), Object.keys(CREDENTIAL_LIFETIMES).filter((kind) => !nonProfiles.includes(kind)).sort(), "every Profile must have a producer");
  for (const produce of Object.values(producers)) produce();
  const owner = deriveOwnerToken("census-prototype-secret".repeat(2), "view-owner");
  for (const view of USER_TOKEN_VIEWS) {
    const required = VIEW_REQUIRED_SCOPE[view];
    const scope = required === undefined ? ["spawn", "run", "admin"] : [required];
    const sessionClaim = { endpoint: "manager", sessionId: session, epoch: 1, exp: 2_000_000_000 };
    const token = { owner, space, scope, ver: USER_TOKEN_VER, exp: 2_000_000_000, act: { owner, actor: "census", scope, lifecycleUid: uid, view, ...(view === "manager-caller" ? { managerInstanceId: instance } : {}), ...(view === "session-caller" ? { session: sessionClaim } : {}), ...(view === "transfer-writer" ? { transferWriter: { instanceId: instance, hex: "a".repeat(64) } } : {}) } };
    // This fixture authorizes one coordinate to construct the shipped grant surface. Real gate
    // ownership and registration validation are graded by the live exchange suites, not this census.
    const produce = calloutPermissions(
      () => ({ scope, lifecycleUid: uid, allowPublish: ["public"], allowSubscribe: ["public"] }),
      async (selectedOwner, selectedInstance) => {
        assert.equal(selectedOwner, owner);
        assert.equal(selectedInstance, instance);
      },
      async (selectedPrincipal, claim) => {
        assert.deepEqual(selectedPrincipal, { owner, actor: "census", lifecycleUid: uid });
        assert.deepEqual(claim, { endpoint: sessionClaim.endpoint, sessionId: sessionClaim.sessionId, epoch: sessionClaim.epoch });
        return sessionClaim;
      },
    );
    if (view === "service-endpoint") {
      assert.throws(() => produce(token, principal.connId, `N${"A".repeat(55)}_1`), /native service authorization/);
      continue; // Service authority never becomes an ordinary core Profile.
    }
    if (view === "manager-service") {
      assert.throws(() => produce(token, principal.connId, `N${"A".repeat(55)}_1`), /typed material exchange/);
      continue; // Explicit refused view, represented separately from Profile in the report.
    }
    rows.push({ profile: view, variant: `callout-view:${view}`, permissions: await produce(token, principal.connId, `N${"A".repeat(55)}_1`), producer: "calloutPermissions" });
  }
  assert.deepEqual(rows.filter((row) => row.producer === "calloutPermissions").map((row) => row.variant).sort(),
    USER_TOKEN_VIEWS.filter((view) => view !== "manager-service" && view !== "service-endpoint").map((view) => `callout-view:${view}`).sort(),
    "every generic callout view must have a producer");
  return rows;
}

// Conservative intersection with the whole candidate namespace, not merely one request.
// Queue qualifiers do not widen subject space; retain them in the reported original row.
export function namespaceOverlap(row: string, space: string): boolean {
  const pattern = row.split(" ")[0].split(".");
  const prefix = ["cotal", space, "ep", "v1"];
  for (let i = 0; i < prefix.length; i++) {
    if (pattern[i] === ">") return true;
    if (pattern[i] !== "*" && pattern[i] !== prefix[i]) return false;
  }
  return pattern.length > prefix.length;
}
export function namespaceGrants(permissions: Record<string, unknown>, space: string, direction: "pub" | "sub") {
  const value = permissions[direction] as { allow?: string[]; deny?: string[] } | undefined;
  const allow = value?.allow?.length ? value.allow : [">"];
  const deny = value?.deny ?? [];
  const overlaps = allow.filter((row) => namespaceOverlap(row, space));
  const wholeNamespaceDenied = deny.some((row) => !row.includes(" ") && patternCovers(row, `cotal.${space}.ep.v1.>`));
  return { overlaps, deny, potential: overlaps.length > 0 && !wholeNamespaceDenied };
}

/**
 * Which subject space each stream captures, for the write-plus-raw-read overlap check.
 * Explicit and closed: a raw read of a stream absent from this table FAILS the check rather
 * than passing it, so a new stream cannot quietly become invisible to the invariant.
 */
export function streamSubjects(space: string): Record<string, string> {
  const kv = (bucket: string) => `$KV.${bucket}.>`;
  return {
    [chatStream(space)]: `cotal.${space}.chat.>`,
    [dmStream(space)]: `cotal.${space}.dm.>`,
    [dlvStream(space)]: `cotal.${space}.dlv.>`,
    [inboxStream(space)]: `cotal.${space}.inbox.>`,
    [taskStream(space)]: `cotal.${space}.svc.>`,
    [epcStreamName(space)]: `cotal.${space}.epc.>`,
    [epeStreamName(space)]: `cotal.${space}.epe.>`,
    [epfStreamName(space)]: `cotal.${space}.epf.>`,
    [epjStreamName(space)]: `cotal.${space}.epj.>`,
    [eprStreamName(space)]: `cotal.${space}.epr.>`,
    [eptStreamName(space)]: `cotal.${space}.ept.>`,
    [eptReqStreamName(space)]: `cotal.${space}.ept.>`,
    [epwStreamName(space)]: `cotal.${space}.epw.>`,
    [`KV_${channelBucket(space)}`]: kv(channelBucket(space)),
    [`KV_${presenceBucket(space)}`]: kv(presenceBucket(space)),
    [`KV_${membershipBucket(space)}`]: kv(membershipBucket(space)),
    [`KV_${deliveryBucket(space)}`]: kv(deliveryBucket(space)),
    [`KV_${managerBucket(space)}`]: kv(managerBucket(space)),
    [`KV_${membersBucket(space)}`]: kv(membersBucket(space)),
    [`KV_${aclBucket(space)}`]: kv(aclBucket(space)),
    [`KV_${epAuthBucket(space)}`]: kv(epAuthBucket(space)),
    [`KV_${recordsBucket(space)}`]: kv(recordsBucket(space)),
    [displayLabelStream(space)]: kv(displayLabelBucket(space)),
    // The issued-authority stores (SPEC 13.15) and the run admission store (SPEC 14.8): the
    // `issuer` and `run-admitter` profiles write them, so a ceiling carrying those grants is
    // checked for the write-plus-raw-read overlap like any other.
    [`KV_cotal_issued_${space}`]: kv(`cotal_issued_${space}`),
    [`KV_cotal_accepted_${space}`]: kv(`cotal_accepted_${space}`),
    [`KV_cotal_admission_${space}`]: kv(`cotal_admission_${space}`),
    [`KV_${sessionsBucket(space)}`]: kv(sessionsBucket(space)),
    // Anycast request records. A raw read of this bucket is modelled like the other issued stores.
    [`KV_${anycastBucket(space)}`]: kv(anycastBucket(space)),
    // The census instance's transfer bucket (SPEC 8): its writer and reader read it raw.
    [objectStoreStream(transferBucket(space, CENSUS_INSTANCE))]: `$O.${transferBucket(space, CENSUS_INSTANCE)}.>`,
    // The artifact object store and its three index buckets: the daemon's artifact-data credential
    // writes and reads them, the named trusted overlap the census must see.
    [objectStoreStream(artifactBucket(space))]: `$O.${artifactBucket(space)}.>`,
    ...Object.fromEntries(artifactIndexBuckets(space).map((bucket) => [`KV_${bucket}`, kv(bucket)])),
  };
}

/**
 * Streams a credential can BOTH write into and read raw bytes out of by a caller-chosen
 * destination (`DIRECT.GET` / `STREAM.MSG.GET`). That pairing is what would let a holder place
 * bytes of its own choosing under any subject, so it is the condition the issued rail's origin
 * assumption cannot survive. THROWS on a raw read of a stream this module does not model.
 */
export function writeAndRawReadStreams(permissions: Record<string, unknown>, space: string): string[] {
  const table = streamSubjects(space);
  const pub = ((permissions.pub as { allow?: string[] } | undefined)?.allow ?? []).map((row) => row.split(" ")[0]);
  const rawRead = new Set<string>();
  // Only the two reads that deliver UNDER a caller-chosen reply subject count here. A pull
  // `CONSUMER.MSG.NEXT` also delivers to a chosen reply, but the frame keeps its original captured
  // subject, which the ingress-origin suite measures, so it cannot place bytes on the rail.
  for (const row of pub) {
    const direct = /^\$JS\.API\.DIRECT\.GET\.([^.]+)/.exec(row) ?? /^\$JS\.API\.STREAM\.MSG\.GET\.([^.]+)/.exec(row);
    if (!direct) continue;
    const stream = direct[1];
    if (stream === "*" || stream === ">")
      throw new Error(`a raw read grant covers every stream (${row}); the overlap check cannot model it`);
    if (!(stream in table)) throw new Error(`raw read of unmodelled stream "${stream}" (${row}); extend streamSubjects()`);
    rawRead.add(stream);
  }
  const writable = (stream: string): boolean =>
    pub.some((row) => !row.startsWith("$JS.API.") && subjectCoveredBy(table[stream], row));
  return [...rawRead].filter(writable).sort();
}

/** True when a publish grant covers the stream's subjects. One key inside the stream does not. */
function subjectCoveredBy(streamPattern: string, grantRow: string): boolean {
  const prefix = streamPattern.replace(/\.>$/, "").split(".");
  const row = grantRow.split(".");
  for (let i = 0; i < prefix.length; i++) {
    if (row[i] === undefined) return false;
    if (row[i] === ">") return true;
    if (row[i] !== "*" && prefix[i] !== "*" && row[i] !== prefix[i]) return false;
  }
  return row[prefix.length] === ">" || row[prefix.length] === "*";
}

/**
 * The profiles an ordinary, untrusted peer can be handed. Closed and explicit: the write-plus-raw-read
 * pairing is expected in the trusted infrastructure profiles (they ARE the trusted plane), and is the
 * condition the issued rail's origin assumption cannot survive in a peer-held credential.
 */
export const PEER_HELD_PROFILES: readonly Profile[] = Object.freeze(["agent", "observer", "session-caller", "run-driver", "manager-caller", "dm-reader", "agent-caller", "file-sharer", "session-transfer"]);

/**
 * The rest, classified as trusted infrastructure or operator credentials. Peer-heldness is a
 * property of deployment rather than of this repo, so no cell can settle the partition. What the
 * closed union does buy is that a NEW profile lands in neither list and fails, forcing whoever
 * adds it to decide, instead of drifting into "trusted" by default.
 */
export const TRUSTED_PROFILES: readonly Profile[] = Object.freeze([
  "supervisor", "operator", "provisioner", "deprovisioner", "admin", "purger", "probe", "delivery",
  // The delivery daemon's artifacts store and sweep credentials: a write plus a body-selected read
  // on the index buckets, so never a peer's.
  "artifact-data", "artifact-sweeper",
  "teardown", "issued-store-recreate", "channel-writer", "channel-purger", "static-label-purger", "membership-rw", "deployer", "goal-writer",
  "display-label-history-reader",
  "session-ledger", "session-serving", "run-mediator", "run-operator", "remote-manager",
  "lifecycle-executor", "endpoint-serve-executor", "endpoint-serve", "control-caller-privileged",
  "control-caller-admin", "backup", "restore", "endpoint-evictor", "retirement-requester",
  "issuer", "run-admitter", "transfer-writer", "transfer-reader",
  // The auth service's own login for one channel read of a hosted run. It never leaves that service.
  "run-channel-reader",
  // The sleeping agent's presence heartbeat: one exact key, minted by the holding manager, so
  // never a peer's credential.
  "presence-keeper",
  // Target-pinned ephemeral pause credential for one lifecycle's dm_ and dlv_ durables, minted by
  // the holding host/authority, never a peer's credential.
  "boundary-pauser",
  // The registry's reads: the evidence store stream-wide, so never a peer's.
  "registry-reader", "space-quiescence-reader",
  // The operator/embedding host holds this one-shot credential only for a stopped-space
  // derived-store conversion. Its exact stream DELETE authority never belongs to a peer.
  "membership-store-recreate",
  // Manager-only infrastructure duties, like remote-manager. This classification is not
  // an isolation proof; host admission and the child UID boundary remain separate requirements.
  "environment-bootstrap", "environment-manager-supervisor", "environment-manager-executor",
  "environment-manager-goal-writer",
]);

/** Every shipped `.ts` under the source trees a credential's grants can come from. */
export function shippedSources(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "dist" && entry.name !== "node_modules" && entry.name !== "smoke") walk(full); }
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) found.push(full);
    }
  };
  for (const tier of ["packages", "implementations", "extensions"]) {
    const base = join(root, tier);
    for (const pkg of readdirSync(base, { withFileTypes: true })) {
      const src = join(base, pkg.name, "src");
      if (pkg.isDirectory() && existsSync(src)) walk(src);
    }
  }
  // `bin/` is the published composition root of the `cotal-ai` package. Scanning only the tiers'
  // `src` trees would leave it out, and a negative claim about shipped code that skips shipped
  // code is worth nothing. Its own `smoke/` subtree is excluded by the walk.
  walk(join(root, "bin"));
  if (found.length === 0) throw new Error("the shipped-source scan found no files; the corpus is wrong");
  return found;
}

/** Detect literal rail spelling in executable syntax, not comments or JSDoc. Parsed string and
 *  template text also catches escaped characters without mistaking comment-like string content
 *  for actual comments. This remains a literal census, not a data-flow proof. */
export function hasIssuedRailLiteral(source: string): boolean {
  const file = ts.createSourceFile("rail.ts", source, ts.ScriptTarget.Latest, true);
  let found = false;
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isRegularExpressionLiteral(node))
      && /ep\.v1/.test(node.text)) found = true;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The same closed shipped-source inventory used by the full census and its focused gate. */
export function issuedRailSourceCensus(root: string): { files: string[]; unexpected: string[] } {
  const builders = new Set(["packages/core/src/endpoint-subjects.ts", "packages/core/src/endpoint-grants.ts",
    "packages/core/src/endpoint-serve.ts", "packages/core/src/issued-authority.ts",
    // The registry's coverage projection labels the issued rail but builds its requests through
    // epRequestSubject; its output schema names the same rail in an enum. Neither builds a grant.
    "packages/core/src/endpoint-coverage.ts", "packages/core/src/registry-contract.ts",
    // Projected-call checks pick the registry form whose rail matches the caller's kind. The
    // selection only narrows which forms a call may use and refuses locally when none covers it;
    // it never reaches a grant. endpoint-discovery's one epRequestGrantRows call computes the
    // registry resolve row to compare with the caller's own presented permissions, and is
    // independent of that rail selection.
    "packages/core/src/endpoint-call.ts", "packages/core/src/endpoint-discovery.ts"]);
  const files = shippedSources(root);
  const unexpected = files.filter((file) => relative(root, file).split("\\").join("/") !== "extensions/connector-core/src/docs-bundle.generated.ts"
    && hasIssuedRailLiteral(readFileSync(file, "utf8")))
    .map((file) => relative(root, file).split("\\").join("/")).filter((file) => !builders.has(file)).sort();
  return { files, unexpected };
}

/** Whether a permission set lets its holder request `$SYS.REQ.USER.INFO`, the server's own view
 *  of the connection that accepted-generation discovery reads. */
export function holdsServerView(permissions: Record<string, unknown>): boolean {
  const pub = ((permissions.pub as { allow?: string[] } | undefined)?.allow ?? []).map((row) => row.split(" ")[0]);
  return pub.some((row) => row === ">" || row === "$SYS.>" || row.startsWith("$SYS.REQ.USER"));
}

/** How a JetStream grant can put bytes on a subject the requester chooses. Every `$JS.` grant a
 *  profile holds must fall in exactly one class, so a new grant forces a decision rather than
 *  silently widening the set of delivery paths the origin argument quantifies over.
 *  - `api-envelope`: the response is a JetStream API JSON envelope. It reaches the chosen reply
 *    subject, but its wrapper is not caller-shapeable, and a stored payload inside it needs a
 *    write on the same stream, which `writeAndRawReadStreams` forbids for peer-held profiles.
 *  - `stored-captured-subject`: delivers stored bytes, under the message's own captured subject.
 *  - `stored-marked`: delivers raw stored bytes under the chosen subject, carrying `Nats-` headers.
 *  - `creates-push-delivery`: the response is an API envelope, but the call also creates a consumer
 *    that can carry a caller-chosen `deliver_subject`. Its own ground is separate and measured:
 *    push delivery is interest-gated and does not reach an endpoint's wildcard queue subscription.
 *  - `no-delivery`: publishes nothing back to a caller-chosen subject.
 *
 *  A verb that configures the SERVER to publish on the holder's behalf, such as a stream create or
 *  update carrying `republish`, is deliberately absent. No peer-held profile holds one, and the
 *  table refuses an unclassified verb rather than guessing, so granting one forces a decision.
 *  Classes two and three are measured in `issued-ingress-origin.smoke.ts`, and so is the
 *  `$SYS.REQ.USER.INFO` response the issued contract's discovery rule would add. */
export type DeliveryClass = "api-envelope" | "stored-captured-subject" | "stored-marked" | "creates-push-delivery" | "no-delivery";
const DELIVERY_CLASSES: readonly (readonly [RegExp, DeliveryClass])[] = Object.freeze([
  [/^\$JS\.API\.DIRECT\.GET\./, "stored-marked"],
  [/^\$JS\.API\.CONSUMER\.MSG\.NEXT\./, "stored-captured-subject"],
  [/^\$JS\.API\.CONSUMER\.CREATE\./, "creates-push-delivery"],
  [/^\$JS\.API\.(INFO$|STREAM\.(INFO|MSG\.GET)\.|CONSUMER\.(INFO|DELETE)\.)/, "api-envelope"],
  [/^\$JS\.(ACK|FC)\./, "no-delivery"],
  // The discovery grant the issued contract adds. Its response reaches a caller-chosen reply
  // subject with no headers, measured in issued-ingress-origin.smoke.ts, so it belongs here rather
  // than outside the table. Its body is a server-authored JSON document the caller cannot shape.
  [/^\$SYS\.REQ\.USER\.INFO$/, "api-envelope"],
] as const);

export function deliveryClassOf(row: string): DeliveryClass {
  const subject = row.split(" ")[0];
  for (const [pattern, cls] of DELIVERY_CLASSES) if (pattern.test(subject)) return cls;
  throw new Error(`unclassified JetStream grant "${subject}"; decide which delivery class it is before the origin argument can quantify over it`);
}

/** Every `$JS.` or `$SYS.` publish grant in a permission set, with its delivery class. */
export function deliveryPaths(permissions: Record<string, unknown>): { row: string; cls: DeliveryClass }[] {
  return ((permissions.pub as { allow?: string[] } | undefined)?.allow ?? [])
    .map((row) => row.split(" ")[0])
    .filter((row) => row.startsWith("$JS.") || row.startsWith("$SYS."))
    .map((row) => ({ row, cls: deliveryClassOf(row) }));
}

/**
 * The claim ledger cites cells and mutations by name. A citation that no longer resolves is worse
 * than no ledger, so the names are extracted and checked rather than trusted. Only explicitly
 * quoted names are extracted; the "cell of that name" idiom refers to the claim text and is out of
 * scope, which is why the caller also asserts a floor on how many citations were found.
 */
export function ledgerCitations(markdown: string): { cells: string[]; mutations: string[] } {
  const cells = new Set<string>(), mutations = new Set<string>();
  // Only the contiguous run of quoted names directly after the keyword is a citation. A quoted
  // phrase later in the same cell is prose, and reading it as a citation makes the check fail on
  // rows that cite nothing wrong.
  for (const match of markdown.matchAll(/\b(cells?|mutations?)\b((?:\s*(?:and\s+)?"[^"]+"\s*[,;]?)+)/g)) {
    const target = match[1].startsWith("cell") ? cells : mutations;
    for (const quoted of match[2].matchAll(/"([^"]+)"/g)) target.add(quoted[1]);
  }
  return { cells: [...cells].sort(), mutations: [...mutations].sort() };
}

/** Every `check("…")` name in a suite source, awaited or not. */
export function suiteCellNames(source: string): string[] {
  const names = [...source.matchAll(/\bcheck\(\s*"([^"]+)"/g)].map((m) => m[1]);
  // A cell built from a template literal has no single literal name. Expand the one shape used
  // here, `${label} …`, against the labels the loop iterates, so the ledger can cite each real
  // cell rather than a collapsed family name a reader cannot search for.
  for (const built of source.matchAll(/\bcheck\(\s*`\$\{label\}([^`]+)`/g)) {
    for (const label of source.matchAll(/^\s*\["([a-z-]+)",/gm)) names.push(`${label[1]}${built[1]}`);
  }
  return names;
}

/**
 * Every stream, consumer and direct API verb the INSTALLED client library can call, read out of
 * its own source. The exhaustiveness claim quantifies over grants a peer could hold, and the set
 * a client can usefully hold is bounded by what its library can call. Reading the library rather
 * than typing a list means a version bump that adds a verb forces a classification decision
 * instead of silently widening the set the origin argument ranges over.
 */
export function clientApiVerbs(libDir: string): string[] {
  const found = new Set<string>();
  for (const file of readdirSync(libDir).filter((name) => name.endsWith(".js"))) {
    for (const match of readFileSync(join(libDir, file), "utf8").matchAll(/\b(STREAM|CONSUMER|DIRECT)((?:\.[A-Z]+)+)\b/g))
      found.add(`${match[1]}${match[2]}`);
  }
  if (found.size < 15) throw new Error(`only ${found.size} API verbs found under ${libDir}; the extractor is not reading the library`);
  return [...found].sort();
}

/**
 * Verbs that configure where the SERVER delivers: a stream's `republish`, and the two subjects
 * that create a consumer carrying a `deliver_subject`. `CONSUMER.DURABLE.CREATE` is the legacy
 * spelling of `CONSUMER.CREATE` and creates the same push consumer, so a classifier that knows
 * only the modern spelling covers one of two doors. None of these may ever be an envelope class.
 */
export const DELIVERY_CONFIGURING_VERBS: readonly string[] = Object.freeze([
  "STREAM.CREATE", "STREAM.UPDATE", "CONSUMER.CREATE", "CONSUMER.DURABLE.CREATE",
]);

/**
 * Spans of every bounded sampling loop in a source, as [start, end) offsets.
 *
 * Claim 72 was a cell that asserted a concurrent operation had NOT progressed, sampled once, and
 * therefore raced the writer it was supposed to constrain. It passed for weeks without proving
 * the ordering it named. Two instances were found by hand. This locates the loops so a scan can
 * require the assertions to sit inside one.
 */
function samplingLoopSpans(source: string): [number, number][] {
  const spans: [number, number][] = [];
  for (const match of source.matchAll(/for \(let \w+ = 0; \w+ < \d+;/g)) {
    let depth = 0, i = source.indexOf("{", match.index!);
    if (i < 0) continue;
    for (let j = i; j < source.length; j++) {
      if (source[j] === "{") depth++;
      else if (source[j] === "}" && --depth === 0) { spans.push([match.index!, j]); break; }
    }
  }
  return spans;
}

/**
 * Assertions that a concurrently-settling operation has not settled, which sit outside every
 * sampling loop. Each one is a single sample against a live writer, so each proves nothing.
 */
export function singleSampledHoldAssertions(source: string): string[] {
  const spans = samplingLoopSpans(source);
  const loose: string[] = [];
  for (const match of source.matchAll(/assert\.\w+\(\s*(?:!)?settled\b[^\n]*/g))
    if (!spans.some(([from, to]) => match.index! > from && match.index! < to)) loose.push(match[0].trim());
  return loose;
}

/**
 * Peer-held credentials built across a spread of option combinations, not just the representative
 * variants the fixtures carry. Invariant 1 is stated over what a peer can hold, and options change
 * what `permissionsFor` emits, so checking it against 42 sampled variants leaves the invariant
 * asserted over a space the measurement never visited.
 *
 * Every combination here is legal; the caller asserts that none was skipped, because a silently
 * refused combination contributes nothing while still counting.
 */
export function peerOptionSweep(space: string, pr: MintPrincipal): { label: string; permissions: Record<string, unknown> }[] {
  const uid = "u".repeat(26), instance = "i".repeat(26), session = "s".repeat(26);
  const out: { label: string; permissions: Record<string, unknown> }[] = [];
  const subs = [undefined, [], [">"], ["team"], ["team.>", "ops"]];
  const pubs = [undefined, [], [">"], ["team"], ["a", "b.>"]];
  const caps = [undefined, [], ["spawn"], ["spawn", "run"]];
  const roles = [undefined, "worker", "reviewer"];
  const epcaps: (EpCapability[] | undefined)[] = [undefined,
    [{ endpoint: "manager", command: "ps" }],
    [{ endpoint: "manager", command: "run-start", journal: true }],
    [{ endpoint: "manager", command: "ps", routes: ["one", "all"] }]];
  for (const allowSubscribe of subs) for (const allowPublish of pubs) for (const capabilities of caps)
    for (const role of roles) for (const endpointCapabilities of epcaps)
      out.push({
        label: `agent sub=${JSON.stringify(allowSubscribe)} pub=${JSON.stringify(allowPublish)} cap=${JSON.stringify(capabilities)} role=${role} ep=${endpointCapabilities?.length ?? 0}`,
        permissions: permissionsFor("agent", space, pr, { allowSubscribe, allowPublish, capabilities, role, endpointCapabilities, lifecycleUid: uid }),
      });
  for (const allowSubscribe of subs) for (const allowPublish of pubs)
    out.push({ label: `observer sub=${JSON.stringify(allowSubscribe)} pub=${JSON.stringify(allowPublish)}`,
      permissions: permissionsFor("observer", space, pr, { allowSubscribe, allowPublish }) });
  for (const capabilities of [[], ["spawn"], ["run"], ["admin"], ["spawn", "run", "admin"]])
    for (const managerInstanceId of [instance, "j".repeat(26)])
      out.push({ label: `manager-caller cap=${JSON.stringify(capabilities)} instance=${managerInstanceId}`,
        permissions: permissionsFor("manager-caller", space, pr, { capabilities, managerInstanceId }) });
  out.push({ label: "session-caller", permissions: permissionsFor("session-caller", space, pr, { sessionCaller: { endpoint: "manager", sessionId: session, epoch: 1 } }) });
  out.push({ label: "run-driver", permissions: permissionsFor("run-driver", space, pr, { runDriver: { endpoint: "manager", runId: "sweep-run", takeoverId: "take0001", instanceId: instance, epoch: 1 } }) });
  return out;
}
