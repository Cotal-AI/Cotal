import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { contractDigest, EpEnvelopeError, eventChannel, mintGeneration, mintLifecycleUid, type IssuedCaller } from "@cotal-ai/core";
import { currentDisplayLabelGrant } from "../src/display-label-authority.js";
import {
  actorLedgerDir, assertWithinRunDelegation, exchangeScope, findManagedActor, grantActor, InteractiveGrantNotWidened, ledgerRowFilename, revokeActor,
  StoredGrantChanged, widenInteractiveGrant, withManagedGrantTransaction, type ActorRow,
} from "../src/ledger.js";
import { captureManagedParent } from "../src/managed-parent-edge.js";
import { captureGrantOccurrence, clearGrantOccurrence } from "../src/managed-parent-admission.js";

/** A person's grant that only gets wider keeps its occurrence, and with it the tag right of the agents that person started. */
export function checkWidenInteractiveGrant(space: string, dir: string, check: (label: string, passed: boolean) => void): void {
  const owner = `u_${"w".repeat(26)}`;
  let names = 0;
  const rights = { scope: ["spawn", "run", "tags"], allowSubscribe: ["general"], allowPublish: ["general"] };
  const issued = (row: ActorRow): IssuedCaller => ({ owner, actor: row.actor, uid: row.lifecycleUid!, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) });
  const occurrence = (row: ActorRow) => captureGrantOccurrence(dir, issued(row))?.grantOccurrence;
  const file = (row: ActorRow) => join(actorLedgerDir(dir), ledgerRowFilename(owner, row.actor));
  const person = (over: Partial<ActorRow> = {}) => grantActor(dir, { owner, actor: `person${++names}`, label: "Person", ...rights, ...over });
  const next = ({ grantedAt: _grantedAt, ...row }: ActorRow, change: Partial<ActorRow>) => ({ ...row, ...change });
  const start = (parent: ActorRow, run = false): ActorRow => {
    const caller = issued(parent), grantOccurrence = occurrence(parent)!;
    const child = { owner, actor: `agent${++names}`, lifecycleUid: mintLifecycleUid(), ...rights, scope: ["tags"], parent: `${owner}.${parent.actor}`,
      tokenHash: "a".repeat(64), custody: { kind: "remote-manager" as const, instanceId: "a".repeat(26) } };
    const proof = { caller, grantOccurrence, occurrence: run
      ? { kind: "run-admission" as const, runId: `run${names}`, admissionDigest: contractDigest({ run: names }) }
      : { kind: "issued-spawn" as const, subject: `spawn.${names}` } };
    return withManagedGrantTransaction(dir, tx => {
      const edge = captureManagedParent(tx.read, space, child, proof, false, assertWithinRunDelegation, dir);
      if (!edge) throw new Error("the fixture agent has no recorded parent link");
      return tx.grantManaged(child, false, edge);
    });
  };
  const mayTag = (agent: ActorRow, channel = "general"): boolean => {
    try { return currentDisplayLabelGrant(space, dir, issued(agent), false)?.canRead(channel) === true; }
    catch (error) {
      if (error instanceof EpEnvelopeError && error.code === "permission-denied") return false;
      throw error;
    }
  };
  const thrown = (act: () => unknown): unknown => { try { act(); return undefined; } catch (error) { return error; } };
  const withRole = [...rights.scope, "role:reviewer"];

  {
    const parent = person(), agent = start(parent), run = start(parent, true), kept = occurrence(parent);
    const before = [findManagedActor(dir, owner, agent.actor), findManagedActor(dir, owner, run.actor)];
    check("widen: the agents may edit tags before the change", mayTag(agent) && mayTag(run));
    const wider = widenInteractiveGrant(dir, next(parent, { scope: withRole, allowSubscribe: [">"], allowPublish: ["general", "other"] }), parent);
    check("widen: a new role and more channels are stored", isDeepStrictEqual(wider.scope, withRole) && isDeepStrictEqual(wider.allowSubscribe, [">"]) &&
      isDeepStrictEqual(JSON.parse(readFileSync(file(parent), "utf8")).allowPublish, ["general", "other"]));
    check("widen: the grant keeps its occurrence", kept !== undefined && occurrence(parent) === kept);
    check("widen: a running agent still may edit tags", mayTag(agent));
    check("widen: an agent of a workflow admitted before the change still may edit tags", mayTag(run));
    check("widen: a new sign-in of the agents still carries the tag right",
      [agent, run].every(row => isDeepStrictEqual(exchangeScope(dir, findManagedActor(dir, owner, row.actor)!, false), ["tags"])));
    check("widen: the agents get none of the new rights", !mayTag(agent, "other") && !mayTag(run, "other") &&
      isDeepStrictEqual([findManagedActor(dir, owner, agent.actor), findManagedActor(dir, owner, run.actor)], before));
    const relabeled = widenInteractiveGrant(dir, next(wider, { label: "New name" }), wider);
    check("widen: a new label alone keeps the occurrence", relabeled.label === "New name" && occurrence(parent) === kept && mayTag(agent));
  }
  {
    const parent = person(), agent = start(parent), first = occurrence(parent);
    grantActor(dir, next(parent, { scope: withRole }), parent);
    check("widen control: the same wider grant through grantActor starts a new occurrence and ends the agent's tag right",
      occurrence(parent) !== undefined && occurrence(parent) !== first && !mayTag(agent));
  }
  {
    const parent = person(), agent = start(parent), first = occurrence(parent);
    const cut = grantActor(dir, next(parent, { scope: ["spawn", "tags"] }), parent), afterCut = occurrence(parent);
    widenInteractiveGrant(dir, next(cut, { scope: rights.scope }), cut);
    check("widen: after a cut, a wider grant does not bring an old agent's tag right back",
      afterCut !== first && occurrence(parent) === afterCut && !mayTag(agent));
    check("widen: an agent started after the cut may edit tags", mayTag(start(cut)));
  }
  {
    const root = person({ scope: withRole }), linked = person({ parent: `${owner}.${root.actor}` }), kept = occurrence(linked);
    const unlinkedStart = () => String(thrown(() => start(linked))).includes("no recorded parent link"), before = unlinkedStart();
    const error = thrown(() => widenInteractiveGrant(dir, next(linked, { scope: withRole }), linked));
    const stored = JSON.parse(readFileSync(file(linked), "utf8"));
    check("widen: a grant that names a parent gets wider with the same parent and keeps its occurrence", error === undefined &&
      isDeepStrictEqual(stored.scope, withRole) && stored.parent === linked.parent && kept !== undefined && occurrence(linked) === kept);
    check("widen: an agent of such a person has no recorded link, before and after", before && unlinkedStart());
  }

  const refusals: [string, Partial<ActorRow>, Partial<ActorRow>?][] = [
    ["one channel out and another one in", { allowSubscribe: ["other"] }],
    ["a post channel taken away", { allowPublish: [], allowSubscribe: [">"] }],
    ["a scope word taken away, with admin added", { scope: ["spawn", "tags", "admin"] }],
    ["another role", { scope: withRole, role: "writer" }, { role: "reviewer" }],
    ["the role taken away", { role: undefined }, { role: "reviewer" }],
    ["another person's agent events only by pattern", { allowSubscribe: [">"] }, { allowSubscribe: ["general", eventChannel({ owner: `u_${"x".repeat(26)}`, actor: "agent" })] }],
    ["the tool detail restriction added", { eventPayloads: false }],
    ["the tool detail restriction dropped", { eventPayloads: undefined }, { eventPayloads: false }],
    ["another lifecycle", { lifecycleUid: mintLifecycleUid() }],
    ["a parent added", { scope: withRole, parent: `${owner}.other` }],
    ["another parent", { scope: withRole, parent: `${owner}.another` }, { parent: `${owner}.other` }],
    ["the parent taken away", { scope: withRole, parent: undefined }, { parent: `${owner}.other` }],
    ["a field it does not know", { scope: withRole, extra: true } as Partial<ActorRow>],
  ];
  for (const [what, change, first] of refusals) {
    const parent = person(first), kept = occurrence(parent), bytes = readFileSync(file(parent), "utf8");
    const error = thrown(() => widenInteractiveGrant(dir, next(parent, change), parent));
    check(`widen: refused with nothing written: ${what}`, error instanceof InteractiveGrantNotWidened &&
      readFileSync(file(parent), "utf8") === bytes && kept !== undefined && occurrence(parent) === kept);
  }
  {
    const parent = person(), bytes = readFileSync(file(parent), "utf8");
    clearGrantOccurrence(dir, owner, parent.actor);
    const error = thrown(() => widenInteractiveGrant(dir, next(parent, { scope: withRole }), parent));
    check("widen: refused with nothing written when the stored grant's occurrence is not confirmed",
      error instanceof InteractiveGrantNotWidened && readFileSync(file(parent), "utf8") === bytes && occurrence(parent) === undefined);
  }
  {
    const parent = person(), changed = grantActor(dir, next(parent, { allowPublish: [] }), parent), bytes = readFileSync(file(parent), "utf8");
    const wider = next(parent, { scope: withRole });
    check("widen: a grant changed in between is refused as changed and stays as it is",
      thrown(() => widenInteractiveGrant(dir, wider, parent)) instanceof StoredGrantChanged && readFileSync(file(parent), "utf8") === bytes);
    check("widen: a call without the grant it read is refused as changed",
      thrown(() => widenInteractiveGrant(dir, wider, undefined as never)) instanceof StoredGrantChanged && readFileSync(file(parent), "utf8") === bytes);
    revokeActor(dir, owner, changed.actor);
    check("widen: a revoked grant is not written again", thrown(() => widenInteractiveGrant(dir, wider, changed)) instanceof StoredGrantChanged &&
      thrown(() => readFileSync(file(parent))) !== undefined);
  }
  {
    const parent = person(), agent = start(parent), stored = JSON.parse(readFileSync(file(parent), "utf8"));
    writeFileSync(file(parent), JSON.stringify({ ...stored, scope: withRole }));
    check("widen: a wider row whose occurrence was not written yet confirms none, and the agent's tag right ends",
      occurrence(parent) === undefined && !mayTag(agent));
  }
}
