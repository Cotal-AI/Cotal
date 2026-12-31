/**
 * Cells for the `call` forbid lowering (SPEC 15.4, the call paragraph): what `permissionsFor` mints when a
 * `call` forbid is present, and what the broker does with it. Every cell carries its own control in the
 * same run: an allowed form beside each refused one, and the same mint without the forbid beside each
 * absent row.
 *
 *  C1   each request form to the forbidden instance and command is refused by the broker, on the legacy and
 *       the issued rail (live), with the rows that confine it (rows)
 *  C2   a class form that cannot be confined to one instance is denied and omitted, and the global describe
 *       wildcard stays (live and rows)
 *  C3   every profile whose minted rows carry an endpoint request row takes the input and lowers it; every other profile, and a channel purger minted without a listing generation, refuses it
 *  C4   a forbid that leaves no publish allow row (an empty allow list included, with or without a forbid), and an input that is no array, are refused, and a partial cover keeps the rows it leaves
 */
import {
  DEV_OWNER, endpointNameOf, epDescribeAllGrantRow, epJournalGrantRow, epRequestGrantRows, epRequestSubject, epjSubject, mintAcceptedToken, mintCreds, mintGeneration,
  mintLifecycleUid, newIdentity, permissionsFor, spacePrefix, subjectMatches, subjectPatternCovers, withIssuerSession,
  type EpCapability, type EpCaller, type EpRoute, type EpTarget, type IssuedCaller, type MintOpts,
} from "@cotal-ai/core";
import { lowerCallForbids } from "../../../packages/core/src/call-forbid.js";
import { NON_AGENT_MINTS } from "./_access-lowering-fixture.js";
import type { RowCellsEnv } from "./_access-history-cells.js";
import type { HistoryEnv, LiveConn } from "./_access-history-live.js";

const EP = "tools", OTHER = "other";
const enc = (value: string): Uint8Array => new TextEncoder().encode(value);
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The capabilities every cell mints: each command on the forbidden instance F and on another instance G, the class and journal forms of run and list, and an endpoint nobody forbids. */
function capsFor(owner: string, f: string, g: string): EpCapability[] {
  const own: EpTarget = { mode: "owner", tOwner: owner };
  return [
    { endpoint: EP, command: "run", routes: ["one", "all"], instanceId: f, journal: true },
    { endpoint: EP, command: "list", routes: ["one", "all"], instanceId: f, journal: true },
    { endpoint: EP, command: "run", routes: ["one"], instanceId: f, target: own },
    { endpoint: EP, command: "list", routes: ["one"], instanceId: f, target: own },
    { endpoint: EP, command: "describe", routes: [], instanceId: f },
    { endpoint: EP, command: "run", routes: [], instanceId: g },
    { endpoint: EP, command: "list", routes: [], instanceId: g },
    { endpoint: EP, command: "describe", routes: [], instanceId: g },
    { endpoint: EP, command: "stat", routes: ["one"], instanceId: f },
    { endpoint: OTHER, command: "run", routes: ["one", "all"], journal: true },
  ];
}

const FORBIDDEN_COMMANDS = ["run", "list", "describe"];

/** One request form: the subject a client publishes, and the grant row a builder emits for it. */
type Form = { readonly label: string; readonly subject: string; readonly row: string };

function formsOf(space: string, caller: EpCaller, owner: string, f: string, g: string) {
  const nonce = "n".repeat(24);
  const own: EpTarget = { mode: "owner", tOwner: owner };
  const request = (route: EpRoute, endpoint: string, command: string, target?: EpTarget): string =>
    epRequestSubject(space, { route, endpoint, command, ...(target ? { target } : {}), caller, nonce });
  const row = (rows: readonly string[]): string => {
    const [first] = rows;
    if (first === undefined) throw new Error("a builder emitted no row");
    return first;
  };
  const inst = (endpoint: string, instanceId: string, command: string, target?: EpTarget): Form => ({
    label: `inst ${endpoint}.${command} on ${instanceId === f ? "F" : "G"}${target ? " owner-mode" : ""}`,
    subject: request({ mode: "inst", instanceId }, endpoint, command, target),
    row: row(epRequestGrantRows(space, { endpoint, command, routes: [], instanceId, ...(target ? { target } : {}) }, caller)),
  });
  const klass = (route: "one" | "all", endpoint: string, command: string, target?: EpTarget): Form => ({
    label: `${route} ${endpoint}.${command}${target ? " owner-mode" : ""}`,
    subject: request({ mode: route }, endpoint, command, target),
    row: row(epRequestGrantRows(space, { endpoint, command, routes: [route], ...(target ? { target } : {}) }, caller)),
  });
  const journal = (endpoint: string, command: string): Form => ({
    label: `epj ${endpoint}.${command}`,
    subject: epjSubject(space, { endpoint, command, caller }),
    row: epJournalGrantRow(space, { endpoint, command }, caller),
  });
  return {
    instForbidden: [inst(EP, f, "run"), inst(EP, f, "list"), inst(EP, f, "run", own), inst(EP, f, "list", own), inst(EP, f, "describe")],
    instAllowed: [inst(EP, g, "run"), inst(EP, g, "list"), inst(EP, g, "describe"), inst(EP, f, "stat")],
    classForbidden: [
      klass("one", EP, "run"), klass("all", EP, "run"), journal(EP, "run"), klass("one", EP, "list"), klass("all", EP, "list"), journal(EP, "list"),
      klass("one", EP, "run", own), klass("one", EP, "list", own),
    ],
    classAllowed: [klass("one", OTHER, "run"), klass("all", OTHER, "run"), journal(OTHER, "run"), klass("one", EP, "stat")],
    describeTools: klass("one", EP, "describe"),
    describeOther: klass("one", OTHER, "describe"),
    wildcard: epDescribeAllGrantRow(space, caller),
    delivery: row(epRequestGrantRows(space, { endpoint: "delivery", command: "join" }, caller)),
  };
}

// ---- live cells -----------------------------------------------------------------------------------------------

type Connected = { readonly live: LiveConn; readonly forms: ReturnType<typeof formsOf> };

async function connectRail(env: HistoryEnv, issued: boolean): Promise<Connected> {
  const id = newIdentity(), uid = mintLifecycleUid(), f = mintLifecycleUid(), g = mintLifecycleUid();
  const base: MintOpts = {
    lifecycleUid: uid, endpointCapabilities: capsFor(DEV_OWNER, f, g), callForbids: [{ endpoint: EP, instanceId: f, commands: FORBIDDEN_COMMANDS }],
  };
  let creds: string;
  let caller: EpCaller = { owner: DEV_OWNER, actor: id.id, uid };
  if (!issued) creds = await mintCreds(env.auth, id, "agent", base);
  else {
    const binding = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
    const issuedCaller: IssuedCaller = { ...caller, generation: binding.generation };
    caller = issuedCaller;
    creds = await withIssuerSession({ servers: env.servers, space: env.space, auth: env.auth, tls: false }, session =>
      mintCreds(env.auth, id, "agent", { ...base, expiresInSeconds: 300, issued: binding, issuance: { mode: "issue", store: session.store, accepted: session.accepted, sources: [] } }));
  }
  return { live: await env.open(creds, id.id), forms: formsOf(env.space, caller, DEV_OWNER, f, g) };
}

const refused = (live: LiveConn, subject: string): boolean => live.violations.some(v => v.operation === "publish" && v.subject === subject);

async function publishAll(live: LiveConn, subjects: readonly string[]): Promise<void> {
  for (const subject of subjects) live.nc.publish(subject, enc("x"));
  await live.nc.flush().catch(() => {});
  await wait(700);
}

function c1Live(env: HistoryEnv, issued: boolean, rail: string): Promise<void> {
  return env.cell(`C1 every request form to the forbidden instance and command is refused at the broker (${rail} rail)`, async ck => {
    const { live, forms } = await connectRail(env, issued);
    const allowed = [...forms.instAllowed, ...forms.classAllowed.slice(0, 1), forms.describeOther];
    await publishAll(live, [...forms.instForbidden, ...allowed].map(form => form.subject));
    for (const form of forms.instForbidden) ck.ok(`${form.label} is a permissions violation on its own subject`, refused(live, form.subject));
    for (const form of allowed) ck.ok(`control: ${form.label} draws no violation`, !refused(live, form.subject));
    ck.ok("no other subject was refused", live.violations.every(v => forms.instForbidden.some(form => form.subject === v.subject)));
    console.log(`    C1 ${rail} refused ${forms.instForbidden.length} forms and passed ${allowed.length} controls on the broker`);
  });
}

function c2Live(env: HistoryEnv, issued: boolean, rail: string): Promise<void> {
  return env.cell(`C2 a class form of the forbidden command is refused at the broker and the describe wildcard still serves other endpoints (${rail} rail)`, async ck => {
    const { live, forms } = await connectRail(env, issued);
    const denied = [...forms.classForbidden.slice(0, 3), forms.describeTools];
    const allowed = [...forms.classAllowed, forms.describeOther];
    await publishAll(live, [...denied, ...allowed].map(form => form.subject));
    for (const form of denied) ck.ok(`${form.label} is a permissions violation on its own subject`, refused(live, form.subject));
    for (const form of allowed) ck.ok(`control: ${form.label} draws no violation`, !refused(live, form.subject));
    ck.ok("no other subject was refused", live.violations.every(v => denied.some(form => form.subject === v.subject)));
    console.log(`    C2 ${rail} refused ${denied.length} class forms and passed ${allowed.length} controls on the broker`);
  });
}

export async function callLiveCells(env: HistoryEnv): Promise<void> {
  await c1Live(env, false, "legacy");
  await c1Live(env, true, "issued");
  await c2Live(env, false, "legacy");
  await c2Live(env, true, "issued");
}

// ---- row cells ------------------------------------------------------------------------------------------------

type Rail = { readonly label: string; readonly caller: EpCaller; readonly opts: MintOpts };

function railsOf(env: RowCellsEnv): Rail[] {
  const triple: EpCaller = { owner: env.principal.owner, actor: env.principal.actor, uid: env.uid };
  const generation = mintGeneration(Math.floor(Date.now() / 1000) + 172_800);
  const issued: IssuedCaller = { ...triple, generation };
  return [
    { label: "legacy", caller: triple, opts: {} },
    { label: "issued", caller: issued, opts: { issued: { generation, acceptedToken: mintAcceptedToken() } } },
  ];
}

const INSTANCE = (token: string): string => token.repeat(26);

function mintRows(env: RowCellsEnv, rail: Rail, forbidden: boolean) {
  const f = INSTANCE("f"), g = INSTANCE("g");
  const opts: MintOpts = {
    ...rail.opts, lifecycleUid: env.uid, endpointCapabilities: capsFor(env.principal.owner, f, g),
    ...(forbidden ? { callForbids: [{ endpoint: EP, instanceId: f, commands: FORBIDDEN_COMMANDS }] } : {}),
  };
  return { rows: env.rowsOf(permissionsFor("agent", env.space, env.principal, opts)), forms: formsOf(env.space, rail.caller, env.principal.owner, f, g), f };
}

const covered = (deny: readonly string[], row: string): boolean => deny.some(pattern => subjectPatternCovers(pattern, row));

function c1Rows(env: RowCellsEnv, rail: Rail): Promise<void> {
  return env.cell(`C1 the instance rows of the forbidden command are denied and dropped (${rail.label} rail)`, ck => {
    const { rows, forms, f } = mintRows(env, rail, true);
    const control = mintRows(env, rail, false).rows;
    for (const form of forms.instForbidden) {
      ck.ok(`${form.label}: no allow row under the forbid`, !rows.pub.allow.includes(form.row));
      ck.ok(`control: ${form.label}: the allow row without the forbid`, control.pub.allow.includes(form.row));
      ck.ok(`${form.label}: the deny covers it`, covered(rows.pub.deny, form.row));
    }
    for (const form of forms.instAllowed) ck.ok(`control: ${form.label} keeps its allow row under the forbid`, rows.pub.allow.includes(form.row));
    const prefix = `${spacePrefix(env.space)}.${rail.label === "issued" ? "ep.v1" : "ep"}.inst.${EP}.${f}`;
    for (const command of FORBIDDEN_COMMANDS)
      ck.ok(`the deny row for ${command} on F is present`, rows.pub.deny.includes(`${prefix}.${command}.>`));
    console.log(`    C1 ${rail.label} rows: ${forms.instForbidden.length} instance forms denied and dropped, ${forms.instAllowed.length} controls kept`);
  });
}

function c2Rows(env: RowCellsEnv, rail: Rail): Promise<void> {
  return env.cell(`C2 the class, scatter and journal forms are denied and dropped, and the describe wildcard stays (${rail.label} rail)`, ck => {
    const { rows, forms } = mintRows(env, rail, true);
    const control = mintRows(env, rail, false).rows;
    for (const form of forms.classForbidden) {
      ck.ok(`${form.label}: no allow row under the forbid`, !rows.pub.allow.includes(form.row));
      ck.ok(`control: ${form.label}: the allow row without the forbid`, control.pub.allow.includes(form.row));
      ck.ok(`${form.label}: the deny covers it`, covered(rows.pub.deny, form.row));
    }
    const kept = [...forms.classAllowed.map(form => form.row), forms.wildcard, forms.delivery];
    for (const row of kept) ck.ok(`control: ${row.split(".").slice(2, 6).join(".")} is allowed and no deny covers it`, rows.pub.allow.includes(row) && !covered(rows.pub.deny, row));
    ck.ok("the describe wildcard row is the one the deny does not cover", rows.pub.allow.includes(forms.wildcard) && !covered(rows.pub.deny, forms.wildcard));
    ck.ok("a describe of the forbidden endpoint matches the wildcard row and the deny, and the deny wins",
      subjectMatches(forms.wildcard, forms.describeTools.subject) && rows.pub.deny.some(pattern => subjectMatches(pattern, forms.describeTools.subject)));
    console.log(`    C2 ${rail.label} rows: ${forms.classForbidden.length} unconfinable forms denied and dropped, ${kept.length} controls kept`);
  });
}

function throws(make: () => unknown): string | null {
  try {
    make();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const MINT_SPACE = "f2space";
const REQUEST_ROW = /^[a-z0-9]+\.[a-z0-9]+\.ep(?:\.v1)?\.(?:one|all|inst)\./;

/** The profiles that hold an endpoint request row once minted: the ones a call forbid can lower into. Read from the rows, not from the guard. */
const CALLER_RAIL_PROFILES = ["channel-purger", "control-caller-admin", "control-caller-privileged", "deployer", "environment-bootstrap", "environment-manager-executor", "file-sharer", "manager-caller", "retirement-requester", "run-mediator", "session-transfer", "teardown"];

/** The forbid that names the first request row of a mint: its endpoint, its instance (any, for a class row) and its command. */
function forbidOver(rows: readonly string[]): NonNullable<MintOpts["callForbids"]>[number] | undefined {
  for (const row of rows) {
    if (!REQUEST_ROW.test(row)) continue;
    const tokens = row.slice(spacePrefix(MINT_SPACE).length + 1).split(".");
    const at = tokens[1] === "v1" ? 2 : 1;
    const inst = tokens[at] === "inst";
    const [endpoint, instanceId, command] = inst ? [tokens[at + 1], tokens[at + 2], tokens[at + 3]] : [tokens[at + 1], INSTANCE("i"), tokens[at + 2]];
    if (/^[a-z0-9_-]+$/.test(endpoint) && /^[a-z0-9]{26,32}$/.test(instanceId) && /^[a-z0-9-]+$/.test(command))
      return { endpoint: endpointNameOf(endpoint), instanceId, commands: [command] };
  }
  return undefined;
}

type Lowered = { readonly carried: boolean; readonly problems: readonly string[] };

type PubRows = { readonly allow: readonly string[]; readonly deny: readonly string[] };

function strings(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) throw new Error("expected a list of strings");
  return value;
}

/** The publish side of a mint. A profile with no publish object holds no request row, so it reads as empty. */
function pubOf(permissions: Record<string, unknown>): PubRows {
  const pub = permissions.pub;
  if (pub === undefined) return { allow: [], deny: [] };
  if (typeof pub !== "object" || pub === null) throw new Error("permissions carry a pub that is no object");
  return { allow: strings(Reflect.get(pub, "allow")), deny: strings(Reflect.get(pub, "deny")) };
}

/** Mint a profile with and without a forbid built from its own rows. A profile with a request row must take it, drop what the new denies cover and keep every other row. */
function lowerOne(env: RowCellsEnv, profile: string, mint: (extra: MintOpts) => Record<string, unknown>): Lowered {
  const before = pubOf(mint({}));
  const forbid = forbidOver(before.allow);
  if (forbid === undefined) return { carried: false, problems: [] };
  const message = throws(() => mint({ callForbids: [forbid] }));
  if (message !== null) return { carried: true, problems: [`${profile}: ${message.split("\n")[0]}`] };
  const after = pubOf(mint({ callForbids: [forbid] }));
  const added = after.deny.filter(pattern => !before.deny.includes(pattern));
  const dropped = before.allow.filter(row => added.some(pattern => subjectPatternCovers(pattern, row)));
  const problems = [
    ...(dropped.length === 0 ? [`${profile}: the forbid covers none of its rows`] : []),
    ...(JSON.stringify(after.allow) === JSON.stringify(before.allow.filter(row => !dropped.includes(row))) ? [] : [`${profile}: it dropped or kept a row it should not`]),
  ];
  return { carried: true, problems };
}

function c3(env: RowCellsEnv): Promise<void> {
  return env.cell("C3 every profile that holds an endpoint request row lowers a call forbid, and every other profile refuses it", ck => {
    const iid = INSTANCE("i");
    const callForbids: MintOpts["callForbids"] = [{ endpoint: "manager", instanceId: iid, commands: ["status"] }];
    const carriers: string[] = [], excluded: string[] = [], unrefused: string[] = [], unnamed: string[] = [], failed: string[] = [];
    for (const [profile, mint] of Object.entries(NON_AGENT_MINTS)) {
      if (throws(() => mint({})) !== null) { excluded.push(profile); continue; }
      const lowered = lowerOne(env, profile, mint);
      failed.push(...lowered.problems);
      if (lowered.carried) { carriers.push(profile); continue; }
      const message = throws(() => mint({ callForbids }));
      if (message === null) unrefused.push(profile);
      else if (!message.startsWith("permissionsFor:") || !message.includes("callForbids")) unnamed.push(`${profile}: ${message.split("\n")[0]}`);
    }
    console.log(`    C3 ${carriers.length} profiles carry a request row, ${Object.keys(NON_AGENT_MINTS).length - 1 - carriers.length} refuse, excluded [${excluded.join(", ")}]`);
    ck.eq("only endpoint-serve, which never mints through permissionsFor, is excluded", excluded, ["endpoint-serve"]);
    ck.eq("the profiles whose rows carry a request row are the ones the guard accepts", carriers.sort(), CALLER_RAIL_PROFILES);
    ck.eq("each of them lowers the forbid built from its own first request row: it covers rows, drops exactly those, keeps the rest", failed, []);
    ck.eq("control: no profile without a request row mints with the input", unrefused, []);
    ck.eq("control: every such refusal is a permissionsFor error that names the input", unnamed, []);
    ck.ok("control: the profiles without a request row include the principal route caller and the observer", ["agent-caller", "observer"].every(name => !carriers.includes(name)));
    ck.eq("control: the agent profile takes it", throws(() => permissionsFor("agent", env.space, env.principal, { lifecycleUid: env.uid, callForbids })), null);
    ck.ok("control: the manager-caller view holds a status row on its instance without the forbid", env.rowsOf(NON_AGENT_MINTS["manager-caller"]({})).pub.allow.some(row => row.startsWith(`${spacePrefix(MINT_SPACE)}.ep.inst.manager.${iid}.status.`)));
    const purger = NON_AGENT_MINTS["channel-purger"];
    const bare = (extra: MintOpts) => purger({ ...extra, listing: undefined });
    const bareRequestRows = pubOf(bare({})).allow.filter(row => REQUEST_ROW.test(row));
    const values: ReadonlyArray<readonly [string, MintOpts["callForbids"]]> = [["a nonempty callForbids", callForbids], ["an empty callForbids", []]];
    const refusals = values.map(([label, value]) => ({ label, message: throws(() => bare({ callForbids: value })) }));
    for (const { label, message } of refusals)
      ck.ok(`a channel purger minted without a listing generation refuses ${label}, naming the input`, message !== null && message.startsWith("permissionsFor:") && message.includes("callForbids") && message.includes("listing"));
    ck.eq("control: that purger holds no endpoint request row without the input", bareRequestRows, []);
    ck.ok("control: the purger minted with its listing generation holds a request row", pubOf(purger({})).allow.some(row => REQUEST_ROW.test(row)));
    ck.eq("control: the purger with its listing generation lowers the forbid built from its own rows", lowerOne(env, "channel-purger", purger), { carried: true, problems: [] });
    console.log(`    C3 listing-less purger: ${refusals.length} callForbids values refused, ${bareRequestRows.length} request rows held without the input, 1 listing purger lowered`);
  });
}

const looseOpts = (base: MintOpts, patch: object): MintOpts => Object.assign({}, base, patch);

function c4(env: RowCellsEnv): Promise<void> {
  return env.cell("C4 a forbid that leaves no publish allow row, an empty allow list included with or without a forbid, and a callForbids that is no array, are refused, and a partial cover keeps the rest", ck => {
    const f = INSTANCE("f");
    const covered = `${spacePrefix("s")}.ep.inst.tools.${f}.run.local.a.${"u".repeat(26)}.*`;
    const left = `${spacePrefix("s")}.ep.inst.tools.${f}.stat.local.a.${"u".repeat(26)}.*`;
    const sub = { allow: ["_INBOX_conn01234.>"] };
    const forbid = [{ endpoint: "tools", instanceId: f, commands: ["run"] }];
    const whole = throws(() => lowerCallForbids("s", { pub: { allow: [covered] }, sub }, forbid));
    ck.ok("every allow row covered: refused, naming the input and the empty allow list", whole !== null && whole.startsWith("permissionsFor:") && whole.includes("callForbids") && whole.includes("allow"));
    const empty = throws(() => lowerCallForbids("s", { pub: { allow: [] }, sub }, forbid));
    ck.ok("an allow list that is empty on the way in: refused, naming the input and the empty allow list", empty !== null && empty.startsWith("permissionsFor:") && empty.includes("callForbids") && empty.includes("allow"));
    const emptyBoth = throws(() => lowerCallForbids("s", { pub: { allow: [] }, sub }, []));
    ck.ok("an allow list that is empty on the way in, with an empty forbid list: refused, naming the input and the empty allow list", emptyBoth !== null && emptyBoth.startsWith("permissionsFor:") && emptyBoth.includes("callForbids") && emptyBoth.includes("allow"));
    const partial = lowerCallForbids("s", { pub: { allow: [covered, left] }, sub }, forbid);
    const kept = pubOf(partial);
    ck.eq("control: one row left uncovered: it stays and the covered one goes", kept.allow, [left]);
    ck.ok("control: and the deny for the command is present", kept.deny.includes(`${spacePrefix("s")}.ep.inst.tools.${f}.run.>`));
    ck.eq("control: an empty list returns the permissions untouched", lowerCallForbids("s", { pub: { allow: [covered] }, sub }, []), { pub: { allow: [covered] }, sub });
    const base: MintOpts = { lifecycleUid: env.uid };
    for (const [label, value] of [["the empty string", ""], ["an object with length 0", { length: 0 }], ["null", null], ["a string", "x"], ["an object", {}]] as const) {
      const message = throws(() => permissionsFor("agent", env.space, env.principal, looseOpts(base, { callForbids: value })));
      ck.ok(`${label} is refused by permissionsFor as no array`, message !== null && message.startsWith("permissionsFor:") && message.includes("callForbids") && message.includes("array"));
    }
    ck.eq("control: an empty array is accepted and mints what the agent mints without it", env.rowsOf(permissionsFor("agent", env.space, env.principal, looseOpts(base, { callForbids: [] }))), env.rowsOf(permissionsFor("agent", env.space, env.principal, base)));
    console.log(`    C4 ${[whole, empty, emptyBoth].filter(message => message !== null).length} of 3 inputs with no publish allow row left refused, ${kept.allow.length} allow row kept by the partial cover`);
  });
}

export async function callRowCells(env: RowCellsEnv): Promise<void> {
  for (const rail of railsOf(env)) {
    await c1Rows(env, rail);
    await c2Rows(env, rail);
  }
  await c3(env);
  await c4(env);
}
