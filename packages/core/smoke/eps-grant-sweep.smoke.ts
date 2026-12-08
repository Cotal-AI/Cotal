/**
 * EPS GRANT SWEEP (control-surface v0.4, Lane B finding 1) — the STRUCTURAL guard behind
 * SPEC §13.9: "both sides of a session hold only redemption-minted per-session credentials
 * (§13.6); no standing EPS grant exists on either side", and the §13.9 matrix rows at 2695-2698
 * which require the EXACT `eps.<endpoint>.<sessionId>.<epoch>.{in,out}` subject on all four legs.
 *
 * The suite this replaces encoded BOTH the rule and its violation and was green on both:
 * `ep-session` asserted no standing EPS while `session-writer-grant` pinned the wildcard
 * `eps.<endpoint>.*.<epoch>.{in,out}` as reviewed literals. Flipping that one assertion would
 * leave the contradiction reintroducible by the next profile. So this sweep does not inspect the
 * profile under change; it enumerates EVERY mint profile and asks a question no wording can dodge:
 *
 *     can this credential touch a session rail that is not its own?
 *
 * It answers by NATS SUBJECT MATCHING, not string search. Each profile's rows are matched against
 * a foreign session's `in` and `out` rails with real wildcard semantics (`*` = one token, `>` =
 * the rest), so `eps.<e>.*.<epoch>.in`, `eps.>`, `cotal.<space>.>` and a bare `>` are all caught
 * by the same check, and a future row shape nobody anticipated is caught too.
 *
 * EXHAUSTIVENESS IS ENFORCED, NOT DECLARED. The producer table is keyed `Record<Profile, …>`, so
 * the compiler refuses a missing profile where this file is typechecked, and — because smoke files
 * are not in the typecheck project — the sweep ALSO proves at runtime that its key set is exactly
 * the profile set of `CREDENTIAL_LIFETIMES` (the frozen D5 table every profile must classify into).
 * A profile the sweep cannot construct FAILS; there is no skip list, because a skipped profile is
 * an escaped profile. `endpoint-serve` is deliberately unconstructible through `permissionsFor`
 * (its rows are emitted only by `mintCreds` behind the §13.1 issuance fence), so the table reaches
 * it through the SAME row builder that mint uses rather than skipping it.
 *
 * Run: pnpm smoke:eps-grant-sweep   (broker-free; part of smoke:ci).
 */
import {
  permissionsFor, epServeGrantRows, epsSubject, CREDENTIAL_LIFETIMES, DEV_OWNER,
  acceptedReadGrant, epCallerReplyFilter, epRequestGrantRows, mintGeneration, DISPLAY_LABEL_PURGE,
  artifactBucket, objectStoreStream, artifactIndexBuckets, artifactIndexStreamNames,
  type Profile,
} from "@cotal-ai/core";
import { readFileSync, writeSync } from "node:fs";

const recording = process.argv.includes("--record-off-channel-permissions");
const mainPermissionBytes = recording ? undefined : JSON.parse(readFileSync(new URL("./fixtures/off-channel-permissions-main.json", import.meta.url), "utf8")) as {
  commit: string; profiles: Record<string, object>;
};
const observedBytes: Record<string, object> = {};
function wholeRows(name: string, permissions: object): string[] {
  if (!Object.hasOwn(observedBytes, name) && mainPermissionBytes)
    c(`${name}: all off-state permission bytes match main`, JSON.stringify(permissions) === JSON.stringify(mainPermissionBytes.profiles[name]));
  observedBytes[name] = permissions;
  return rowsOf(permissions);
}

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; console.log(`  ✓ ${n}`); } else { fail++; console.log("  ✗ FAIL:", n, extra !== undefined ? JSON.stringify(extra) : ""); } };

const SPACE = "epssweep";
const EP = "manager";
const EPOCH = 7;
const MINE = "s".repeat(26);    // the one session a per-session credential is minted for
const FOREIGN = "f".repeat(26); // a DIFFERENT live session on the same endpoint + epoch
const UID = "u".repeat(26);
const IID = "i".repeat(26);
// The holder's incarnation uid rides the MINT PRINCIPAL (not the opts): the agent baseline and the
// operator instruments carry lifecycle-keyed ep caller rows, and their mint refuses without it.
const pr = { owner: DEV_OWNER, actor: "sweep", connId: "conn0123456789abcdef", lifecycleUid: UID };

/** NATS subject matching: `*` matches exactly one token, `>` matches one-or-more trailing tokens. */
function subjectMatches(pattern: string, subject: string): boolean {
  const p = pattern.split("."), s = subject.split(".");
  for (let i = 0; i < p.length; i++) {
    if (p[i] === ">") return s.length > i;
    if (i >= s.length) return false;
    if (p[i] !== "*" && p[i] !== s[i]) return false;
  }
  return p.length === s.length;
}

/** BOTH PLANES, DELIBERATELY, and only sound for the question §B asks. §B asserts the ABSENCE of any
 *  grant reaching a foreign session rail, and a leak is a leak whichever plane carries it, so merging
 *  is required there rather than a shortcut.
 *
 *  It is NOT sound for a question about a specific plane. A JetStream API subject is a request the
 *  client PUBLISHES, so a check that merges the planes and then claims "X may call Y" can pass on an
 *  unrelated subscribe grant. §C's first four cells read against this merged list and are named for a
 *  plane; what actually pins them is the exclusion in the cell below them — see the note there before
 *  reusing this helper for a positive capability claim. */
const rowsOf = (perm: unknown): string[] => {
  const p = perm as { pub?: { allow?: string[] }; sub?: { allow?: string[] } };
  return [...(p.pub?.allow ?? []), ...(p.sub?.allow ?? [])];
};
const via = (profile: Profile, opts: Record<string, unknown> = {}) => (): string[] =>
  wholeRows(profile, permissionsFor(profile, SPACE, pr, { ...opts, pluginChannelsEnabled: false }));
const viaEnvironment = (profile: Profile, actor: string) => (): string[] => {
  const owner = `u_${"a".repeat(26)}`;
  return wholeRows(profile, permissionsFor(profile, SPACE, { ...pr, owner, actor }, {
    pluginChannelsEnabled: false,
    environmentManager: { owner, instanceId: IID, lifecycleUid: UID,
      authorityEndpoint: "test.example.environment", authorityInstanceId: IID,
      expiresAt: Math.floor(Date.now() / 1000) + 240 },
  }));
};

/**
 * How each profile's rows are produced. Keyed `Record<Profile, …>` so the profile union drives it.
 * Every entry is a REPRESENTATIVE mint: the per-session profiles are pinned to `MINE`, so a row
 * that reaches `FOREIGN` is a genuine cross-session leak and not an artifact of the fixture.
 */
const PRODUCERS: Record<Profile, () => string[]> = {
  agent: via("agent", { allowSubscribe: ["general", "ops.>", ["ext", "linear", "inbox"].join(".")], allowPublish: ["general", ["ext", "linear", "inbox"].join(".")] }),
  observer: via("observer"),
  admin: via("admin"),
  supervisor: via("supervisor"),
  "manager-caller": via("manager-caller", { managerInstanceId: IID, capabilities: ["spawn", "run", "admin"] }),
  "remote-manager": () => [`manager_${IID}`, `manager_exec_${IID}`].flatMap((actor) =>
    wholeRows(actor, permissionsFor("remote-manager", SPACE,
      { ...pr, actor }, { remoteManager: { instanceId: IID, owner: DEV_OWNER, actor }, pluginChannelsEnabled: false }))),
  "environment-bootstrap": viaEnvironment("environment-bootstrap", `manager_bootstrap_${IID}`),
  "environment-manager-supervisor": viaEnvironment("environment-manager-supervisor", `manager_${IID}`),
  "environment-manager-executor": viaEnvironment("environment-manager-executor", `manager_exec_${IID}`),
  "environment-manager-goal-writer": viaEnvironment("environment-manager-goal-writer", `manager_goal_${IID}`),
  provisioner: via("provisioner"),
  deprovisioner: via("deprovisioner", { deprovisionTarget: { principal: `${DEV_OWNER}.worker`, lifecycleUid: UID } }),
  "retirement-requester": via("retirement-requester", { retirementRequester: { owner: DEV_OWNER, actor: "manager", uid: UID, target: { owner: DEV_OWNER, actor: "worker", lifecycleUid: UID } } }),
  "presence-keeper": via("presence-keeper", { presenceKeeper: { owner: DEV_OWNER, actor: "worker", lifecycleUid: UID } }),
  "lifecycle-executor": via("lifecycle-executor", { lifecycleExecutor: { owner: DEV_OWNER, actor: "worker", lifecycleUid: UID, alias: "worker" } }),
  "endpoint-serve-executor": via("endpoint-serve-executor", { endpointServeExecutor: { endpoint: EP, instanceId: IID } }),
  operator: via("operator"),
  purger: via("purger"),
  backup: via("backup", { backup: { operation: "inspect", selection: "full" } }),
  restore: via("restore", { restore: { operation: "initiate", stream: `CHAT_${SPACE}` } }),
  delivery: via("delivery"),
  "membership-rw": via("membership-rw"),
  "space-quiescence-reader": via("space-quiescence-reader"),
  probe: via("probe"),
  "channel-writer": via("channel-writer"),
  "channel-purger": via("channel-purger"),
  "static-label-purger": via("static-label-purger"),
  teardown: via("teardown"),
  "membership-store-recreate": via("membership-store-recreate"),
  "issued-store-recreate": via("issued-store-recreate"),
  "control-caller-privileged": via("control-caller-privileged"),
  "control-caller-admin": via("control-caller-admin"),
  deployer: via("deployer"),
  "agent-caller": via("agent-caller"),
  // `permissionsFor` refuses this one BY DESIGN (serve rows are emitted only by mintCreds behind
  // the §13.1 fence), so it is covered through the row builder the mint itself calls — covered,
  // never skipped.
  "endpoint-serve": () => {
    const g = epServeGrantRows(SPACE, { endpoint: EP, instanceId: IID, epoch: EPOCH, ephemeralCommands: ["ps", "attach"] });
    return [...g.pub, ...g.sub];
  },
  "goal-writer": via("goal-writer", { goalWriter: { endpoint: EP } }),
  "session-caller": via("session-caller", { sessionCaller: { endpoint: EP, sessionId: MINE, epoch: EPOCH } }),
  "dm-reader": via("dm-reader"),
  "session-ledger": via("session-ledger"),
  "session-serving": via("session-serving", { sessionServing: { endpoint: EP, sessionId: MINE, epoch: EPOCH } }),
  "run-driver": via("run-driver", { runDriver: { endpoint: EP, runId: "run-sweep", takeoverId: "tk000001", instanceId: IID, epoch: EPOCH } }),
  "run-mediator": via("run-mediator", { runMediator: { endpoint: EP, runId: "run-sweep", takeoverId: "tk000003", instanceId: IID, epoch: EPOCH } }),
  "run-operator": via("run-operator", { runOperator: { endpoint: EP, runId: "run-sweep", takeoverId: "tk000002" } }),
  "endpoint-evictor": via("endpoint-evictor"),
  issuer: via("issuer"),
  "registry-reader": via("registry-reader"),
  "run-admitter": via("run-admitter", { runAdmitter: { endpoint: EP, runId: "run-sweep" } }),
  "transfer-writer": via("transfer-writer", { transferWriter: { instanceId: IID, hex: "0".repeat(64) } }),
  "transfer-reader": via("transfer-reader", { transferReader: { instanceId: IID } }),
  "artifact-data": via("artifact-data"),
  "artifact-sweeper": via("artifact-sweeper"),
};

// ── exhaustiveness: the table's key set IS the profile set, proven at runtime ──────────────────
console.log("A. exhaustiveness: every mint profile is swept, none skipped");
{
  // The CredentialKind members that are NOT Profiles ($SYS creds minted outside permissionsFor).
  const NON_PROFILE_KINDS = ["membership-observer", "account-census", "connection-evictor"];
  const declared = Object.keys(CREDENTIAL_LIFETIMES).filter((k) => !NON_PROFILE_KINDS.includes(k)).sort();
  const swept = Object.keys(PRODUCERS).sort();
  const missing = declared.filter((k) => !swept.includes(k));
  const extra = swept.filter((k) => !declared.includes(k));
  c("the sweep covers EXACTLY the profiles of the frozen D5 lifetime table (a new profile fails here until it is swept)",
    missing.length === 0 && extra.length === 0, { missing, extra });
  c("every non-profile CredentialKind is accounted for explicitly (never silently dropped)",
    NON_PROFILE_KINDS.every((k) => k in CREDENTIAL_LIFETIMES), NON_PROFILE_KINDS);
}

// ── the sweep ──────────────────────────────────────────────────────────────────────────────────
const foreignRails = [
  epsSubject(SPACE, EP, FOREIGN, EPOCH, "in"),
  epsSubject(SPACE, EP, FOREIGN, EPOCH, "out"),
];
const myRails = [
  epsSubject(SPACE, EP, MINE, EPOCH, "in"),
  epsSubject(SPACE, EP, MINE, EPOCH, "out"),
];

console.log("B. no profile's credential can reach a session rail that is not its own");
{
  const leaks: Array<{ profile: string; row: string; reaches: string }> = [];
  const unconstructible: Array<{ profile: string; error: string }> = [];
  for (const [profile, produce] of Object.entries(PRODUCERS)) {
    let rows: string[];
    try {
      rows = produce();
    } catch (e) {
      // A profile the sweep cannot construct FAILS. It is never skipped: a skipped profile is an
      // escaped profile, and a guard with a skip list decays into the hand-maintained list this
      // sweep exists to replace.
      unconstructible.push({ profile, error: (e as Error).message });
      continue;
    }
    for (const row of rows) for (const rail of foreignRails) if (subjectMatches(row, rail)) leaks.push({ profile, row, reaches: rail });
  }
  c("every profile constructs (an unconstructible profile FAILS, never skips)", unconstructible.length === 0, unconstructible);
  c("NO profile's rows match a foreign session's `in`/`out` rail — no standing EPS grant on either side (SPEC 13.9)",
    leaks.length === 0, leaks);
}

console.log("C. the two per-session profiles DO reach their own rail (the sweep is not vacuous)");
{
  const caller = PRODUCERS["session-caller"]();
  const serving = PRODUCERS["session-serving"]();
  const [inMine, outMine] = myRails;
  // THESE FOUR ARE NAMED FOR A PLANE AND DO NOT TEST ONE. `rowsOf` merges pub+sub, so read alone
  // each of them would accept the opposite plane: "PUBLISHES its own `in`" is satisfied by a
  // subscribe grant on `in`. What makes them mean what they say is the ASYMMETRY cell below, whose
  // exclusions leave only one plane able to supply each match. Do not weaken or delete that cell
  // without giving these four their own plane-specific assertions first — it takes the meaning out
  // of all four without touching them and without reddening anything.
  c("session-caller PUBLISHES its own `in` rail", caller.some((r) => subjectMatches(r, inMine)), caller);
  c("session-caller SUBSCRIBES its own `out` rail", caller.some((r) => subjectMatches(r, outMine)), caller);
  c("session-serving SUBSCRIBES its own `in` rail", serving.some((r) => subjectMatches(r, inMine)), serving);
  c("session-serving PUBLISHES its own `out` rail", serving.some((r) => subjectMatches(r, outMine)), serving);
  // Asymmetry: the caller writes `in` and reads `out`; the serving side is the exact reverse
  // (§13.6 "the caller publishes in and subscribes out; the serving instance the reverse").
  //
  // LOAD-BEARING FOR THE FOUR CELLS ABOVE, not just for itself. Its four exclusions are what force
  // each merged-list match up there onto the plane its name claims: caller does not publish `out`,
  // so the caller's `out` match must be a subscribe; serving does not publish `in`, likewise.
  //
  // The exact `.includes()` here is deliberate where the cells above use `subjectMatches`. It is
  // STRICTER, not weaker: a wildcard pub grant would fail the positive halves (`callerPub.includes(
  // inMine)`) rather than sneak past the negative ones. That matters because a wildcard is the
  // specific regression to fear — `sessionServingPermissions` in provision.ts records that this
  // design REPLACED a standing writer holding `eps.<endpoint>.*.<epoch>.{in,out}`. Keep it exact.
  const pubOf = (p: Profile, opts: Record<string, unknown>) => ((permissionsFor(p, SPACE, pr, opts as never) as { pub?: { allow?: string[] } }).pub?.allow ?? []);
  const callerPub = pubOf("session-caller", { sessionCaller: { endpoint: EP, sessionId: MINE, epoch: EPOCH } });
  const servingPub = pubOf("session-serving", { sessionServing: { endpoint: EP, sessionId: MINE, epoch: EPOCH } });
  c("the pair is ASYMMETRIC: caller publishes ONLY `in`, serving publishes ONLY `out`",
    callerPub.includes(inMine) && !callerPub.includes(outMine) && servingPub.includes(outMine) && !servingPub.includes(inMine),
    { callerPub, servingPub });
}

console.log("D. the session-ledger (the durable revocation authority) holds NO session rail at all");
{
  const ledger = PRODUCERS["session-ledger"]();
  const anyRail = [...myRails, ...foreignRails];
  c("no `eps` row of any shape (the ledger authority never touches the byte rails)",
    !ledger.some((r) => anyRail.some((rail) => subjectMatches(r, rail))) && !ledger.some((r) => r.includes(".eps.")), ledger);
  c("it DOES hold the sessions-bucket ledger write (the sweep is not passing by holding nothing)",
    ledger.some((r) => r.startsWith("$KV.cotal_sessions_")), ledger);
}

console.log("E. only the artifacts service's two credentials reach the artifact stores");
{
  const OBJ_BUCKET = artifactBucket(SPACE), OBJ = objectStoreStream(OBJ_BUCKET);
  const indexBuckets = artifactIndexBuckets(SPACE), indexStreams = artifactIndexStreamNames(SPACE);
  // A value, read, consumer or purge row on the object store or an index bucket. STREAM.CREATE and
  // STREAM.INFO are setup, not reach, so the provisioner's create-or-verify rows are not counted.
  const reaches = (r: string) =>
    r.startsWith(`$O.${OBJ_BUCKET}`) || [OBJ, ...indexStreams].some((s) =>
      r.includes(`DIRECT.GET.${s}`) || r.includes(`MSG.GET.${s}`) || r.includes(`CONSUMER.CREATE.${s}`) || r.includes(`.PURGE.${s}`)) ||
    indexBuckets.some((b) => r.startsWith(`$KV.${b}`));
  const owners = new Set(["artifact-data", "artifact-sweeper"]);
  const leaks: Array<{ profile: string; row: string }> = [];
  for (const [profile, produce] of Object.entries(PRODUCERS)) {
    if (owners.has(profile)) continue;
    for (const row of produce()) if (reaches(row)) leaks.push({ profile, row });
  }
  c("no profile other than artifact-data and artifact-sweeper holds a value, read, consumer or purge row on the artifact stores",
    leaks.length === 0, leaks);
  c("the two owners DO reach the stores (the check is not vacuous)",
    PRODUCERS["artifact-data"]().some(reaches) && PRODUCERS["artifact-sweeper"]().some(reaches));
}

console.log("F. a user-view channel-purger holds exactly the accepted-row read, label-purge and the reply filter");
{
  const listing = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 3600), acceptedToken: "a".repeat(32) };
  const issued = { owner: pr.owner, actor: pr.actor, uid: UID, generation: listing.generation };
  const perm = permissionsFor("channel-purger", SPACE, pr, { listing, pluginChannelsEnabled: false }) as { pub: { allow: string[] }; sub: { allow: string[] } };
  const registry = `KV_cotal_channels_${SPACE}`;
  const purgeRows = epRequestGrantRows(SPACE, { endpoint: "auth", command: DISPLAY_LABEL_PURGE }, issued);
  const expected = {
    pub: ["$JS.API.INFO", `$KV.cotal_channels_${SPACE}.>`, `$JS.API.STREAM.INFO.${registry}`,
      `$JS.API.STREAM.MSG.GET.${registry}`, `$JS.API.DIRECT.GET.${registry}.>`,
      `$JS.API.STREAM.PURGE.CHAT_${SPACE}`, acceptedReadGrant(SPACE, listing.acceptedToken), ...purgeRows],
    sub: [`_INBOX_${pr.connId}.>`, epCallerReplyFilter(SPACE, issued)],
  };
  c("the user-view purger's exact request rows are the accepted-row read and one label-purge row on its own generation", purgeRows.length === 1 && purgeRows[0]!.includes(`.auth.label-purge.`) && purgeRows[0]!.includes(listing.generation), purgeRows);
  const plain = permissionsFor("channel-purger", SPACE, pr, { pluginChannelsEnabled: false }) as { pub: { allow: string[] }; sub: { allow: string[] } };
  c("the credentials-file purger (no listing) holds the one INFO row on the label stream and no listing rows", JSON.stringify({ pub: plain.pub.allow, sub: plain.sub.allow }) === JSON.stringify({
    pub: ["$JS.API.INFO", `$KV.cotal_channels_${SPACE}.>`, `$JS.API.STREAM.INFO.${registry}`, `$JS.API.STREAM.INFO.KV_cotal_display_labels_${SPACE}`,
      `$JS.API.STREAM.MSG.GET.${registry}`, `$JS.API.DIRECT.GET.${registry}.>`, `$JS.API.STREAM.PURGE.CHAT_${SPACE}`], sub: [`_INBOX_${pr.connId}.>`] }), plain);
  c("the user-view purger's exact rows (the list below is the whole credential)", JSON.stringify({ pub: perm.pub.allow, sub: perm.sub.allow }) === JSON.stringify(expected), { got: { pub: perm.pub.allow, sub: perm.sub.allow }, expected });
}

if (recording) for (const [name, rows] of Object.entries(observedBytes)) writeSync(1, `OFF_CHANNEL_PROFILE=${JSON.stringify([name, rows])}\n`);
else c("main parity fixture names every exercised profile", Object.keys(mainPermissionBytes?.profiles ?? {}).sort().join() === Object.keys(observedBytes).sort().join());
console.log(`\neps-grant-sweep: ${ok} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
