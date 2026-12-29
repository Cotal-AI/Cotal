/**
 * Group L: what a running agent keeps when the grant of its starter is written again, or when its starter ends.
 *
 * Losing a verified link to the starter takes the rights that need the link and refuses nothing else. What a person took from the starter
 * stays taken from the agents it started, also after the starter ended and another agent got its name. A record of such a removal that
 * cannot be read refuses.
 *
 * Every answer goes through the real route: one POST /exchange, the decoded bearer at the connect gate, and the credential minted from it.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TAGS_CAPABILITY } from "@cotal-ai/core";
import { NO_AGENT_LINKS } from "../src/agent-link-reader.js";
import { findManagedActor, grantActor, ledgerAuthorizeConnect, ledgerRowFilename, revokeActor, revokeManagedActor, type ActorRow } from "../src/ledger.js";
import { writeLiveRightsLedger, type LiveRight } from "../src/live-rights-records.js";
import { ask, credentialOf, ordinaryChild, reaches, scopeOf, type Credential, type Linked } from "./managed-attested-exchange.cells.js";
import type { Issued } from "./managed-attested-exchange.http.js";
import { attempt, attested, breakParent, continuity, tree, WIDE, type Tree } from "./managed-attested-narrow.cells.js";
import { inner, must, PARENT_SCOPE, precondition, type Cell, type Rig } from "./managed-attested-write.cells.js";

const PERSON = `u_${"a".repeat(26)}`;
const right = (action: "read" | "post", channel: string): LiveRight => ({ kind: "channel", action, channel });

/** The record of a removal, in the form the live rights service stores for one lifecycle of an agent. */
function takeFrom(t: Pick<Tree, "dir" | "space">, row: ActorRow, ...rights: LiveRight[]): string {
  const { owner, actor, lifecycleUid, originalDelegation } = row;
  if (!lifecycleUid || !originalDelegation) throw new Error("fixture: a removal names an agent with a recorded starter");
  writeLiveRightsLedger(t.dir, { v: 1, space: t.space, owner, actor, lifecycleUid, baseOccurrence: originalDelegation.grantOccurrence, revision: 1, asks: [], receipts: [],
    grants: rights.map((taken, n) => ({ id: (n + 1).toString(16).padStart(32, "0"), effect: "restriction", approver: PERSON, approverActor: "cli", approverLifecycleUid: lifecycleUid,
      revision: 1, grantedAt: Date.now(), rights: [taken] })) });
  return join(t.dir, "live-rights", `${lifecycleUid}.${ledgerRowFilename(owner, actor)}`);
}

const linked = (t: Pick<Tree, "dir" | "space" | "owner">, made: { row: ActorRow; actorToken: string }): Linked => ({ dir: t.dir, space: t.space, owner: t.owner, row: made.row, token: made.actorToken,
  channel: "chan.a", breakLink: () => {}, chainHolds: async () => false });
const childOf = (t: Tree): Linked => linked(t, { row: t.child, actorToken: t.childToken });
const grandOf = (t: Tree): Linked => linked(t, { row: t.grand, actorToken: t.grandToken });

interface Answer { f: Linked; got: Issued; minted: Credential | string; connects: boolean }
async function signIn(f: Linked): Promise<Answer> {
  const got = await ask(f, false);
  return { f, got, minted: await credentialOf(f, got), connects: got.ok && (await attempt(() => ledgerAuthorizeConnect(f.dir, NO_AGENT_LINKS)(got.token))).ok };
}
const admitted = ({ got, connects }: Answer): void => { must(got.ok, scopeOf(got)); must(connects, "the connect gate refused the new bearer"); };
const holds = ({ minted, f }: Answer, how: "read" | "post", channel: string): void => reaches(minted, { ...f, channel }, how);
function lacks(answer: Answer, how: "read" | "post", channel: string): void {
  if (typeof answer.minted === "string") throw new Error(answer.minted);
  let held = true;
  try { holds(answer, how, channel); } catch { held = false; }
  must(!held, `the credential still holds the ${how} subject of ${channel}`);
}
const refused = (answer: Answer): void => must(!answer.got.ok, scopeOf(answer.got));

/** Ends the agent that started `t.grand` and starts another one of the same person under its name. */
function replaceChild(t: Tree): { row: ActorRow; actorToken: string } {
  revokeManagedActor(t.dir, t.owner, t.child.actor);
  const next = attested(t.dir, t.space, t.parent, t.child.actor, WIDE);
  precondition(next.row.lifecycleUid !== t.child.lifecycleUid, "the name was not taken by another lifecycle");
  precondition(findManagedActor(t.dir, t.owner, t.grand.actor)?.originalDelegation?.parent.lifecycleUid === t.child.lifecycleUid, "the helper no longer names the lifecycle that started it");
  return next;
}

export function managedAttestedStarterCells(r: Rig): Cell[] {
  return [
    { id: "L1", label: "the person's grant is written again at the same lifecycle: their agent and its helper still sign in, the agent without tags, and what was taken from the agent stays taken from both", run: async () => {
      const t = tree(r);
      takeFrom(t, t.child, right("read", "chan.a"));
      const before = await signIn(childOf(t));
      precondition(before.got.ok && (before.got.token.act.scope ?? []).includes(TAGS_CAPABILITY), `the agent did not hold tags before: ${scopeOf(before.got)}`);
      breakParent(t);
      precondition(!(await attempt(() => continuity(t, t.child))).ok, "the fixture did not break the recorded link");
      const agent = await signIn(childOf(t)), helper = await signIn(grandOf(t));
      await inner("L1", 9, [
        ["the agent signs in and connects", () => admitted(agent)],
        ["the agent has no tags", () => must(agent.got.ok && !(agent.got.token.act.scope ?? []).includes(TAGS_CAPABILITY), scopeOf(agent.got))],
        ["the agent does not read the channel taken from it", () => lacks(agent, "read", "chan.a")],
        ["the agent reads and posts elsewhere as before", () => { holds(agent, "read", "chan.b"); holds(agent, "post", "chan.a"); }],
        ["the helper signs in and connects", () => admitted(helper)],
        ["the helper does not read the channel taken from its starter", () => lacks(helper, "read", "chan.a")],
        ["the helper reads and posts elsewhere as before", () => { holds(helper, "read", "chan.b"); holds(helper, "post", "chan.a"); }],
        ["control: the same agent did not read that channel before the change either", () => lacks(before, "read", "chan.a")],
        ["control: without a removal the channel is still read after the same change", async () => {
          const free = tree(r);
          breakParent(free);
          for (const f of [childOf(free), grandOf(free)]) { const answer = await signIn(f); admitted(answer); holds(answer, "read", "chan.a"); }
        }],
      ]);
    } },
    { id: "L2", label: "a helper whose starter ended and whose starter's name was taken again: it still signs in, with everything when nothing was taken, and without what was taken from the ended starter or from the one that has the name now", run: async () => {
      const free = tree(r), t = tree(r);
      replaceChild(free);
      const whole = await signIn(grandOf(free));
      takeFrom(t, t.child, right("read", "chan.a"));
      const next = replaceChild(t), afterEnd = await signIn(grandOf(t)), successor = await signIn(linked(t, next));
      takeFrom(t, next.row, right("post", "chan.b"));
      const both = await signIn(grandOf(t));
      await inner("L2", 8, [
        ["nothing taken: the helper signs in and connects", () => admitted(whole)],
        ["nothing taken: it reads and posts as before", () => { holds(whole, "read", "chan.a"); holds(whole, "post", "chan.b"); }],
        ["taken from the ended starter: the helper signs in and connects", () => admitted(afterEnd)],
        ["taken from the ended starter: the helper still does not read that channel", () => lacks(afterEnd, "read", "chan.a")],
        ["taken from the ended starter: it reads and posts elsewhere", () => { holds(afterEnd, "read", "chan.b"); holds(afterEnd, "post", "chan.b"); }],
        ["the agent that has the name now reads that channel: nothing was taken from it", () => { admitted(successor); holds(successor, "read", "chan.a"); }],
        ["taken from both: the helper has neither", () => { admitted(both); lacks(both, "read", "chan.a"); lacks(both, "post", "chan.b"); }],
        ["taken from both: the rest stays", () => { holds(both, "read", "chan.b"); holds(both, "post", "chan.a"); }],
      ]);
    } },
    { id: "L3", label: "a record of a removal that cannot be read refuses the helper, for the current starter and for an ended one, and only while it is there", run: async () => {
      const current = tree(r), ended = tree(r), other = tree(r);
      const currentFile = takeFrom(current, current.child, right("read", "chan.a"));
      const readable = await signIn(grandOf(current));
      writeFileSync(currentFile, "{");
      const damaged = await signIn(grandOf(current));
      const endedFile = takeFrom(ended, ended.child, right("read", "chan.a"));
      replaceChild(ended);
      const endedReadable = await signIn(grandOf(ended));
      writeFileSync(endedFile, "{");
      const endedDamaged = await signIn(grandOf(ended));
      takeFrom(other, { ...other.child, originalDelegation: { ...other.child.originalDelegation!, grantOccurrence: "f".repeat(32) } }, right("read", "chan.a"));
      replaceChild(other);
      const foreign = await signIn(grandOf(other));
      await inner("L3", 4, [
        ["control: both helpers sign in while the record can be read", () => { admitted(readable); admitted(endedReadable); }],
        ["the current starter's record is damaged: refused", () => refused(damaged)],
        ["the ended starter's record is damaged: refused", () => refused(endedDamaged)],
        ["the ended starter's record belongs to another grant: refused", () => refused(foreign)],
      ]);
    } },
    { id: "L4", label: "a helper of an admin agent whose own starter is gone still signs in, without what was taken from the admin agent or from the starter that is gone; a helper of an agent without admin is refused then", run: async () => {
      const t = tree(r), grant = { ...WIDE, scope: ["admin", ...WIDE.scope] };
      const person = grantActor(t.dir, { owner: t.owner, actor: `boss${t.child.actor}`, scope: grant.scope, allowSubscribe: WIDE.allowSubscribe, allowPublish: WIDE.allowPublish });
      const chain = (name: string) => {
        const top = attested(t.dir, t.space, person, `t${name}${t.child.actor}`, grant), lead = attested(t.dir, t.space, top.row, `l${name}${t.child.actor}`, grant);
        return { top, lead, helper: linked(t, attested(t.dir, t.space, lead.row, `h${name}${t.child.actor}`, WIDE)) };
      };
      const free = chain("free"), cut = chain("cut");
      const before = await signIn(free.helper);
      takeFrom(t, cut.top.row, right("read", "chan.a"));
      takeFrom(t, cut.lead.row, right("post", "chan.b"));
      for (const { top } of [free, cut]) revokeManagedActor(t.dir, t.owner, top.row.actor);
      const whole = await signIn(free.helper), withheld = await signIn(cut.helper);
      const lead = await signIn(linked(t, free.lead)), started = await attempt(() => ordinaryChild({ ...t, parent: free.lead.row }, `n${t.child.actor}`));
      const plain = tree(r);
      precondition((await signIn(grandOf(plain))).got.ok, "the helper of the agent without admin did not sign in before");
      revokeActor(plain.dir, plain.owner, plain.parent.actor);
      const orphan = await signIn(grandOf(plain));
      await inner("L4", 8, [
        ["control: the helper signs in while the whole chain is there", () => admitted(before)],
        ["the admin agent's starter is gone: the helper signs in and connects", () => admitted(whole)],
        ["it reads and posts as before", () => { holds(whole, "read", "chan.a"); holds(whole, "post", "chan.b"); }],
        ["with removals: the helper signs in without what was taken from the starter that is gone", () => { admitted(withheld); lacks(withheld, "read", "chan.a"); }],
        ["with removals: and without what was taken from the admin agent, and keeps the rest", () => { lacks(withheld, "post", "chan.b"); holds(withheld, "read", "chan.b"); holds(withheld, "post", "chan.a"); }],
        ["the admin agent itself is refused at its next sign-in: its own starter is gone", () => refused(lead)],
        ["until then it still starts a helper", () => must(started.ok, started.ok ? "" : started.error.message)],
        ["no admin on the way: a helper whose chain lost its person is refused", () => refused(orphan)],
      ]);
    } },
    { id: "L5", label: "the person's grant is written again at the same lifecycle and narrower: an agent and its helper with a channel outside it are refused at the exchange, and at the connect gate with the bearer they got before; an agent and its helper within it pass both; plugin channels off and on", run: async () => {
      const t = tree(r), general = { allowSubscribe: ["general"], allowPublish: ["general"] };
      const lead = attested(t.dir, t.space, t.parent, `f${t.child.actor}`, { scope: ["spawn", "run"], ...general });
      const led = attested(t.dir, t.space, lead.row, `s${t.child.actor}`, { scope: ["run"], ...general });
      const agents: Array<[string, Linked, boolean]> = [["the agent with a channel outside the new grant", childOf(t), false], ["its helper", grandOf(t), false],
        ["the agent within the new grant", linked(t, lead), true], ["the helper of the agent within it", linked(t, led), true]];
      const exchangeRefusal = async (f: Linked, plugins: boolean) => { const got = await ask(f, plugins); return got.ok ? undefined : got.error; };
      const connectRefusal = async (f: Linked, plugins: boolean, got: Issued) => {
        if (!got.ok) throw new Error(`fixture: no bearer was issued before the change: ${scopeOf(got)}`);
        const connected = await attempt(() => ledgerAuthorizeConnect(f.dir, NO_AGENT_LINKS, async () => ({ enabled: plugins }))(got.token));
        return connected.ok ? undefined : connected.error.message;
      };
      const issued: Array<{ who: string; f: Linked; fits: boolean; plugins: boolean; bearer: Issued }> = [];
      for (const plugins of [false, true]) for (const [who, f, fits] of agents) {
        const bearer = await ask(f, plugins), refusal = await connectRefusal(f, plugins, bearer);
        precondition(refusal === undefined, `the connect gate did not admit ${who} before the change: ${refusal}`);
        issued.push({ who: `plugin channels ${plugins ? "on" : "off"}: ${who}`, f, fits, plugins, bearer });
      }
      const narrowed = grantActor(t.dir, { owner: t.owner, actor: t.parent.actor, lifecycleUid: t.parent.lifecycleUid, scope: PARENT_SCOPE, ...general });
      precondition(narrowed.lifecycleUid === t.parent.lifecycleUid, "the person's grant got another lifecycle");
      const answers = (refusal: string | undefined, fits: boolean): void => fits ? must(refusal === undefined, `refused: ${refusal}`)
        : must(refusal?.includes("exceeds its spawner's CURRENT grant") === true, refusal === undefined ? "it was admitted" : `refused for another reason: ${refusal}`);
      await inner("L5", 16, issued.flatMap(({ who, f, fits, plugins, bearer }): Array<[string, () => Promise<void>]> => [
        [`${who}: the exchange ${fits ? "issues" : "refuses"}`, async () => answers(await exchangeRefusal(f, plugins), fits)],
        [`${who}: the connect gate ${fits ? "admits" : "refuses"} the bearer issued before`, async () => answers(await connectRefusal(f, plugins, bearer), fits)],
      ]));
    } },
  ];
}
