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
 *  C3   only the profiles that carry caller rails take the input; every other profile refuses it
 */
import {
  DEV_OWNER, epDescribeAllGrantRow, epJournalGrantRow, epRequestGrantRows, epRequestSubject, epjSubject, mintAcceptedToken, mintCreds, mintGeneration,
  mintLifecycleUid, newIdentity, permissionsFor, spacePrefix, subjectMatches, subjectPatternCovers, withIssuerSession,
  type EpCapability, type EpCaller, type EpRoute, type EpTarget, type IssuedCaller, type MintOpts,
} from "@cotal-ai/core";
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

const LOWERING_PROFILES = ["manager-caller", "control-caller-privileged", "control-caller-admin", "deployer"] as const;

function throws(make: () => unknown): string | null {
  try {
    make();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function c3(env: RowCellsEnv): Promise<void> {
  return env.cell("C3 only the profiles that carry caller rails take a call forbid", ck => {
    const iid = INSTANCE("i");
    const callForbids: MintOpts["callForbids"] = [{ endpoint: "manager", instanceId: iid, commands: ["status"] }];
    const checked: string[] = [], excluded: string[] = [], unrefused: string[] = [], unnamed: string[] = [];
    for (const [profile, mint] of Object.entries(NON_AGENT_MINTS)) {
      if (throws(() => mint({})) !== null) { excluded.push(profile); continue; }
      if ((LOWERING_PROFILES as readonly string[]).includes(profile)) continue;
      checked.push(profile);
      const message = throws(() => mint({ callForbids }));
      if (message === null) unrefused.push(profile);
      else if (!message.startsWith("permissionsFor:") || !message.includes("callForbids")) unnamed.push(`${profile}: ${message.split("\n")[0]}`);
    }
    console.log(`    C3 checked ${checked.length} profiles, excluded [${excluded.join(", ")}], lowered ${LOWERING_PROFILES.length}`);
    ck.eq("only endpoint-serve, which never mints through permissionsFor, is excluded", excluded, ["endpoint-serve"]);
    ck.eq("every other profile that carries no caller rail is checked", checked.length, Object.keys(NON_AGENT_MINTS).length - 1 - LOWERING_PROFILES.length);
    ck.eq("no checked profile mints with the input", unrefused, []);
    ck.eq("every refusal is a permissionsFor error that names the input", unnamed, []);
    ck.eq("control: the agent profile takes it", throws(() => permissionsFor("agent", env.space, env.principal, { lifecycleUid: env.uid, callForbids })), null);
    const status = `${spacePrefix("f2space")}.ep.inst.manager.${iid}.status.`;
    ck.ok("control: the manager-caller view holds a status row on its instance without the forbid", env.rowsOf(NON_AGENT_MINTS["manager-caller"]({})).pub.allow.some(row => row.startsWith(status)));
    for (const profile of LOWERING_PROFILES) {
      const rows = env.rowsOf(NON_AGENT_MINTS[profile]({ callForbids }));
      ck.ok(`${profile}: the deny row for status on the instance is present`, rows.pub.deny.includes(`${status}>`));
      ck.ok(`${profile}: no allow row names that command on that instance`, !rows.pub.allow.some(row => row.startsWith(status)));
    }
  });
}

export async function callRowCells(env: RowCellsEnv): Promise<void> {
  for (const rail of railsOf(env)) {
    await c1Rows(env, rail);
    await c2Rows(env, rail);
  }
  await c3(env);
}
