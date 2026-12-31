/**
 * The cells of the display label census that ask where a restore or backup scoped login can come from.
 * The scoped rows of the census table are permission objects the shipped builders produce when they are
 * handed a scope. These cells read the shipped source and drive the shipped doors to show that no
 * shipped path hands such a login out as a credential: the JWT mint, the generic mint command, the
 * auth callout and the serving listener's configuration.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_TOKEN_VIEWS } from "@cotal-ai/auth";
import { credsClaims, mintCreds, mintPublicUserJwt, newIdentity, permissionsFor, type SpaceAuth } from "@cotal-ai/core";
import { smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { DAEMON_ENDPOINT_BOOTSTRAPS, REMINTABLE_DAEMON_CREDS } from "@cotal-ai/workspace";
import {
  BIN_EXCLUDED, argumentsAt, binScripts, binSources, collectCalls, configVocabulary, constInitializer, functionText, listDiff, literalBranches, loginSites, loginsWithKey, namesIn, nonLiteralSites, objectsWithKeys, paramType,
  parseText, propertyReads, receivers, scopedLabel, scopedSites, shippedSources, siteLabel, usesOf, type Parsed, type Site,
} from "./_mint-source-census.js";

export type CellFn = (name: string, ok: boolean, detail?: unknown) => void;

const REPO = join(import.meta.dirname, "..", "..");
const BIN = join(REPO, "bin", "dist", "cotal.js");
const SCOPED = ["restore", "backup"];
const hasScoped = (names: readonly string[]): string[] => names.filter((n) => SCOPED.includes(n));
const quoted = (text: string | undefined): string[] => [...(text ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!);

/** Every non-literal profile argument of a mint call in shipped source: where its value comes from, which is read by the cell. */
const MINT_CREDS_NON_LITERAL: readonly string[] = [
  // The generic mint command: the person's --profile, held to agent, observer or admin by validateCredentialMintArguments (behaviour cell).
  "implementations/cli/src/commands/mint.ts :: profile",
  // issueProvisionedMint, the --provision half of the same command: its one caller passes that same --profile.
  "implementations/cli/src/commands/mint.ts :: args.profile",
  // doctor auth --fix: the profile column of REMINTABLE_DAEMON_CREDS (delivery and membership-rw).
  "implementations/cli/src/commands/doctor.ts :: entry.profile",
  // The same table, read by the renewal owner.
  "packages/workspace/src/renewal.ts :: profile",
  // The profile column of DAEMON_ENDPOINT_BOOTSTRAPS' storeCreds (artifact-data and artifact-sweeper).
  "packages/workspace/src/daemon-endpoint-bootstrap.ts :: cred.profile",
  // withDeliveryAdminEndpoint's typed parameter: "supervisor" | "endpoint-evictor".
  "implementations/auth/src/delivery-admin.ts :: profile",
  // withScopedEndpoint's typed parameter: "endpoint-evictor" | "observer" | "provisioner".
  "packages/workspace/src/endpoint-evict.ts :: profile",
  // A const in streamStateAt: provisioner for the dm and task streams, observer otherwise.
  "implementations/cli/src/lib/transient.ts :: profile",
  // A const in mintControlInstrument: control-caller-admin or control-caller-privileged by tier.
  "packages/workspace/src/connect.ts :: profile",
  // connectTargetOrThrow's `role`: every caller of connectOrThrow, connectOrExit and connectTargetOrThrow (read below).
  "packages/workspace/src/connect.ts :: role",
  "packages/workspace/src/connect.ts :: role",
  // A module const naming control-caller-privileged.
  "packages/workspace/src/control/manager.ts :: SCATTER_PROFILE",
];

/**
 * The one shipped call that mints a restore scoped login. verifyLiveRestoreGates reads the recorded endpoint gates of the
 * restored space with it, on the listener that is already up. Its scope admits message reads of the space's authority
 * bucket and nothing else, and the login is never handed out. A second call, another scope or another file is red.
 */
const GATE_CHECK_FILE = "implementations/cli/src/lib/restore-gates.ts";
const SCOPED_MINTS: readonly string[] = [`mintCreds @ ${GATE_CHECK_FILE} :: "restore" restore/authority-evidence`];

/** The callers that pass a non-literal role into connectOrThrow, connectOrExit or connectTargetOrThrow. */
const CONNECT_NON_LITERAL: readonly string[] = [
  // channels.ts: a const of three literals (channel-purger, channel-writer, operator).
  "connectOrThrow @ implementations/cli/src/commands/channels.ts :: profile",
  // history.ts: a conditional of admin and observer.
  "connectOrThrow @ implementations/cli/src/commands/history.ts :: v.dms ? \"admin\" : \"observer\"",
  // run-command.ts: openPlanes' typed parameter "run-driver" | "run-operator".
  "connectOrThrow @ implementations/runtime/src/run-command.ts :: role",
  // connectOrExit passes its own role on.
  "connectOrThrow @ packages/workspace/src/connect.ts :: role",
  // connectOrThrow passes its own role on.
  "connectTargetOrThrow @ packages/workspace/src/connect.ts :: role",
];

/** The one non-literal profile of a public-key mint: the sibling credential helper, called with literals or "goal-writer" | "session-ledger". */
const PUBLIC_JWT_NON_LITERAL: readonly string[] = ["implementations/auth/src/service-manager-issuance.ts :: profile"];

/** The non-literal profile arguments of permissionsFor in shipped source. */
const PERMISSIONS_FOR_NON_LITERAL: readonly string[] = [
  // The callout's injected hook (a validated token, not a profile name): it reads the token's own view.
  "implementations/auth/src/callout.ts :: token",
  // calloutPermissions: the bearer's view, a closed enum (USER_TOKEN_VIEWS, read at run time below).
  "implementations/auth/src/permissions.ts :: t.act.view",
];

/** Every addLogin call that names restore or backup: all on a broker that startIsolatedBroker started. */
const SCOPED_ADD_LOGIN: readonly string[] = [
  "implementations/cli/src/commands/backup.ts :: backup/inspect",
  "implementations/cli/src/commands/backup.ts :: backup/snapshot",
  "implementations/cli/src/lib/restore-streams.ts :: backup/plugin-state",
  "implementations/cli/src/lib/restore-streams.ts :: backup/snapshot",
  "implementations/cli/src/lib/restore-streams.ts :: restore/checkpoint",
  "implementations/cli/src/lib/restore-streams.ts :: restore/initiate",
  "implementations/cli/src/lib/restore-streams.ts :: restore/inventory",
  "implementations/cli/src/lib/restore-streams.ts :: restore/upload",
  "implementations/cli/src/lib/restore-streams.ts :: restore/validate",
  "implementations/cli/src/lib/restore-streams.ts :: restore/validate",
  "implementations/cli/src/lib/rolled-back-runs.ts :: backup/inspect",
  "implementations/cli/src/lib/rolled-back-runs.ts :: restore/journal",
  "implementations/cli/src/lib/rolled-back-runs.ts :: restore/validate",
];

/** The scope each isolated broker is started with. */
const INITIAL_SCOPES: readonly string[] = [
  "implementations/cli/src/commands/backup.ts :: backup",
  "implementations/cli/src/lib/restore-target-broker.ts :: restore/validate",
  "implementations/cli/src/lib/restore.ts :: restore/<operation>",
  "implementations/cli/src/lib/restore.ts :: restore/initiate",
  "implementations/cli/src/lib/rolled-back-runs.ts :: restore/journal",
];

/** The files that add a login to an isolated broker. restore-gates.ts adds only its own two gate logins, to read and to create the recorded endpoint gates. */
const BROKER_HOLDERS: readonly string[] = [
  "implementations/cli/src/commands/backup.ts",
  "implementations/cli/src/lib/restore-gates.ts",
  "implementations/cli/src/lib/restore-streams.ts",
  "implementations/cli/src/lib/rolled-back-runs.ts",
];

/** Where startIsolatedBroker is called: the private loopback broker of a backup, a restore and the rolled-back-run inspection. */
const BROKER_STARTS: readonly string[] = [
  "implementations/cli/src/commands/backup.ts :: createBackup",
  "implementations/cli/src/lib/restore-target-broker.ts :: startTargetBroker",
  "implementations/cli/src/lib/restore.ts :: openRestoreTarget",
  "implementations/cli/src/lib/restore.ts :: prepareRestore",
  "implementations/cli/src/lib/rolled-back-runs.ts :: inspectPreviousStore",
];

/** The one shipped login that may remove a stream: the label stream removal of `backup recover`, on the attempt's own loopback broker. */
const REMOVAL_LOGIN: readonly string[] = [
  'implementations/cli/src/lib/restore-streams.ts :: { profile: "infrastructure", streams: [], removeStreams: [name] }',
];
/** The one shipped call that hands the removal argument on to the permission builder: the dispatcher of addLogin. */
const REMOVAL_PERMISSIONS: readonly string[] = [
  "implementations/cli/src/lib/isolated-broker.ts :: operation.removeStreams",
];
/** The chain that reaches that login: the removal step is called from the backup command's recover step alone. */
const REMOVAL_CHAIN: readonly string[] = [
  "implementations/cli/src/lib/label-stream-removal.ts :: removeLabelStreamOfStoppedTarget",
  "implementations/cli/src/commands/backup-label-removal.ts :: removeUnderLock",
];

interface Calls { mint: Site[]; publicJwt: Site[]; perms: Site[]; connect: Site[]; all: Site[] }

function callsOf(sources: readonly Parsed[]): Calls {
  const mint = collectCalls(sources, "mintCreds", 2, 3);
  const publicJwt = collectCalls(sources, "mintPublicUserJwt", 2, 3);
  const perms = collectCalls(sources, "permissionsFor", 0, 3);
  const connect = [
    ...collectCalls(sources, "connectOrThrow", 1, 2), ...collectCalls(sources, "connectOrExit", 1, 2), ...collectCalls(sources, "connectTargetOrThrow", 1, 2),
    ...collectCalls(sources, "withScopedEndpoint", 1, 4), ...collectCalls(sources, "withDeliveryAdminEndpoint", 1, 4),
  ];
  return { mint, publicJwt, perms, connect, all: [...mint, ...publicJwt, ...perms, ...connect] };
}

function totals(label: string, sources: readonly Parsed[]): string {
  const c = callsOf(sources), l = loginSites(sources);
  const literal = c.mint.filter((s) => s.literal !== undefined).length;
  const starts = usesOf(sources, ["startIsolatedBroker"]).filter((u) => u.kind === "call").length;
  return `  ${label}: ${sources.length} files; ${c.mint.length} mintCreds (${literal} literal, ${c.mint.length - literal} not), ${c.publicJwt.length} mintPublicUserJwt, ${c.perms.length} permissionsFor, ${c.connect.length} connect helpers, ${l.added.length} addLogin, ${l.initial.length} initialScope, ${starts} startIsolatedBroker`;
}

function sourceCells(cell: CellFn, sources: readonly Parsed[]): { mint: Site[]; connect: Site[] } {
  const { mint, publicJwt, perms, connect, all } = callsOf(sources);
  const literal = mint.filter((s) => s.literal !== undefined).length;
  console.log(`  read ${sources.length} shipped source files: ${mint.length} mintCreds calls (${literal} with a literal profile, ${mint.length - literal} without), ${publicJwt.length} mintPublicUserJwt, ${perms.length} permissionsFor, ${connect.length} profile-taking connect helpers`);
  const flagged = scopedSites(all).map(scopedLabel), diffScoped = listDiff(flagged, SCOPED_MINTS);
  cell(`no shipped call of mintCreds, mintPublicUserJwt, permissionsFor or a profile-taking connect helper names restore or backup, or passes a restore or backup scope, except the one read-only gate check in restore-gates.ts (${all.length} calls read)`,
    all.length > 100 && mint.length > 100 && diffScoped.added.length + diffScoped.removed.length === 0, { calls: all.length, flagged, diffScoped });
  const oneMore = (file: string, call: string) =>
    listDiff([...flagged, ...scopedSites(collectCalls([parseText(file, `async function f() { ${call}; }`)], "mintCreds", 2, 3)).map(scopedLabel)], SCOPED_MINTS).added.length;
  const gateCheck = 'await mintCreds(auth, id, "restore", { restore: { operation: "authority-evidence" } })';
  const more = [
    oneMore("implementations/cli/src/lib/new.ts", gateCheck),
    oneMore(GATE_CHECK_FILE, gateCheck),
    oneMore(GATE_CHECK_FILE, 'await mintCreds(auth, id, "restore", { restore: { operation: "initiate", stream } })'),
    oneMore(GATE_CHECK_FILE, 'await mintCreds(auth, id, "restore", { restore })'),
  ];
  cell(`control: the gate check's own call is flagged in another file, a second time in its own file, and there with another or an unreadable scope (${more.join(",")})`,
    more.every((n) => n === 1), { more });
  const synth = (call: string) => scopedSites(collectCalls([parseText("synthetic.ts", `async function f() { ${call}; }`)], "mintCreds", 2, 3)).length;
  const known = mint.some((s) => s.file === "implementations/cli/src/commands/up-stores.ts" && s.literal === "provisioner");
  const controls = [
    synth('await mintCreds(auth, id, "restore", { restore: { operation: "initiate", stream } })'),
    synth('await mintCreds(auth, id, "backup", { backup: { operation: "inspect", selection: "full" } })'),
    synth('await mintCreds(auth, id, "provisioner", { restore: { operation: "initiate", stream } })'),
    synth('await mintCreds(auth, id, flag ? "backup" : "agent")'),
    synth('await mintCreds(auth, id, "provisioner")'),
  ];
  cell(`control: the matcher holds a known call (a literal provisioner in up-stores.ts) and flags the synthetic restore, backup, restore-key and conditional calls but not the plain one (${controls.join(",")})`,
    known && controls.slice(0, 4).every((n) => n === 1) && controls[4] === 0, { known, controls });
  const found = [...nonLiteralSites(mint).map((s) => `${s.file} :: ${s.arg}`), ...nonLiteralSites(publicJwt).map((s) => `${s.file} :: ${s.arg}`)];
  const pinned = [...MINT_CREDS_NON_LITERAL, ...PUBLIC_JWT_NON_LITERAL];
  const diff = listDiff(found, pinned), diffConnect = listDiff(nonLiteralSites(connect).map(siteLabel), CONNECT_NON_LITERAL);
  const diffPerms = listDiff(nonLiteralSites(perms).map((s) => `${s.file} :: ${s.arg}`), PERMISSIONS_FOR_NON_LITERAL);
  cell(`the non-literal profile arguments are exactly the ${pinned.length} pinned mint sites, ${CONNECT_NON_LITERAL.length} connect callers and ${PERMISSIONS_FOR_NON_LITERAL.length} permissionsFor sites (a new one turns this red)`,
    diff.added.length + diff.removed.length + diffConnect.added.length + diffConnect.removed.length + diffPerms.added.length + diffPerms.removed.length === 0, { diff, diffConnect, diffPerms });
  const extra = listDiff([...found, "implementations/new/src/x.ts :: kind"], pinned);
  cell("control: one more non-literal mint site, added to what was found, is reported by the same comparison", extra.added.length === 1 && extra.removed.length === 0, extra);
  return { mint, connect };
}

function seeMintCells(cell: CellFn, sources: readonly Parsed[]): void {
  const jwt = "packages/core/src/provision-jwt.ts";
  const callout = "implementations/auth/src/permissions.ts";
  const authority = "implementations/auth/src/callout-authority.ts";
  const sites = (name: string, index: number) => argumentsAt(sources, name, index);
  // The other signers are authority clients, bootstrap/observer material, the dedicated
  // native service signer, renewal of the callout account's own service and sentinel, and the reader of
  // the request account, a user of another account that reads one endpoint's requests and publishes nothing.
  const signers = listDiff(collectCalls(sources, "encodeUser", 0, 3).map(siteLabel), [
    "encodeUser @ implementations/auth/src/authority-client.ts :: label",
    'encodeUser @ implementations/auth/src/callout.ts :: "callout"',
    'encodeUser @ implementations/auth/src/callout.ts :: "sentinel"',
    "encodeUser @ implementations/auth/src/callout.ts :: name",
    'encodeUser @ implementations/auth/src/service-caller-payload-bootstrap.ts :: "service-caller-payload-observer"',
    "encodeUser @ implementations/auth/src/store.ts :: name",
    'encodeUser @ packages/core/src/request-account.ts :: "request-reader"',
    ...["profile", "profile", "identity.name", '"membership-observer"', '"account-census"', '"claims-updater"', '"connection-evictor"']
      .map(label => `encodeUser @ ${jwt} :: ${label}`),
  ]);
  const projections = collectCalls(sources, "mintPermissionsFor", 0, 3);
  const projected = listDiff(projections.map(siteLabel), [
    `mintPermissionsFor @ ${jwt} :: profile`, `mintPermissionsFor @ ${jwt} :: profile`, `mintPermissionsFor @ ${jwt} :: profile`,
    `mintPermissionsFor @ ${callout} :: "agent"`, `mintPermissionsFor @ ${callout} :: "deployer"`,
  ]);
  const implicit = projections.filter(s => !s.keys.includes("seeActivation")).map(siteLabel);
  const activation = constInitializer(sources.find(p => p.file === callout)!, "seeActivation");
  const calloutListings = sites("issueListing", 0).filter(site => site.startsWith(`${callout} :: `));
  const dormantInputs = activation?.getText() === '"not-activated"' &&
    sites("mintPermissionsFor", 3).filter(site => site.startsWith(`${jwt} :: `)).every(site => site.endsWith('seeActivation: "not-activated" }')) &&
    calloutListings.length === 4 && calloutListings.every(site => /, seeActivation(?:: "not-activated")?, (?:defer: [^,]+, )?mint:/.test(site));
  const analytical = listDiff(collectCalls(sources, "permissionsFor", 0, 3)
    .filter(s => s.literal === "agent" || s.literal === "deployer").map(siteLabel), [
    'permissionsFor @ implementations/auth/src/current-capability-grant.ts :: "agent"',
    'permissionsFor @ implementations/auth/src/current-capability-grant.ts :: "deployer"',
    'permissionsFor @ packages/core/src/grant-bound.ts :: "agent"',
    'permissionsFor @ packages/core/src/grant-bound.ts :: "agent"',
    'permissionsFor @ packages/workspace/src/endpoint-caller.ts :: "agent"',
  ]);
  const listing = listDiff(collectCalls(sources, "prepareListing", 0, 1).map(s => `${s.file} :: ${s.keys.join(",")}`), [
    `${jwt} :: space,owner,actor,uid,connId,horizon,sources,expiresAt,seeActivation`,
    `${authority} :: space,owner,actor,uid,connId,horizon,sources,expiresAt,seeActivation,beforeRelease`,
  ]);
  const productionActivation = sources.filter(({ sf }) => /\bseeActivation(?:\s*:\s*SeeActivation\s*=|\s*:)\s*["']activated["']/.test(sf.text)).map(p => p.file);
  cell("static and callout mints pass explicit dormant see inputs through to the permission and listing builders",
    [projected, analytical, listing, signers].every(d => d.added.length + d.removed.length === 0) && implicit.length + productionActivation.length === 0 && dormantInputs,
    { projected, analytical, listing, signers, implicit, productionActivation, dormantInputs });
  const probe = parseText("synthetic.ts", 'mintPermissionsFor("agent", space, principal, {});');
  const forgotten = listDiff(argumentsAt([...sources, probe], "mintPermissionsFor", 3), sites("mintPermissionsFor", 3));
  cell("control: an agent mint that omits its activation input is an unaccounted-for source site",
    forgotten.added.join() === "synthetic.ts :: {}" && forgotten.removed.length === 0, forgotten);
}

/** The JavaScript under bin: the package's install, build and pack scripts. None is excluded; they are read like the TypeScript and listed here so a new one is looked at. */
const BIN_EXCLUDED_PINNED: readonly string[] = ["bin/smoke", "bin/seeded-connectors"];
const BIN_SCRIPTS: readonly string[] = ["bin/scripts/copy-seeded-connectors.mjs", "bin/scripts/desktop-command.cjs", "bin/scripts/pin-npm-node.cjs", "bin/scripts/write-seeded-installers.mjs"];

/** The walk of bin: every .ts, .tsx and script under it but bin/smoke, read with the same calls and the same pins as the rest. */
function binCells(cell: CellFn, old: readonly Parsed[], bin: readonly Parsed[], scripts: readonly Parsed[]): void {
  console.log(totals("source set before this walk (packages, implementations, extensions)", old));
  console.log(totals("bin (published cotal-ai: composition root and daemon, scripts included)", bin));
  console.log("  examples/ is not walked: it is never published.");
  console.log(`  excluded under bin: ${BIN_EXCLUDED.map((e) => `${e.dir} (${e.reason})`).join("; ")}`);
  const calls = callsOf(bin), l = loginSites(bin);
  const names = ["mintCreds", "mintPublicUserJwt", "permissionsFor", "addLogin", "startIsolatedBroker", "initialScope", "backupProfilePermissions", "restoreProfilePermissions", "IsolatedBroker"];
  const hits = usesOf(bin, names).map((u) => `${u.file} :: ${u.name} (${u.kind})`);
  const flagged = scopedSites(calls.all).map(siteLabel);
  const lib = bin.filter((p) => p.file.endsWith(".ts") || p.file.endsWith(".tsx")).length;
  cell(`bin: ${bin.length} files read (${lib} TypeScript, ${scripts.length} scripts), everything under bin but ${BIN_EXCLUDED.map((e) => e.dir).join(" and ")} (listed with their reasons above; examples/ is not walked because it is never published); no mint, permission, login or isolated-broker name is used there, so no profile, restore scope or backup scope can be minted from it (${calls.all.length} profile calls, ${l.added.length} addLogin, ${hits.length} uses of ${names.length} names)`,
    lib > 100 && BIN_EXCLUDED.map((e) => e.dir).join() === BIN_EXCLUDED_PINNED.join() && BIN_EXCLUDED.every((e) => e.reason.length > 0) && scripts.map((p) => p.file).join() === BIN_SCRIPTS.join() && bin.every((p) => p.file.startsWith("bin/") && BIN_EXCLUDED.every((e) => !p.file.startsWith(`${e.dir}/`))) &&
      calls.all.length === 0 && flagged.length === 0 && l.added.length === 0 && l.initial.length === 0 && hits.length === 0, { calls: calls.all.map(siteLabel), flagged, logins: l, hits });
  const synthetic = [parseText("bin/daemon/synthetic.ts", 'async function f() { await mintCreds(auth, id, "restore", { restore: { operation: "initiate", stream } }); await mintCreds(auth, id, kind); await b.addLogin({ profile: "backup", scope: { operation: "snapshot" } }); }')];
  const sc = callsOf(synthetic), sl = loginSites(synthetic);
  const root = mkdtempSync(join(tmpdir(), "cotal-census-bin-"));
  try {
    for (const rel of ["bin/a.ts", "bin/daemon/b.tsx", "bin/smoke/c.ts", "bin/seeded-connectors/c.js", "bin/node_modules/d.ts", "bin/dist/e.ts", "bin/scripts/f.mjs", "bin/x.d.ts", "packages/g.ts"]) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), "export {};\n");
    }
    const walked = binSources(root).map((p) => p.file).join(), scriptsWalked = binScripts(root).map((p) => p.file).join();
    cell(`control: a synthetic bin source with a restore mint, a non-literal mint and a backup login is flagged (${scopedSites(sc.all).length} scoped, ${nonLiteralSites(sc.all).length} non-literal, ${sl.added.length} login), and the walker keeps bin/a.ts, bin/daemon/b.tsx and bin/x.d.ts, reads bin/scripts/f.mjs, and drops bin/smoke, bin/seeded-connectors, node_modules and dist`,
      scopedSites(sc.all).length === 1 && nonLiteralSites(sc.all).length === 1 && listDiff(sl.added, SCOPED_ADD_LOGIN).added.length === 1 &&
        walked === "bin/a.ts,bin/daemon/b.tsx,bin/x.d.ts" && scriptsWalked === "bin/scripts/f.mjs", { walked, scriptsWalked });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function profilesOfCallers(sources: readonly Parsed[], connect: readonly Site[]): string[] {
  const file = (path: string) => sources.find((p) => p.file === path)!;
  const channels = literalBranches(constInitializer(file("implementations/cli/src/commands/channels.ts"), "profile", "channels")) ?? [];
  const runRole = quoted(paramType(file("implementations/runtime/src/run-command.ts"), "openPlanes", "role"));
  return [...new Set([...connect.flatMap((s) => s.branches ?? []), ...channels, ...runRole])];
}

function resolutionCell(cell: CellFn, sources: readonly Parsed[], connect: readonly Site[]): void {
  const file = (path: string) => sources.find((p) => p.file === path)!;
  const table = REMINTABLE_DAEMON_CREDS.map((e) => e.profile);
  const bootstraps = Object.values(DAEMON_ENDPOINT_BOOTSTRAPS).flatMap((make) => make().storeCreds.map((c) => c.profile));
  const mintText = functionText(file("packages/workspace/src/credential-actions.ts"), "validateCredentialMintArguments") ?? "";
  const accepted = quoted(/\[("[a-z-]+"(?:, "[a-z-]+")*)\]\.includes\(String\(profile\)\)/.exec(mintText)?.[1]);
  const callers = profilesOfCallers(sources, connect);
  const reach: Record<string, string[]> = {
    "mint command validator": accepted,
    "doctor and renewal table (REMINTABLE_DAEMON_CREDS)": table,
    "daemon endpoint store credentials": bootstraps,
    "withDeliveryAdminEndpoint": quoted(paramType(file("implementations/auth/src/delivery-admin.ts"), "withDeliveryAdminEndpoint", "profile")),
    "withScopedEndpoint": quoted(paramType(file("packages/workspace/src/endpoint-evict.ts"), "withScopedEndpoint", "profile")),
    "streamStateAt": literalBranches(constInitializer(file("implementations/cli/src/lib/transient.ts"), "profile", "streamStateAt")) ?? [],
    "mintControlInstrument": literalBranches(constInitializer(file("packages/workspace/src/connect.ts"), "profile", "mintControlInstrument")) ?? [],
    "SCATTER_PROFILE": literalBranches(constInitializer(file("packages/workspace/src/control/manager.ts"), "SCATTER_PROFILE")) ?? [],
    "every connect caller": callers,
    "callout views (USER_TOKEN_VIEWS)": [...USER_TOKEN_VIEWS],
  };
  const doctorUses = usesOf([file("implementations/cli/src/commands/doctor.ts")], ["REMINTABLE_DAEMON_CREDS"]).length;
  const empty = Object.entries(reach).filter(([, v]) => v.length === 0).map(([k]) => k);
  const bad = Object.entries(reach).filter(([, v]) => hasScoped(v).length > 0).map(([k]) => k);
  const total = Object.values(reach).reduce((n, v) => n + v.length, 0);
  console.log(`  profiles each non-literal site can take: ${Object.entries(reach).map(([k, v]) => `${k}=[${v.join(",")}]`).join("; ")}`);
  cell(`each non-literal profile resolves, by the shipped table, type or const, to names with no restore or backup (${Object.keys(reach).length} sources, ${total} names; doctor reads the table in ${doctorUses} places)`,
    empty.length === 0 && bad.length === 0 && doctorUses > 0 && accepted.join() === "agent,observer,admin", { empty, bad, accepted });
  const dirty = { ...reach, "synthetic table": [...table, "restore"] };
  cell("control: the same check reports a table that held restore", Object.entries(dirty).filter(([, v]) => hasScoped(v).length > 0).map(([k]) => k).join() === "synthetic table");
}

interface Run { status: number; out: Record<string, any> | undefined; stdout: string; stderr: string; wrote: string[] }

function mintCommand(args: readonly string[]): Run {
  const root = mkdtempSync(join(tmpdir(), "cotal-census-mint-"));
  try {
    const home = join(root, "home"), cfg = join(root, "cfg");
    for (const dir of [join(root, ".cotal"), home, cfg]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_")));
    const r = spawnSync("node", [BIN, "auth", "mint", "census", ...args, "--json"], {
      cwd: root, encoding: "utf8", timeout: 120_000,
      env: { ...env, ...smokeTelemetryOff, COTAL_HOME: home, XDG_CONFIG_HOME: cfg, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" },
    });
    let out: Run["out"];
    try { out = JSON.parse(r.stdout.split("\n").filter(Boolean)[0] ?? "") as Run["out"]; } catch { out = undefined; }
    const wrote = readdirSync(root).filter((e) => ![".cotal", "home", "cfg"].includes(e)).concat(readdirSync(cfg), readdirSync(home), readdirSync(join(root, ".cotal")));
    return { status: r.status ?? -1, out, stdout: r.stdout, stderr: r.stderr, wrote };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const INTERNAL = "auth mint supports agent, observer or admin; internal service profiles are not exposed";

function commandCells(cell: CellFn): void {
  const forms: Array<[string, string[], RegExp]> = [];
  for (const p of SCOPED) {
    forms.push([`--profile ${p}`, ["--profile", p], new RegExp(`^${INTERNAL}$`)]);
    forms.push([`--profile=${p}`, [`--profile=${p}`], new RegExp(`^${INTERNAL}$`)]);
    forms.push([`--profile ${p} --allow-publish x`, ["--profile", p, "--allow-publish", "x"], new RegExp(`^${INTERNAL}$`)]);
    forms.push([`--profile ${p} --restore initiate`, ["--profile", p, "--restore", "initiate"], /^Unknown option '--restore'$/]);
    forms.push([`--profile ${p} --backup=snapshot`, ["--profile", p, "--backup=snapshot"], /^Unknown option '--backup'$/]);
    forms.push([`--profile ${p} --scope restore`, ["--profile", p, "--scope", "restore"], /^a flag does not belong to credential minting$/]);
    forms.push([`--profile ${p} --endpoint x --out o`, ["--profile", p, "--endpoint", "x", "--out", "o"], /^endpoint caller minting does not combine with fixed profiles/]);
  }
  const runs = forms.map(([label, args, text]) => ({ label, text, run: mintCommand(args) }));
  const wrong = runs.filter(({ run, text }) => !(run.status === 1 && run.out?.outcome === "refused" && run.out.error?.code === "USAGE_INVALID" && text.test(String(run.out.error.message)) && run.stderr === "" && run.wrote.length === 0))
    .map(({ label, run }) => ({ label, status: run.status, out: run.out, stderr: run.stderr, wrote: run.wrote }));
  for (const { label, run } of runs.filter(({ label }) => /^--profile[ =](restore|backup)$/.test(label)))
    console.log(`  mint ${label}: exit ${run.status} ${run.stdout.trim()}`);
  cell(`the generic mint command refuses profile restore and backup in ${runs.length} forms of its options (exit 1, refused, USAGE_INVALID, the refusal text, nothing written)`, wrong.length === 0 && runs.length === 14, wrong);
  const control = mintCommand(["--profile", "observer"]), agent = mintCommand(["--profile", "agent"]);
  console.log(`  control mint --profile observer: exit ${control.status} ${control.stdout.trim()}`);
  cell("control: the same command with profile observer or agent passes the profile gate and stops later, at target resolution (exit 2, TARGET_NOT_FOUND)",
    [control, agent].every((r) => r.status === 2 && r.out?.error?.code === "TARGET_NOT_FOUND" && r.wrote.length === 0), { control: control.out, agent: agent.out });
}

async function doorCells(cell: CellFn, auth: SpaceAuth, stream: string): Promise<void> {
  const pr = { owner: "local", actor: "census", connId: "conn0123456789abcdef" };
  const thrown = async (run: () => unknown): Promise<string> => { try { await run(); return "<no error>"; } catch (e) { return e instanceof Error ? e.message : String(e); } };
  const texts = {
    permRestore: await thrown(() => permissionsFor("restore", auth.space, pr, {})),
    permBackup: await thrown(() => permissionsFor("backup", auth.space, pr, {})),
    permUndefined: await thrown(() => permissionsFor("restore", auth.space, pr, { restore: undefined })),
    mintRestore: await thrown(() => mintCreds(auth, newIdentity(), "restore")),
    mintBackup: await thrown(() => mintCreds(auth, newIdentity(), "backup")),
    publicRestore: await thrown(() => mintPublicUserJwt(auth, newIdentity().id, "restore", { expiresInSeconds: 60 })),
    publicBackup: await thrown(() => mintPublicUserJwt(auth, newIdentity().id, "backup", { expiresInSeconds: 60 })),
  };
  console.log(`  thrown: ${JSON.stringify(texts)}`);
  cell("permissionsFor and the JWT mints refuse restore and backup with no scope, with the shipped texts (7 refusals)",
    texts.permRestore === "permissionsFor: restore requires opts.restore" && texts.permUndefined === texts.permRestore && texts.permBackup === "permissionsFor: backup requires opts.backup" &&
      texts.mintRestore === texts.permRestore && texts.mintBackup === texts.permBackup &&
      texts.publicRestore === 'mintPublicUserJwt: profile "restore" is not part of the closed remote manager protocol' && texts.publicBackup === 'mintPublicUserJwt: profile "backup" is not part of the closed remote manager protocol', texts);
  const scoped = await mintCreds(auth, newIdentity(), "restore", { restore: { operation: "initiate", stream } });
  const claims = credsClaims(scoped);
  const allow = (claims.nats as unknown as { pub?: { allow?: string[] } } | undefined)?.pub?.allow ?? [];
  cell("control: the shipped mintCreds does mint a restore credential when it is handed a scope, so the source census above is the fence (the credential allows STREAM.RESTORE on the label stream)",
    claims.name === "restore" && allow.includes(`$JS.API.STREAM.RESTORE.${stream}`), { name: claims.name, allow });
}

function scopedRowCells(cell: CellFn, sources: readonly Parsed[]): void {
  const file = (path: string) => sources.find((p) => p.file === path)!;
  const logins = loginSites(sources);
  const scopedAdd = logins.added.filter((s) => SCOPED.some((p) => s.includes(` :: ${p}/`)));
  const diffAdd = listDiff(scopedAdd, SCOPED_ADD_LOGIN), diffInitial = listDiff(logins.initial, INITIAL_SCOPES);
  const starts = usesOf(sources, ["startIsolatedBroker"]).filter((u) => u.kind === "call").map((u) => `${u.file} :: ${u.inside.replace("function ", "")}`);
  const diffStarts = listDiff(starts, BROKER_STARTS);
  const recv = [...new Set(receivers(sources, "addLogin"))];
  const members = usesOf(sources, ["addLogin"]).filter((u) => u.kind === "declaration").map((u) => u.file);
  cell(`the ${scopedAdd.length} addLogin calls that name restore or backup, the ${logins.initial.length} initial scopes and the ${starts.length} startIsolatedBroker calls are exactly the pinned ones`,
    diffAdd.added.length + diffAdd.removed.length + diffInitial.added.length + diffInitial.removed.length + diffStarts.added.length + diffStarts.removed.length === 0, { diffAdd, diffInitial, diffStarts });
  const diffHolders = listDiff(recv, BROKER_HOLDERS.map((f) => `${f} :: broker`));
  const brokerTypes = BROKER_HOLDERS
    .flatMap((f) => usesOf([file(f)], ["IsolatedBroker"]).filter((u) => u.kind !== "import").map(() => f));
  cell(`addLogin is declared once, in isolated-broker.ts, and every call is made on a receiver named broker in the ${BROKER_HOLDERS.length} pinned files that hold an IsolatedBroker (${brokerTypes.length} uses of the type)`,
    members.length === 2 && members.every((f) => f === "implementations/cli/src/lib/isolated-broker.ts") && diffHolders.added.length + diffHolders.removed.length === 0 && brokerTypes.length > 10, { members, diffHolders });
  const synthLogin = loginSites([parseText("implementations/cli/src/lib/new.ts", 'async function f(b) { await b.addLogin({ profile: "restore", scope: { operation: "initiate", stream } }); }')]).added
    .filter((s) => s.includes(" :: restore/"));
  cell("control: a synthetic addLogin of a restore scope in another file is reported as a site that is not pinned", listDiff(synthLogin, SCOPED_ADD_LOGIN).added.length === 1, synthLogin);
  const iso = file("implementations/cli/src/lib/isolated-broker.ts");
  const loopback = constInitializer(iso, "LOOPBACK");
  const config = functionText(iso, "authenticatedConfig") ?? "";
  cell("the only configuration that holds a restore or backup login is authenticatedConfig of the isolated broker, written for a listener on 127.0.0.1 that startIsolatedBroker starts",
    loopback !== undefined && loopback.getText() === '"127.0.0.1"' && /host:\s*LOOPBACK/.test(config) && config.includes("logins.map") && starts.length === BROKER_STARTS.length, { loopback: loopback?.getText() });
  const removals = loginsWithKey(sources, "removeStreams"), builders = argumentsAt(sources, "infrastructureMaintenancePermissions", 3);
  const second = parseText("implementations/cli/src/lib/new.ts", 'async function f(broker) { await broker.addLogin({ profile: "infrastructure", streams: [], removeStreams: [name] }); infrastructureMaintenancePermissions(id, [], [], [name]); }');
  const secondLogin = listDiff(loginsWithKey([second], "removeStreams"), REMOVAL_LOGIN).added, secondBuilder = listDiff(argumentsAt([second], "infrastructureMaintenancePermissions", 3), REMOVAL_PERMISSIONS).added;
  const chain = usesOf(sources, ["removeDriftedDisplayLabels", "removeLabelStreamOfStoppedTarget"]).filter((u) => u.kind === "call").map((u) => `${u.file} :: ${u.inside.replace("function ", "")}`);
  cell("exactly one shipped addLogin passes removeStreams and exactly one call hands a fourth argument to infrastructureMaintenancePermissions, and the removal step has the one caller that backup recover reaches, all pinned by file and argument text; a second of either is reported (control)",
    listDiff(removals, REMOVAL_LOGIN).added.length + listDiff(removals, REMOVAL_LOGIN).removed.length + listDiff(builders, REMOVAL_PERMISSIONS).added.length + listDiff(builders, REMOVAL_PERMISSIONS).removed.length === 0 &&
      removals.length === 1 && builders.length === 1 && secondLogin.length === 1 && secondBuilder.length === 1 &&
      listDiff(chain, REMOVAL_CHAIN).added.length + listDiff(chain, REMOVAL_CHAIN).removed.length === 0, { removals, builders, chain, secondLogin, secondBuilder });
  writerCells(cell, sources);
}

const WRITER_FORBIDDEN = ["permissionsFor", "backupProfilePermissions", "restoreProfilePermissions", "profilePermissions", "IsolatedBroker", "addLogin"];
/** What a per-user block of a rendered server configuration is made of: these property names, or these words inside a string or template. */
const CONFIG_USER_NAMES = ["users", "user", "permissions", "publish", "subscribe", "allow_responses", "authorization"];
const CONFIG_USER_TEXT = /\busers?\s*[:{=\[]|\bpermissions\s*[:{=]|allow_responses|\bpublish\s*[:{]|\bsubscribe\s*[:{]/;
const userBlock = (p: Parsed): string[] => {
  const v = configVocabulary(p);
  return [...CONFIG_USER_NAMES.filter((n) => v.names.has(n)), ...(CONFIG_USER_TEXT.test(v.text) ? ["<text>"] : [])];
};

function writerCells(cell: CellFn, sources: readonly Parsed[]): void {
  const file = (path: string) => sources.find((p) => p.file === path)!;
  const renderer = file("packages/core/src/provision-server-config.ts"), caller = file("implementations/cli/src/commands/up-broker-auth.ts");
  const held = [
    { w: renderer.file, names: [...WRITER_FORBIDDEN, "mintCreds"].filter((n) => namesIn(renderer).has(n)), userBlock: userBlock(renderer) },
    { w: caller.file, names: WRITER_FORBIDDEN.filter((n) => namesIn(caller).has(n)), userBlock: userBlock(caller) },
  ];
  const callers = usesOf(sources, ["serverConfig", "openServerConfig"]).filter((u) => u.kind === "call").map((u) => `${u.file} :: ${u.inside.replace("function ", "")}`);
  const grants = usesOf(sources, ["backupProfilePermissions", "restoreProfilePermissions"]).filter((u) => u.kind === "call").map((u) => `${u.file} :: ${u.inside.replace("function ", "")}`);
  const reads = propertyReads(sources, "opts", ["backup", "restore"]).map((r) => r.split(" :: ")[0]!);
  const renderers = objectsWithKeys(sources, ["allow_responses"]);
  const pinnedCallers = ["implementations/cli/src/commands/up-broker-auth.ts :: authSetupUnderClaimLock", "implementations/cli/src/commands/up-broker-auth.ts :: writeOpenBrokerConf"];
  const pinnedGrants = ["implementations/cli/src/lib/isolated-broker.ts :: loginPermissions", "implementations/cli/src/lib/isolated-broker.ts :: loginPermissions", "packages/core/src/provision-permissions.ts :: profilePermissions", "packages/core/src/provision-permissions.ts :: profilePermissions"];
  const diffCallers = listDiff(callers, pinnedCallers), diffGrants = listDiff(grants, pinnedGrants);
  cell(`no serving listener writes a restore or backup login: serverConfig and openServerConfig (${callers.length} calls, both in up-broker-auth.ts) render no per-user block and their files name none of the permission builders, IsolatedBroker or addLogin; the scoped builders are called ${grants.length} times, by the isolated broker and by permissionsFor, which reads opts.backup and opts.restore ${reads.length} times and only there; the only code that renders a user's permissions into a configuration is isolated-broker.ts`,
    held.every((h) => h.names.length === 0 && h.userBlock.length === 0) && diffCallers.added.length + diffCallers.removed.length === 0 && diffGrants.added.length + diffGrants.removed.length === 0 &&
      reads.length === 4 && reads.every((f) => f === "packages/core/src/provision-permissions.ts") && renderers.join() === "implementations/cli/src/lib/isolated-broker.ts", { held, diffCallers, diffGrants, reads, renderers });
  const dirty = parseText("w.ts", "export function serverConfig() { return restoreProfilePermissions(space, conn, scope) + ' users: [{ permissions: {} }]'; }");
  cell("control: a synthetic config writer that calls restoreProfilePermissions and renders a users block is reported by the same name and text checks",
    WRITER_FORBIDDEN.filter((n) => namesIn(dirty).has(n)).join() === "restoreProfilePermissions" && userBlock(dirty).join() === "<text>");
}

/** Run every cell of the section. `auth` is a real space authority used to drive the shipped mint, and `labelStream` the stream the scoped credential names. */
export async function mintCensusCells(cell: CellFn, auth: SpaceAuth, labelStream: string): Promise<void> {
  const old = shippedSources(REPO), bin = binSources(REPO), scripts = binScripts(REPO);
  const sources = [...old, ...bin, ...scripts];
  binCells(cell, old, [...bin, ...scripts], scripts);
  const { connect } = sourceCells(cell, sources);
  seeMintCells(cell, sources);
  resolutionCell(cell, sources, connect);
  commandCells(cell);
  await doorCells(cell, auth, labelStream);
  scopedRowCells(cell, sources);
}
