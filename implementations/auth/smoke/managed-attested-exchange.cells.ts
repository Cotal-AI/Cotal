/**
 * Group E: the exchange rule for an attested managed child.
 *
 * The rule, as the design owner set it for the successor round: a link-dependent right is one whose issuance or use needs a VERIFIED recorded edge. Today that is the
 * edge-gated `tags` use for agent label writes. When the recorded edge no longer verifies, the exchange issues what a name-only child with the same row gets: the row's
 * scope without the tokens that need the edge, and nothing else changes. Read and post access and the role are ordinary delegated grants, and the launcher bound
 * against the spawner's current grant still applies at every exchange. A later grant to the same parent name does not repair the edge, and a new attested admission
 * needs fresh proof. An ordinary unattested managed grant keeps its existing contract.
 *
 * D12, D13, E1, E2 and E6 go through the real route: one POST to `handleExchange` (POST /exchange) per answer, the issued bearer decoded by `validateUserToken`, and that
 * decoded token fed to `calloutPermissions` over the real ledger resolver, with a listing generation the rig supplies, to read what the bearer can do. No token and no
 * grant is built by hand. The label service itself is not run here: its use-site refusal is the started-agent branch, which already refuses a broken edge.
 * D14 and E0 to E5 other than those named stay on the existing exchange check, as green controls.
 *
 * A cell whose own setup or precondition fails throws RigDefect and is never counted as the future behaviour. E3 is a green control: the fresh-proof half of the rule
 * (a new attested admission after the break needs a new verified spawn) belongs to the write function's refusals, not to an exchange check.
 */
import { jetstreamManager } from "@nats-io/jetstream";
import { AUTH_ENDPOINT, channelRoute, DISPLAY_LABEL_COMMANDS, EpEnvelopeError, epRequestGrantRows, holdIssuerSession, listingAcceptedToken, mintGeneration, mintLifecycleUid, readAcceptedRow, TAGS_CAPABILITY } from "@cotal-ai/core";
import { calloutAuthority, managerGateReads } from "../src/callout-authority.js";
import { chatConnectAuthority } from "../src/chat-session-authority.js";
import { openConnectReader } from "../src/connect-reader.js";
import { registryStores } from "../src/lifecycle-registry.js";
import { ensureRootCredential } from "../src/root-credential.js";
import { dataAccountAuth } from "../src/store.js";
import { assertWithinRunDelegation, findManagedActor, grantActor, ledgerAclResolver, ledgerAuthorizeAgentExchange, ledgerAuthorizeConnect, grantManagedActor, newActorToken, revokeActor, revokeManagedActor, withManagedGrantTransaction, type ActorRow } from "../src/ledger.js";
import { NO_AGENT_LINKS } from "../src/agent-link-reader.js";
import { captureGrantOccurrence } from "../src/managed-parent-admission.js";
import { childHandoffWasConsumed } from "../src/managed-child-handoff.js";
import { assertManagedParentContinuity } from "../src/managed-parent-edge.js";
import { calloutPermissions, type ListingIssuer } from "../src/permissions.js";
import type { ValidatedUserToken } from "../src/token.js";
import { INSTANCE, PARENT_ACL, PARENT_SCOPE, RigDefect, inner, must, precondition, same, type Cell, type Rig } from "./managed-attested-write.cells.js";
import { attempt, breakParent, continuity, tree, type Tree } from "./managed-attested-narrow.cells.js";
import { exchangeFor, resumeFor, type Issued } from "./managed-attested-exchange.http.js";

const exchange = (t: Tree, row: ActorRow, token: string, plugins: boolean) =>
  attempt(() => ledgerAuthorizeAgentExchange(t.dir, t.owner, row.actor, token, plugins));

/** An ordinary managed grant under the same parent name, written the way stock writes one today. It has no original delegation. */
export function ordinaryChild(t: Tree, actor: string): { row: ActorRow; actorToken: string } {
  const secret = newActorToken();
  const row = grantManagedActor(t.dir, { owner: t.owner, actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${t.owner}.${t.parent.actor}`,
    lifecycleUid: mintLifecycleUid(), tokenHash: secret.tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
  return { row, actorToken: secret.actorToken };
}

/** A child with a recorded edge, whatever wrote it: where it lives, how to ask for its exchange, and how to break and check its link. */
export interface Linked {
  dir: string; space: string; owner: string; row: ActorRow; token: string;
  /** A channel in the row's read and post lists. */
  channel: string;
  breakLink(): void;
  chainHolds(): Promise<boolean>;
}

export const ask = (f: Linked, plugins: boolean): Promise<Issued> => exchangeFor(f, f.row.actor, f.token, plugins);
export type Credential = { pub: string[]; sub: string[]; labelWrites: string[]; role: string | undefined };

export const scopeOf = (got: Issued): string => got.ok ? `issued [${(got.token.act.scope ?? []).join(", ")}]` : `refused ${got.status}: ${got.error}`;
const issuedWithoutTags = (got: Issued): boolean => got.ok && !(got.token.act.scope ?? []).includes(TAGS_CAPABILITY);
const sorted = (list: readonly string[]): string[] => [...list].sort();
const withoutTags = (list: readonly string[]): string[] => list.filter(token => token !== TAGS_CAPABILITY);
const LABEL_WRITES = [DISPLAY_LABEL_COMMANDS.add, DISPLAY_LABEL_COMMANDS.remove, DISPLAY_LABEL_COMMANDS.set, DISPLAY_LABEL_COMMANDS.claim];

function allowOf(permissions: Record<string, unknown>, side: "pub" | "sub"): string[] {
  const held = permissions[side];
  const allow = typeof held === "object" && held !== null && "allow" in held ? held.allow : undefined;
  if (!Array.isArray(allow) || !allow.every((entry): entry is string => typeof entry === "string")) throw new RigDefect(`rig defect, not a finding: the minted credential has no ${side} allow list`);
  return allow;
}

/** What a decoded bearer can do, from the real credential mint over the real ledger resolver: the rows it holds, which of them are the label write request rows, and the role the resolver reads for it. */
async function credential(f: Linked, bearer: ValidatedUserToken): Promise<Credential> {
  const uid = f.row.lifecycleUid;
  if (uid === undefined) throw new RigDefect("rig defect, not a finding: the row has no lifecycle uid");
  const generation = mintGeneration(Math.floor(Date.now() / 1000) + 600);
  const issueListing: ListingIssuer = async ({ mint }) => mint({ generation, acceptedToken: "a".repeat(32) });
  const resolver = ledgerAclResolver(f.dir, NO_AGENT_LINKS);
  const permissions = await calloutPermissions(resolver, undefined, undefined, undefined, undefined, issueListing)(bearer, "rigconnection", "rigreader");
  const caller = { owner: f.owner, actor: f.row.actor, uid, generation };
  return { pub: allowOf(permissions, "pub"), sub: allowOf(permissions, "sub"), role: (await resolver(bearer, false)).role,
    labelWrites: LABEL_WRITES.flatMap(command => epRequestGrantRows(f.space, { endpoint: AUTH_ENDPOINT, command }, caller)) };
}

export async function credentialOf(f: Linked, got: Issued): Promise<Credential | string> {
  if (!got.ok) return `no bearer was issued, so nothing is shown about it: refused ${got.status}: ${got.error}`;
  const made = await attempt(() => credential(f, got.token));
  return made.ok ? made.value : `the credential could not be minted: ${made.error.message}`;
}

function noLabelWrite(minted: Credential | string): void {
  if (typeof minted === "string") throw new Error(minted);
  const held = minted.labelWrites.filter(row => minted.pub.includes(row));
  must(held.length === 0, `the credential still holds ${held.length} label write request rows`);
}

export function reaches(minted: Credential | string, f: Linked, how: "read" | "post"): void {
  if (typeof minted === "string") throw new Error(minted);
  const subject = how === "read" ? channelRoute(f.space, "*", "*", f.channel, "legacy").subject : channelRoute(f.space, f.owner, f.row.actor, f.channel, "legacy").subject;
  must((how === "read" ? minted.sub : minted.pub).includes(subject), `the credential does not hold the ${how} subject of ${f.channel}`);
}

function roleKept(minted: Credential | string, f: Linked): void {
  if (typeof minted === "string") throw new Error(minted);
  must(minted.role === f.row.role, `role ${JSON.stringify(minted.role)}, the row's is ${JSON.stringify(f.row.role)}`);
}

/** The label write refusal and the independent rights of a bearer for a child whose recorded edge no longer verifies, each its own check, read from the credential minted from the decoded bearer. */
const rightChecks = (f: Linked, minted: Credential | string): Array<[string, () => void]> => [
  ["b: the agent's label write is refused: its credential holds no label write request row", () => noLabelWrite(minted)],
  ["c: a channel in its row's read list is still readable", () => reaches(minted, f, "read")],
  ["c: a channel in its row's post list is still postable", () => reaches(minted, f, "post")],
  ["c: its role is unchanged", () => roleKept(minted, f)],
];

/** The intact child before the break: admitted by the route, holding tags and a role, its edge verifying, and the rig's credential mint showing the label write rows, so their absence later is not vacuous. */
async function intactChild(f: Linked): Promise<void> {
  const intact = await ask(f, false);
  if (!intact.ok) throw new RigDefect(`rig defect, not a finding: the intact child was not admitted before the break: ${scopeOf(intact)}`);
  precondition((intact.token.act.scope ?? []).includes(TAGS_CAPABILITY), "the fixture child does not hold tags, so there is nothing for the break to drop");
  precondition(f.row.role !== undefined, "the fixture child has no role");
  precondition(await f.chainHolds(), "the recorded edge of the intact child does not verify");
  const before = await attempt(() => credential(f, intact.token));
  if (!before.ok) throw new RigDefect(`rig defect, not a finding: the rig could not mint the credential of the intact child: ${before.error.message}`);
  precondition(before.value.labelWrites.every(row => before.value.pub.includes(row)), "the rig's credential mint does not show the label write request rows of an intact child, so their absence below would prove nothing");
}

/** The ruling's four assertions for a child whose recorded edge no longer verifies, each its own check: (a) the exchange succeeds and the bearer lacks `tags`, (b) its label write is refused, (c) a read and a post on a channel in its row's lists still work and its role is unchanged, (d) a later grant to the same parent restores nothing. */
async function independentRights(id: string, f: Linked): Promise<void> {
  await intactChild(f);
  f.breakLink();
  precondition(!await f.chainHolds(), "the fixture did not break the recorded edge");
  const off = await ask(f, false), on = await ask(f, true), offCredential = await credentialOf(f, off);
  f.breakLink();
  const later = await ask(f, false), laterCredential = await credentialOf(f, later);
  await inner(id, 8, [
    ["a: plugin channels off: the exchange succeeds and the decoded bearer lacks tags", () => must(issuedWithoutTags(off), scopeOf(off))],
    ["a: plugin channels on: the exchange succeeds and the decoded bearer lacks tags", () => must(issuedWithoutTags(on), scopeOf(on))],
    ["a: every other token of the row is issued and none is added", () => must(off.ok && same(sorted(off.token.act.scope ?? []), sorted(withoutTags(f.row.scope))), scopeOf(off))],
    ...rightChecks(f, offCredential),
    ["d: a later grant to the same parent restores nothing: the exchange still lacks tags and the credential still holds no label write row", () => { must(issuedWithoutTags(later), scopeOf(later)); noLabelWrite(laterCredential); }],
  ]);
}

/** The attested child of a tree, as a Linked. */
const treeChild = (t: Tree): Linked => ({ dir: t.dir, space: t.space, owner: t.owner, row: t.child, token: t.childToken, channel: "chan.a", breakLink: () => breakParent(t),
  chainHolds: async () => (await attempt(() => continuity(t, t.child))).ok });

/** A child written by the attested write the door calls, holding tags, and the means to break its link by re-granting its parent. */
async function doorChild(r: Rig, actor?: string): Promise<Linked> {
  const parent = r.parent(), s = await r.start(parent, { ...(actor !== undefined ? { actor } : {}), target: { capabilities: ["run", "tags"] } });
  await r.write(s.request, {});
  const row = findManagedActor(r.dir, r.owner, s.actor);
  if (row === undefined || row.originalDelegation === undefined) throw new RigDefect("rig defect, not a finding: the door's write left no edge, so there is no link to break");
  const edge = row.originalDelegation;
  const regrant = (allow: string[]) => grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: allow, allowPublish: allow });
  return { dir: r.dir, space: r.space, owner: r.owner, row, token: s.actorToken, channel: "chan.a",
    breakLink: () => { regrant(["general"]); regrant(PARENT_ACL); },
    chainHolds: async () => (await attempt(() => withManagedGrantTransaction(r.dir, tx => { assertManagedParentContinuity(tx.read, r.space, edge, false, assertWithinRunDelegation, r.dir); }))).ok };
}

/** The door cells D12 to D14 drive the same exchange as E1 to E5, so they live here; the ruling places D14 nowhere, and it is put with the issuer cells. */
function doorExchangeCells(r: Rig): Cell[] {
  return [
    { id: "D12", label: "through POST /exchange and the decoded bearer (Q3, an agent enrolled before the door ships, through the existing attested row shape): after its parent is regranted, its exchange succeeds without tags and keeps the rest of its row, its label write is refused, a read and a post on a channel in its lists still work, its role is unchanged, and a later grant to the same parent restores nothing", run: async () => {
      await independentRights("D12", treeChild(tree(r)));
    } },
    { id: "D13", label: "through POST /exchange and the decoded bearer (Q3, an agent enrolled through the door): the same as D12 for a child written by the attested write the door calls", run: async () => {
      await independentRights("D13", await doorChild(r));
    } },
    { id: "D14", label: "green control, the existing contract: a name-only child's exchange result is the same before and after its parent is regranted, with plugin channels off and on", green: true, run: async () => {
      const t = tree(r), ordinary = ordinaryChild(t, "d14");
      const seen = async (plugins: boolean) => JSON.stringify((await exchange(t, ordinary.row, ordinary.actorToken, plugins)));
      const before = [await seen(false), await seen(true)];
      precondition(before.every(line => JSON.parse(line).ok === true), "the name-only child was not admitted before the break");
      breakParent(t);
      await inner("D14", 2, [
        ["plugin channels off: the same result after the parent was regranted", async () => must(await seen(false) === before[0], "the result changed")],
        ["plugin channels on: the same result after the parent was regranted", async () => must(await seen(true) === before[1], "the result changed")],
      ]);
    } },
  ];
}

const RESUME_ACTOR = `pa_${"e".repeat(26)}`;

/** The conversation resume check is the same exchange rule: it compares the caller's grant with what the exchange would issue now. */
function resumeCells(r: Rig): Cell[] {
  const grantOf = (row: ActorRow, scope: string[]) => ({ scope, role: row.role ?? null, allowSubscribe: row.allowSubscribe, allowPublish: row.allowPublish, subscribe: [], endpoints: [] });
  return [
    { id: "E6", label: "through POST /exchange with the conversation resume header: after the recorded edge no longer verifies, the grant that carries tags is refused 401 and the grant without tags is resumed 200, no answer carries a bearer, and a bearer minted before the break is refused at the connect gate and at the credential mint", run: async () => {
      const f = await doorChild(r, RESUME_ACTOR), uid = f.row.lifecycleUid;
      if (uid === undefined) throw new RigDefect("rig defect, not a finding: the row has no lifecycle uid");
      const withTags = grantOf(f.row, f.row.scope), bare = grantOf(f.row, withoutTags(f.row.scope));
      precondition(f.row.scope.includes(TAGS_CAPABILITY), "the fixture child does not hold tags");
      const intact = await ask(f, false);
      if (!intact.ok) throw new RigDefect(`rig defect, not a finding: the intact child was not admitted before the break: ${scopeOf(intact)}`);
      const connectBefore = await attempt(() => ledgerAuthorizeConnect(f.dir, NO_AGENT_LINKS)(intact.token)), mintBefore = await attempt(() => credential(f, intact.token));
      precondition(connectBefore.ok && mintBefore.ok, `the intact child's bearer was not admitted at the connect gate and the credential mint before the break: ${connectBefore.ok ? "" : connectBefore.error.message} ${mintBefore.ok ? "" : mintBefore.error.message}`);
      const resumed = await resumeFor(f, f.row.actor, f.token, uid, withTags);
      precondition(resumed.status === 200 && resumed.body.status === "resumed", `the intact child's own grant was not resumed before the break: ${resumed.status} ${JSON.stringify(resumed.body)}`);
      f.breakLink();
      precondition(!await f.chainHolds(), "the fixture did not break the recorded edge");
      const refusedWithTags = await resumeFor(f, f.row.actor, f.token, uid, withTags), resumedBare = await resumeFor(f, f.row.actor, f.token, uid, bare);
      const connect = await attempt(() => ledgerAuthorizeConnect(f.dir, NO_AGENT_LINKS)(intact.token)), minted = await attempt(() => credential(f, intact.token));
      await inner("E6", 5, [
        ["the grant that carries tags is refused 401 refused", () => must(refusedWithTags.status === 401 && refusedWithTags.body.status === "refused", `answered ${refusedWithTags.status} ${JSON.stringify(refusedWithTags.body)}`)],
        ["the grant without tags is resumed 200 resumed", () => must(resumedBare.status === 200 && resumedBare.body.status === "resumed", `answered ${resumedBare.status} ${JSON.stringify(resumedBare.body)}`)],
        ["neither answer carries a bearer", () => must(!("token" in refusedWithTags.body) && !("token" in resumedBare.body), "an answer carries a token")],
        ["a bearer minted before the break is refused at the connect gate", () => must(!connect.ok, "the connect gate admitted a bearer that carries tags after the edge broke")],
        ["a bearer minted before the break is refused at the credential mint", () => must(!minted.ok, minted.ok ? `the mint still gave it ${minted.value.labelWrites.filter(row => minted.value.pub.includes(row)).length} label write request rows` : "")],
      ]);
    } },
  ];
}

const LISTING_WAIT_MS = 10_000;

/** The shipped `calloutAuthority` built as service.ts builds it, on this rig's own broker connection, ledger dir, registry and a held issuer session. */
async function shippedAuthority(r: Rig) {
  try {
    const { nc, servers, auth } = r.wire, dataAccount = { pub: auth.account.pub, signingSeed: auth.account.signingSeed };
    const recordsJsm = await jetstreamManager(nc), reader = await openConnectReader(nc, r.space);
    const issuer = holdIssuerSession({ servers, space: r.space, auth: dataAccountAuth(r.space, dataAccount), tls: false, name: `cotal:rig-listing:${r.space}` });
    const hooks = calloutAuthority({
      space: r.space, issuer, dir: r.dir, dataAccount, registry: r.reg, reader: () => reader, recordsJsm, refuse: () => {},
      chat: chatConnectAuthority({ space: r.space, dir: r.dir, registry: r.reg, now: Date.now }),
      gate: managerGateReads({ space: r.space, authKv: registryStores(r.reg).authKv, recordsJsm, localManager: () => undefined }),
    });
    return { hooks, close: () => issuer.close() };
  } catch (e) { throw new RigDefect(`rig defect, not a finding: the shipped callout authority could not be built on the rig: ${e instanceof Error ? e.message : String(e)}`); }
}

/** The bearer of a door child from the real exchange, its root credential minted by stock's own ensureRootCredential as the auth service's mintConnectCredential does. */
async function listingBearer(r: Rig, f: Linked): Promise<ValidatedUserToken> {
  const got = await exchangeFor(f, f.row.actor, f.token, false, args => ensureRootCredential(r.reg, { ...args, managerInstance: `rig:${r.space}` }));
  if (!got.ok) throw new RigDefect(`rig defect, not a finding: the exchange did not issue the bearer: ${scopeOf(got)}`);
  precondition((got.token.act.scope ?? []).includes(TAGS_CAPABILITY) && got.token.act.credentialId !== undefined, "the bearer does not carry tags and a credential id, so it would not reach the release fence");
  return got.token;
}

/** Runs `run` with a process unhandledRejection listener of its own, then waits until the listener fires or LISTING_WAIT_MS pass, and removes it. */
async function watchRejections<T>(run: () => Promise<T>): Promise<{ out: T; caught: string[]; waitedMs: number }> {
  const caught: string[] = [];
  let fired = (): void => {};
  const first = new Promise<void>(resolve => { fired = resolve; });
  const listener = (reason: unknown): void => { caught.push(reason instanceof Error ? reason.message : String(reason)); fired(); };
  process.on("unhandledRejection", listener);
  try {
    const out = await run();
    const from = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([first, new Promise<void>(resolve => { timer = setTimeout(resolve, LISTING_WAIT_MS); })]);
    clearTimeout(timer);
    return { out, caught: [...caught], waitedMs: Date.now() - from };
  } finally { process.off("unhandledRejection", listener); }
}

/** The listing cell: the shipped `issueListing`, reached through `calloutPermissions` as a callout reaches it. `beforeCommit` runs inside the mint, after the bearer's connect gate and the resolver read and before the listing commits. */
function listingCells(r: Rig): Cell[] {
  const listFor = (hooks: Awaited<ReturnType<typeof shippedAuthority>>["hooks"], f: Linked, bearer: ValidatedUserToken, connId: string, beforeCommit: () => void) => {
    const issueListing: ListingIssuer = args => hooks.issueListing({ ...args, mint: listing => { beforeCommit(); return args.mint(listing); } });
    return attempt(() => calloutPermissions(ledgerAclResolver(f.dir, hooks.links), undefined, undefined, undefined, undefined, issueListing)(bearer, connId, "rigreader"));
  };
  const rowOf = (bearer: ValidatedUserToken, connId: string) => attempt(() => readAcceptedRow(r.wire.nc, r.space, listingAcceptedToken(connId, bearer.exp)));
  return [
    { id: "E6-listing-release", label: "through the shipped calloutAuthority issueListing on the rig's broker, ledger and registry: a bearer that passed the connect gate on the intact edge, whose edge breaks just before its listing commits, is refused with the connect gate's own refusal, no listing row is released for its connection, and no unhandled rejection reaches the process; a child with an intact edge on the same authority is released first", run: async () => {
      const { hooks, close } = await shippedAuthority(r);
      try {
        const intact = await doorChild(r), target = await doorChild(r), intactBearer = await listingBearer(r, intact), targetBearer = await listingBearer(r, target);
        for (const bearer of [intactBearer, targetBearer]) {
          const gate = await attempt(() => hooks.authorizeConnect(bearer));
          precondition(gate.ok, `the bearer was not admitted by the shipped connect gate on the intact edge: ${gate.ok ? "" : gate.error.message}`);
        }
        const controlId = `rigc${mintLifecycleUid()}`, brokenId = `rigb${mintLifecycleUid()}`;
        const control = await listFor(hooks, intact, intactBearer, controlId, () => {});
        precondition(control.ok, `the control listing of the intact-edge child was refused: ${control.ok ? "" : control.error.message}`);
        const controlRow = await rowOf(intactBearer, controlId);
        precondition(controlRow.ok, `the control listing left no accepted row: ${controlRow.ok ? "" : controlRow.error.message}`);
        console.log(`      OBSERVED E6-listing-release: the control listing of the intact-edge child was released and its accepted row names generation ${controlRow.ok ? controlRow.value.generation : ""}`);
        let broke = false;
        const watched = await watchRejections(() => listFor(hooks, target, targetBearer, brokenId, () => { target.breakLink(); broke = true; }));
        precondition(broke, "the edge was not broken inside the listing issuance, so the cell did not reach the fence");
        precondition(!await target.chainHolds(), "the fixture did not break the recorded edge");
        console.log("      PASS E6-listing-release.precondition: the parent edge of the target child no longer holds after the break");
        const gate = await attempt(() => ledgerAuthorizeConnect(target.dir, NO_AGENT_LINKS)(targetBearer));
        const sentence = gate.ok ? undefined : gate.error.message;
        precondition(sentence !== undefined, "the connect gate admitted the bearer after the edge broke");
        const row = await rowOf(targetBearer, brokenId);
        console.log(`      OBSERVED E6-listing-release: the row read for the broken connection ${row.ok ? "returned a row" : `refused with code ${row.error instanceof EpEnvelopeError ? row.error.code : "none (not an envelope error)"}: ${row.error.message}`}`);
        console.log(`      OBSERVED E6-listing-release: the unhandledRejection listener waited ${watched.waitedMs} ms (at most ${LISTING_WAIT_MS} ms) and caught ${watched.caught.length}${watched.caught.map(line => `: ${JSON.stringify(line)}`).join("")}`);
        await inner("E6-listing-release", 3, [
          ["the listing is refused with the connect gate's own refusal for that bearer", () => must(!watched.out.ok && watched.out.error.message === sentence,
            watched.out.ok ? "the listing was released after the edge broke" : `refused with ${JSON.stringify(watched.out.error.message)}, the connect gate says ${JSON.stringify(sentence)}`)],
          ["no listing row was released for that connection", () => must(!row.ok && row.error instanceof EpEnvelopeError && row.error.code === "permission-denied" && /no accepted row for this token/.test(row.error.message) && /\b404\b/.test(row.error.message),
            row.ok ? `an accepted row names generation ${row.value.generation}` : `the row read failed another way: ${row.error instanceof EpEnvelopeError ? `${row.error.code}: ` : ""}${row.error.message}`)],
          ["no unhandled rejection reached the listener", () => must(watched.caught.length === 0, `${watched.caught.length} reached it: ${watched.caught.join("; ")}`)],
        ]);
      } finally { await close(); }
    } },
  ];
}

/** The broken-edge agent spawns: stock's own enrollment of its child, a name-only parent's child being the control that proves the rig can enroll at all. */
function spawnCells(r: Rig): Cell[] {
  return [
    { id: "E2-spawn", label: "through stock's enrollManagedAgent: a broken-edge attested agent spawns a child, and the child enrolls as an unattested row with no originalDelegation, as a name-only parent's child does; it is not refused, and no handoff is consumed by a refusal", run: async () => {
      const control = await r.start(r.parent(), { association: false });
      try { await r.enroll(control.request); }
      catch (e) { throw new RigDefect(`rig defect, not a finding: stock's enrollManagedAgent did not enroll a name-only parent's child on this rig: ${e instanceof Error ? e.message : String(e)}`); }
      precondition(findManagedActor(r.dir, r.owner, control.actor)?.originalDelegation === undefined && findManagedActor(r.dir, r.owner, control.actor) !== undefined, "the control child is not an unattested row");
      console.log("      PASS E2-spawn.control: stock's enrollManagedAgent enrolled a name-only parent's child on this rig, as an unattested row with no originalDelegation");
      const f = await doorChild(r);
      f.breakLink();
      precondition(!await f.chainHolds(), "the fixture did not break the recorded edge");
      const before = r.rowBytes(f.row.actor);
      const s = await r.start(f.row, { target: { capabilities: ["run"], role: undefined } });
      const enrolled = await attempt(() => r.enroll(s.request));
      const row = findManagedActor(r.dir, r.owner, s.actor), consumed = await childHandoffWasConsumed(r.handoffs, r.space, s.subject);
      await inner("E2-spawn", 6, [
        ["the child's enrollment is not refused", () => must(enrolled.ok, enrolled.ok ? "" : `refused: ${enrolled.error.message}`)],
        ["the child has a row", () => must(row !== undefined, "no row was written")],
        ["the row carries no originalDelegation: it is an unattested row, as a name-only parent's child gets", () => must(row !== undefined && row.originalDelegation === undefined, row === undefined ? "no row" : "the row carries an edge")],
        ["the row's parent is the broken-edge agent", () => must(row?.parent === `${r.owner}.${f.row.actor}`, `parent ${JSON.stringify(row?.parent)}`)],
        ["the broken-edge agent's own row is byte for byte", () => must(r.rowBytes(f.row.actor) === before, "its row changed")],
        ["no handoff is consumed by a refusal: the handoff reads consumed only when the row exists", () => must(row !== undefined || !consumed, "the handoff was consumed and no row was written")],
      ]);
    } },
    { id: "E2-spawn-tags", label: "through stock's enrollManagedAgent: a broken-edge attested agent that is issued no tags cannot hand tags to a new child; the enrollment is refused, no row is written, and its own row is byte for byte", run: async () => {
      const f = await doorChild(r);
      f.breakLink();
      precondition(!await f.chainHolds(), "the fixture did not break the recorded edge");
      precondition(f.row.scope.includes(TAGS_CAPABILITY), "the broken-edge agent's stored row does not hold tags, so there is nothing to withhold");
      const own = await ask(f, false);
      precondition(issuedWithoutTags(own), `the broken-edge agent itself was not issued its scope without tags: ${scopeOf(own)}`);
      const before = r.rowBytes(f.row.actor);
      const s = await r.start(f.row, { target: { capabilities: ["run", "tags"], role: undefined } });
      const enrolled = await attempt(() => r.enroll(s.request));
      const row = findManagedActor(r.dir, r.owner, s.actor), consumed = await childHandoffWasConsumed(r.handoffs, r.space, s.subject);
      await inner("E2-spawn-tags", 4, [
        ["the enrollment asking for tags is refused", () => must(!enrolled.ok, `enrolled a child holding [${row?.scope.join(", ") ?? ""}]`)],
        ["no row is written for the refused child", () => must(row === undefined, `a row was written with scope [${row?.scope.join(", ") ?? ""}]`)],
        ["the broken-edge agent's own row is byte for byte", () => must(r.rowBytes(f.row.actor) === before, "its row changed")],
        ["no handoff is consumed by the refusal", () => must(!consumed, "the handoff was consumed and no row was written")],
      ]);
    } },
  ];
}

export function managedAttestedExchangeCells(r: Rig): Cell[] {
  return [
    ...doorExchangeCells(r),
    ...resumeCells(r),
    ...listingCells(r),
    ...spawnCells(r),
    { id: "E0", label: "baseline of TODAY's stock, green: with its original parent occurrence intact, the attested child's own exchange check admits it, with plugin channels off and on, and the intact chain verifies; the check that drops its tags after the occurrence breaks (E1) is only meaningful because this one passes first", green: true, run: async () => {
      const t = tree(r);
      continuity(t, t.child);
      for (const plugins of [false, true]) {
        const got = await exchange(t, t.child, t.childToken, plugins);
        precondition(got.ok, `plugin channels ${plugins ? "on" : "off"}: the intact attested child was not admitted by the exchange check, so the cell cannot show a later change: ${got.ok ? "" : got.error.message}`);
      }
    } },
    { id: "E1", label: "through POST /exchange and the decoded bearer: an attested child whose original parent occurrence does not verify is issued its own row's scope without tags, with plugin channels off and on, its stored row does not change, its label write is refused, and a read, a post and its role still work", run: async () => {
      const t = tree(r), f = treeChild(t);
      continuity(t, t.child);
      await intactChild(f);
      const before = JSON.stringify(findManagedActor(t.dir, t.owner, t.child.actor));
      breakParent(t);
      precondition(!(await attempt(() => continuity(t, t.child))).ok, "the fixture did not break the parent occurrence");
      precondition(!(await exchangeFor(t, t.child.actor, "not-the-secret", false)).ok, "the exchange admitted a wrong secret, so an issued bearer below would not show the broken chain");
      const off = await ask(f, false), on = await ask(f, true), minted = await credentialOf(f, off);
      await inner("E1", 8, [
        ["plugin channels off: the exchange succeeds and the decoded bearer lacks tags", () => must(issuedWithoutTags(off), scopeOf(off))],
        ["plugin channels on: the exchange succeeds and the decoded bearer lacks tags", () => must(issuedWithoutTags(on), scopeOf(on))],
        ["every other token of the row is issued and none is added", () => must(off.ok && same(sorted(off.token.act.scope ?? []), sorted(withoutTags(t.child.scope))), scopeOf(off))],
        ["the stored row is byte for byte what it was", () => must(JSON.stringify(findManagedActor(t.dir, t.owner, t.child.actor)) === before, "the exchange changed the stored row")],
        ...rightChecks(f, minted),
      ]);
    } },
    { id: "E2", label: "through POST /exchange and the decoded bearer: a later grant to the same parent name does not repair the edge. After the parent is re-granted a third time with the widest lists, the attested child is still issued without tags and its chain still does not verify, a descendant of the broken child is issued its own row's scope, and the child's label write is refused while a read, a post and its role still work", run: async () => {
      const t = tree(r), f = treeChild(t);
      await intactChild(f);
      breakParent(t);
      breakParent(t);
      precondition(!(await attempt(() => continuity(t, t.child))).ok, "the fixture did not break the parent occurrence");
      precondition(captureGrantOccurrence(t.dir, { owner: t.owner, actor: t.parent.actor, uid: t.parent.lifecycleUid! }) !== undefined, "the replacement parent has no grant occurrence of its own to be misused");
      const child = await ask(f, false), grand = await exchangeFor(t, t.grand.actor, t.grandToken, false), minted = await credentialOf(f, child);
      await inner("E2", 7, [
        ["the attested child is issued without tags in its decoded bearer", () => must(issuedWithoutTags(child), scopeOf(child))],
        ["its descendant is issued its own row's scope and is not refused", () => must(grand.ok && same(sorted(grand.token.act.scope ?? []), sorted(t.grand.scope)), scopeOf(grand))],
        ["the chain of the attested child still does not verify", async () => must(!(await attempt(() => continuity(t, t.child))).ok, "the third grant repaired the edge")],
        ...rightChecks(f, minted),
      ]);
    } },
    { id: "E3", label: "green control of today's stock: a revoked attested child is refused by its old secret, so a later admission has nothing to inherit. The fresh-proof half of the rule, that a NEW attested admission after the break must carry a new verified spawn, is the write function's own refusal (R10, R14, n4a) and not an exchange check", green: true, run: async () => {
      const t = tree(r);
      breakParent(t);
      precondition(!(await attempt(() => continuity(t, t.child))).ok, "the fixture did not break the parent occurrence");
      revokeManagedActor(t.dir, t.owner, t.child.actor);
      precondition(captureGrantOccurrence(t.dir, { owner: t.owner, actor: t.child.actor, uid: t.child.lifecycleUid! }) === undefined, "the old child's pin outlived its revoke");
      const old = await exchange(t, t.child, t.childToken, false);
      must(!old.ok, "the revoked attested child was still admitted by its old secret");
    } },
    { id: "E4", label: "green control, the existing contract: an ordinary managed grant under the same parent name, in the same state (the parent occurrence broke and the parent was re-granted wide), is still admitted by the exchange check, with plugin channels off and on. An ordinary unattested grant keeps its existing contract", green: true, run: async () => {
      const t = tree(r), ordinary = ordinaryChild(t, "ordinary");
      precondition((await exchange(t, ordinary.row, ordinary.actorToken, false)).ok, "the ordinary child was not admitted before the break");
      breakParent(t);
      precondition(!(await attempt(() => continuity(t, t.child))).ok, "the fixture did not break the parent occurrence");
      precondition(ordinary.row.originalDelegation === undefined, "the ordinary child carries an original delegation");
      for (const plugins of [false, true]) {
        const got = await exchange(t, ordinary.row, ordinary.actorToken, plugins);
        must(got.ok, `plugin channels ${plugins ? "on" : "off"}: an ordinary unattested child was refused after its parent was re-granted: ${got.ok ? "" : got.error.message}`);
      }
    } },
    { id: "E5", label: "green control, the existing contract: breaking the parent occurrence leaves the attested child's stored row and recorded edge byte-identical on disk, and an ordinary child's exchange result stays inside its own row; nothing in this group changes a row", green: true, run: async () => {
      const t = tree(r), onDisk = () => JSON.stringify(findManagedActor(t.dir, t.owner, t.child.actor));
      const before = onDisk();
      breakParent(t);
      must(onDisk() === before, "breaking the parent occurrence changed the attested child's stored row");
      const ordinary = ordinaryChild(t, "second");
      const got = await exchange(t, ordinary.row, ordinary.actorToken, false);
      precondition(got.ok, "the ordinary child was not admitted");
      if (got.ok) must(got.value.scope.every(s => ordinary.row.scope.includes(s)), "the ordinary child's exchange returned a scope beyond its own row");
    } },
    { id: "E7", label: "through POST /exchange and the connect gate: when the person at the top of the chain is gone, a helper below is refused at its next exchange, and at the connect gate with a bearer it got before; a helper of a person who is still there passes both", run: async () => {
      const gone = tree(r), there = tree(r);
      const helper = (t: Tree): Linked => ({ ...treeChild(t), row: t.grand, token: t.grandToken });
      const connects = (f: Linked, bearer: ValidatedUserToken) => attempt(() => ledgerAuthorizeConnect(f.dir, NO_AGENT_LINKS)(bearer));
      const issued = async (f: Linked): Promise<ValidatedUserToken> => {
        const got = await ask(f, false);
        if (!got.ok) throw new RigDefect(`rig defect, not a finding: the helper was not admitted before the change: ${scopeOf(got)}`);
        precondition((await connects(f, got.token)).ok, "the connect gate did not admit the helper before the change");
        return got.token;
      };
      const goneBearer = await issued(helper(gone)), thereBearer = await issued(helper(there));
      revokeActor(gone.dir, gone.owner, gone.parent.actor);
      const renewed = await ask(helper(gone), false), connected = await connects(helper(gone), goneBearer);
      const control = await ask(helper(there), false), controlConnected = await connects(helper(there), thereBearer);
      await inner("E7", 4, [
        ["the person is gone: the exchange is refused", () => must(!renewed.ok, scopeOf(renewed))],
        ["the person is gone: the connect gate refuses the bearer issued before", () => must(!connected.ok, "the connect gate admitted it")],
        ["control: the person is still there: the exchange issues", () => must(control.ok, scopeOf(control))],
        ["control: the person is still there: the connect gate admits the bearer issued before", () => must(controlConnected.ok, controlConnected.ok ? "" : controlConnected.error.message)],
      ]);
    } },
  ];
}
