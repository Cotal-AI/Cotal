/**
 * Row cells for history and stream reads (SPEC 15.4, JetStream paragraph): what permissionsFor emits for
 * a history create, a delivery bind and an observer or admin credential when the policy inputs are
 * present, and how many fixpoints one compile runs.
 *
 *  H1  a pinned single-filter history create is kept only if no name under it is forbidden
 *  F3  a read forbid on secret.> leaves no history create that overlaps it, and one for the allowed name beside it
 *  F4  a read forbid on the exact name exact.denied leaves no history create that overlaps it, and one for the allowed name beside it
 *  F5  a read forbid reached through a start chain on chain.> leaves no history create that overlaps it, and one for the allowed name beside it
 *  F6  a read forbid on a name that a tag condition matches leaves no history create that overlaps it
 *  D1  the delivery bind follows the reads a credential keeps, not the rows it was configured with
 *  H4  a governed observer and admin hold their own readers and per-channel creates, and no wide read
 *  G1  every profile but observer and admin refuses the governed input
 *  P4  one fixpoint for each subject and name in one compile
 *
 * The live cells for stream reads (H3) are in _access-history-live.ts.
 */
import {
  chatHistDurable, chatStream, chatSubject, chatWildcard, dlvDurable, dlvStream, dmStream, eventPayloadStream, eventPayloadSubject, HISTORY_READERS,
  historyReaderConsumer, permissionsFor, pluginChannelStream, spacePrefix, subjectsOverlap, type MintOpts, type MintPrincipal,
} from "@cotal-ai/core";
import { compileChannelRows, type ChannelRows } from "../src/access-evaluator.js";
import { NON_AGENT_MINTS, a0Space, addAgent, addPerson, agent, compileInput, emptyFixture, person, standing } from "./_access-lowering-fixture.js";
import type { Ck } from "./_access-history-live.js";

type RowsLike = { readonly pub: { readonly allow: string[]; readonly deny: string[] }; readonly sub: { readonly allow: string[]; readonly deny: string[] } };

export type RowCellsEnv = {
  readonly space: string;
  readonly principal: MintPrincipal;
  readonly uid: string;
  readonly cell: (name: string, body: (ck: Ck) => Promise<void> | void) => Promise<void>;
  readonly rowsOf: (permissions: Record<string, unknown>) => RowsLike;
  readonly optsFor: (rows: ChannelRows) => MintOpts;
};

const sorted = (items: Iterable<string>): string[] => [...items].sort();

function throws(make: () => unknown): string | null {
  try {
    make();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The filters of the history creates an agent credential carries, in row order. */
function historyCreates(env: RowCellsEnv, pub: readonly string[]): string[] {
  const prefix = `$JS.API.CONSUMER.CREATE.${chatStream(env.space)}.${chatHistDurable(env.principal.owner, env.principal.actor, env.uid)}.`;
  return pub.filter(row => row.startsWith(prefix)).map(row => row.slice(prefix.length));
}

const live = (env: RowCellsEnv, channel: string): string => chatSubject(env.space, "*", "*", channel);

const H1_CASES: readonly (readonly [allow: string, deny: string, kept: boolean])[] = [
  ["work.>", "work.secret", false],
  ["work.*", "work.secret", false],
  [">", "secret.>", false],
  ["work.>", "other.x", true],
  ["work.open", "work.secret", true],
];

function h1(env: RowCellsEnv): Promise<void> {
  return env.cell("H1 a pinned history create is kept only if no name under it is forbidden", ck => {
    for (const [allow, deny, kept] of H1_CASES) {
      const rows = env.rowsOf(permissionsFor("agent", env.space, env.principal, { literalSubscribe: [allow], denySubscribe: [deny], lifecycleUid: env.uid }));
      ck.eq(`${allow} with a deny on ${deny}: the create is ${kept ? "kept" : "omitted"}`, historyCreates(env, rows.pub.allow), kept ? [live(env, allow)] : []);
      ck.ok(`${allow} with a deny on ${deny}: the live row and the deny stay`, rows.sub.allow.includes(live(env, allow)) && rows.sub.deny.includes(live(env, deny)));
    }
    console.log(`    H1 checked ${H1_CASES.length} allow and deny pairs`);
  });
}

type Closed = {
  readonly label: string; readonly subject: string; readonly pattern: string; readonly deny: string; readonly trusted: readonly string[];
  /** A concrete read name that no deny overlaps, whose history create must stay. */
  readonly open?: string;
};

const FORBIDS: readonly (readonly [cell: string, text: string, closed: Closed])[] = [
  ["F3", "a read forbid on secret.> leaves no history create that overlaps it", { label: "x2", subject: "x2", pattern: ">", deny: "secret.>", trusted: [">"], open: "open.docs" }],
  ["F4", "a read forbid on the exact name exact.denied leaves no history create that overlaps it", { label: "x2", subject: "x2", pattern: ">", deny: "exact.denied", trusted: [">"], open: "open.docs" }],
  ["F5", "a read forbid reached through a start chain on chain.> leaves no history create that overlaps it", { label: "c1", subject: "c1", pattern: ">", deny: "chain.>", trusted: [">"], open: "open.docs" }],
  ["F6", "a read forbid on a name a tag condition matches leaves no history create that overlaps it", { label: "x1", subject: "x1", pattern: "work.>", deny: "work.secret", trusted: ["work.>"] }],
];

function closedCell(env: RowCellsEnv, [id, text, closed]: (typeof FORBIDS)[number]): Promise<void> {
  return env.cell(`${id} ${text}`, ck => {
    const { f, subjects } = a0Space();
    const who = subjects.find(s => s.label === closed.subject);
    if (who === undefined) throw new Error(`the fixture has no subject ${closed.subject}`);
    const rows = compileChannelRows(compileInput(f), agent(who.agentUid));
    ck.ok(`${closed.label}: the compiled read holds ${closed.pattern} and denies ${closed.deny}`, rows.read.patterns.includes(closed.pattern) && rows.read.deny.includes(closed.deny));
    const opts = env.optsFor(rows);
    const permissions = env.rowsOf(permissionsFor("agent", env.space, env.principal, { ...opts, ...(closed.open === undefined ? {} : { allowSubscribe: [...(opts.allowSubscribe ?? []), closed.open] }), lifecycleUid: env.uid }));
    const creates = historyCreates(env, permissions.pub.allow);
    ck.eq(`${closed.label}: no history create overlaps ${closed.deny}`, creates.filter(filter => subjectsOverlap(filter, live(env, closed.deny))), []);
    if (closed.open !== undefined) {
      const { open } = closed;
      ck.ok(`control: ${closed.label}: the history create for ${open} is present`, creates.includes(live(env, open)));
      ck.ok(`${closed.label}: the printed count is not zero`, creates.length > 0);
    }
    ck.ok(`${closed.label}: the live row ${closed.pattern} and the deny ${closed.deny} stay`,
      permissions.sub.allow.includes(live(env, closed.pattern)) && permissions.sub.deny.includes(live(env, closed.deny)));
    ck.eq(`${closed.label}: the names for the trusted reader`, rows.trustedReaderNames, closed.trusted);
    console.log(`    ${id} checked ${creates.length} history creates against the deny ${closed.deny}`);
  });
}

const bindRows = (env: RowCellsEnv, pub: readonly string[]): string[] => {
  const durable = dlvDurable(env.principal.owner, env.principal.actor, env.uid);
  const stream = dlvStream(env.space);
  return pub.filter(row => row === `$JS.API.CONSUMER.MSG.NEXT.${stream}.${durable}` || row.startsWith(`$JS.ACK.${stream}.${durable}.`));
};

function d1(env: RowCellsEnv): Promise<void> {
  return env.cell("D1 the delivery bind follows the reads a credential keeps", ck => {
    const mint = (opts: MintOpts): RowsLike => env.rowsOf(permissionsFor("agent", env.space, env.principal, { ...opts, lifecycleUid: env.uid }));
    const info = `$JS.API.CONSUMER.INFO.${dlvStream(env.space)}.${dlvDurable(env.principal.owner, env.principal.actor, env.uid)}`;
    const whole = mint({ literalSubscribe: ["secret.>"], denySubscribe: ["secret.>"] });
    ck.eq("a read wholly denied keeps no delivery fetch or ack row", bindRows(env, whole.pub.allow), []);
    ck.ok("and keeps the delivery info row", whole.pub.allow.includes(info));
    const partial = mint({ literalSubscribe: ["secret.>", "work.open"], denySubscribe: ["secret.>"] });
    ck.eq("a read that survives keeps the delivery fetch and ack rows", bindRows(env, partial.pub.allow).length, 2);
    const narrowed = mint({ literalSubscribe: ["work.>"], denySubscribe: ["work.locked"] });
    ck.eq("a read a deny only narrows keeps the delivery fetch and ack rows", bindRows(env, narrowed.pub.allow).length, 2);
    const { f, subjects } = a0Space();
    const x2 = subjects.find(s => s.label === "x2");
    if (x2 === undefined) throw new Error("the fixture has no subject x2");
    const compiled = mint(env.optsFor(compileChannelRows(compileInput(f), agent(x2.agentUid))));
    ck.eq("control: a compiled read keeps the delivery fetch and ack rows", bindRows(env, compiled.pub.allow).length, 2);
    console.log("    D1 checked 4 credentials against the delivery bind rows");
  });
}

const GOVERNED: NonNullable<MintOpts["governedRead"]> = { allowSubscribe: ["work.open"], literalSubscribe: ["work.other", "dev.>", "sec.>"], denySubscribe: ["sec.locked"], eventActors: [] };
const GOVERNED_CREATED = ["work.open", "work.other", "dev.>"];

function governedChecks(env: RowCellsEnv, ck: Ck, profile: "observer" | "admin", rows: RowsLike): void {
  const chat = chatStream(env.space);
  const reader = (slot: number): string => historyReaderConsumer(env.principal.connId, slot);
  const slots = Array.from({ length: HISTORY_READERS }, (_, i) => i);
  const withPrefix = (prefix: string): string[] => sorted(rows.pub.allow.filter(row => row.startsWith(prefix)));
  ck.ok(`${profile}: no wide chat subscribe`, !rows.sub.allow.includes(chatWildcard(env.space)));
  ck.eq(`${profile}: the live chat rows are the compiled reads`, sorted(rows.sub.allow.filter(row => row.startsWith(`${spacePrefix(env.space)}.chat.`))),
    sorted([...GOVERNED.allowSubscribe, ...GOVERNED.literalSubscribe].map(name => live(env, name))));
  ck.eq(`${profile}: the one subscribe deny is the forbid`, rows.sub.deny, [live(env, "sec.locked")]);
  ck.ok(`${profile}: no bare or wide CHAT consumer create`, !rows.pub.allow.includes(`$JS.API.CONSUMER.CREATE.${chat}`) && !rows.pub.allow.includes(`$JS.API.CONSUMER.CREATE.${chat}.>`));
  ck.eq(`${profile}: the CHAT creates are one per slot and allowed channel, none for sec.> which the forbid overlaps`, withPrefix(`$JS.API.CONSUMER.CREATE.${chat}`),
    sorted(slots.flatMap(slot => GOVERNED_CREATED.map(name => `$JS.API.CONSUMER.CREATE.${chat}.${reader(slot)}.${live(env, name)}`))));
  ck.eq(`${profile}: CHAT info is its own readers`, withPrefix(`$JS.API.CONSUMER.INFO.${chat}.`), sorted(slots.map(slot => `$JS.API.CONSUMER.INFO.${chat}.${reader(slot)}`)));
  ck.eq(`${profile}: CHAT fetch is its own readers`, withPrefix(`$JS.API.CONSUMER.MSG.NEXT.${chat}.`), sorted(slots.map(slot => `$JS.API.CONSUMER.MSG.NEXT.${chat}.${reader(slot)}`)));
  ck.eq(`${profile}: CHAT deletes are its own readers`, withPrefix(`$JS.API.CONSUMER.DELETE.${chat}.`), sorted(slots.map(slot => `$JS.API.CONSUMER.DELETE.${chat}.${reader(slot)}`)));
  ck.ok(`${profile}: the CHAT ack row stays`, rows.pub.allow.includes(`$JS.ACK.${chat}.>`));
  const all = [...rows.pub.allow, ...rows.sub.allow];
  ck.ok(`${profile}: no plugin channel stream row and no plugin channel subject`,
    !all.some(row => row.includes(pluginChannelStream(env.space)) || row.includes(`${spacePrefix(env.space)}.ext.`)));
}

function h4(env: RowCellsEnv): Promise<void> {
  return env.cell("H4 a governed observer and admin hold their own readers and per-channel creates", ck => {
    const mint = (profile: "observer" | "admin", eventActors: string[]): RowsLike =>
      env.rowsOf(permissionsFor(profile, env.space, env.principal, { governedRead: { ...GOVERNED, eventActors } }));
    governedChecks(env, ck, "observer", mint("observer", []));
    const admin = mint("admin", ["w1"]);
    governedChecks(env, ck, "admin", admin);
    const evp = `${spacePrefix(env.space)}.evp.`;
    ck.eq("admin: the event payload rows are one per listed actor", admin.sub.allow.filter(row => row.startsWith(evp)), [eventPayloadSubject(env.space, env.principal.owner, "w1")]);
    ck.ok("admin: the messaging planes and the DM reads stay",
      admin.sub.allow.includes(`${spacePrefix(env.space)}.inst.>`) && admin.sub.allow.includes(`${spacePrefix(env.space)}.svc.>`) && admin.pub.allow.includes(`$JS.API.CONSUMER.CREATE.${dmStream(env.space)}.>`));
    const none = mint("admin", []);
    ck.eq("admin with no listed actor: no event payload subscribe row", none.sub.allow.filter(row => row.startsWith(evp)), []);
    ck.eq("admin with no listed actor: no event payload consumer create", none.pub.allow.filter(row => row.startsWith(`$JS.API.CONSUMER.CREATE.${eventPayloadStream(env.space)}`)), []);
    console.log(`    H4 checked 3 governed credentials: ${GOVERNED_CREATED.length * HISTORY_READERS} CHAT creates each`);
  });
}

function g1(env: RowCellsEnv): Promise<void> {
  return env.cell("G1 every profile but observer and admin refuses the governed input", ck => {
    const governed: MintOpts = { governedRead: { allowSubscribe: ["work.open"], literalSubscribe: [], denySubscribe: ["work.locked"], eventActors: [] } };
    const checked: string[] = [], excluded: string[] = [], unrefused: string[] = [], unnamed: string[] = [];
    for (const [profile, mint] of Object.entries(NON_AGENT_MINTS)) {
      if (profile === "observer" || profile === "admin") continue;
      if (throws(() => mint({})) !== null) { excluded.push(profile); continue; }
      checked.push(profile);
      const message = throws(() => mint(governed));
      if (message === null) unrefused.push(profile);
      else if (!message.startsWith("permissionsFor:") || !message.includes("governedRead")) unnamed.push(`${profile}: ${message.split("\n")[0]}`);
    }
    console.log(`    G1 checked ${checked.length} profiles, excluded [${excluded.join(", ")}]`);
    ck.eq("only endpoint-serve, which never mints through permissionsFor, is excluded", excluded, ["endpoint-serve"]);
    ck.eq("every other profile but observer and admin is checked", checked.length, 48);
    ck.eq("no checked profile mints with the input", unrefused, []);
    ck.eq("every refusal is a permissionsFor error that names the input", unnamed, []);
    const agentMessage = throws(() => permissionsFor("agent", env.space, env.principal, { ...governed, lifecycleUid: env.uid }));
    ck.ok("the agent profile refuses it too, naming it", agentMessage !== null && agentMessage.startsWith("permissionsFor:") && agentMessage.includes("governedRead"));
    ck.eq("control: observer and admin mint with it", [NON_AGENT_MINTS.observer, NON_AGENT_MINTS.admin].map(mint => throws(() => mint(governed))), [null, null]);
  });
}

function p4(env: RowCellsEnv): Promise<void> {
  return env.cell("P4 one fixpoint for each subject and name in one compile", ck => {
    const f = emptyFixture();
    const owner = addPerson(f), reader = addPerson(f);
    standing(f, person(owner), "read", { kind: "channel", pattern: "events.>" });
    const event = `events.${owner}.bot`;
    const z = addAgent(f, reader);
    standing(f, agent(z), "read", { kind: "channel", id: event });
    standing(f, agent(z), "read", { kind: "channel", id: "work.open" });
    const calls: string[] = [];
    const rows = compileChannelRows({
      ...compileInput(f),
      observe: (label, action, object) => { calls.push(`${label} ${action} ${object.kind === "channel" ? object.id : object.kind}`); },
    }, agent(z));
    ck.eq("both names are exact rows", [...rows.read.exact], [event, "work.open"]);
    const count = (label: string, name: string): number => calls.filter(call => call === `${label} read ${name}`).length;
    ck.eq("the event name runs one holders fixpoint", count("holders", event), 1);
    ck.eq("the event name runs one payload holders fixpoint", count("payloadHolders", event), 1);
    ck.eq("a plain name runs one holders fixpoint", count("holders", "work.open"), 1);
    ck.eq("a plain name runs no payload holders fixpoint", count("payloadHolders", "work.open"), 0);
    console.log(`    P4 counted ${calls.filter(call => call.endsWith(event) || call.endsWith("work.open")).length} read fixpoints over 2 names`);
  });
}

export async function historyRowCells(env: RowCellsEnv): Promise<void> {
  await h1(env);
  for (const forbid of FORBIDS) await closedCell(env, forbid);
  await d1(env);
  await h4(env);
  await g1(env);
  await p4(env);
}
