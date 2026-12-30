import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { acquireLock, contractDigest, EpEnvelopeError, eventChannel, mintGeneration, mintLifecycleUid, writeSecretFileAtomic, type IssuedCaller } from "@cotal-ai/core";
import { currentDisplayLabelGrant } from "../src/display-label-authority.js";
import {
  actorLedgerDir, assertWithinRunDelegation, confirmGrantOccurrence, exchangeScope, findManagedActor, grantActor, grantOccurrenceConfirmed,
  InteractiveGrantNotWidened, ledgerRowFilename, revokeActor, revokeManagedActor, StoredGrantChanged, widenInteractiveGrant, withManagedGrantTransaction, type ActorRow,
} from "../src/ledger.js";
import { captureManagedParent } from "../src/managed-parent-edge.js";
import { captureGrantOccurrence, clearGrantOccurrence, recordGrantOccurrence } from "../src/managed-parent-admission.js";

/** A person's grant that only gets wider keeps its occurrence, and with it the tag right of the agents that person started. */
export async function checkWidenInteractiveGrant(space: string, dir: string, check: (label: string, passed: boolean) => void): Promise<void> {
  const owner = `u_${"w".repeat(26)}`;
  let names = 0;
  const rights = { scope: ["spawn", "run", "tags"], allowSubscribe: ["general"], allowPublish: ["general"] };
  const issued = (row: ActorRow): IssuedCaller => ({ owner, actor: row.actor, uid: row.lifecycleUid!, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) });
  const occurrence = (row: ActorRow) => captureGrantOccurrence(dir, issued(row))?.grantOccurrence;
  const file = (row: ActorRow) => join(actorLedgerDir(dir), ledgerRowFilename(owner, row.actor));
  const record = (row: ActorRow) => join(dir, "parent-evidence", `grant.${contractDigest([owner, row.actor]).slice(7)}.json`);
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
    // As every writer does it: a new file. An overwrite in the same clock tick would keep the old file's identity.
    writeSecretFileAtomic(file(parent), JSON.stringify({ ...stored, scope: withRole }));
    check("widen: a wider row whose occurrence was not written yet confirms none, and the agent's tag right ends",
      occurrence(parent) === undefined && !mayTag(agent));
    const wider = { ...parent, scope: withRole }, asked = grantOccurrenceConfirmed(dir, wider), answer = confirmGrantOccurrence(dir, wider);
    check("confirm: such a row is written again with a new occurrence, and the agent from before stays without the right",
      !asked && answer === "written" && grantOccurrenceConfirmed(dir, wider) && !mayTag(agent) && mayTag(start(wider)));
  }

  {
    const parent = person(), agent = start(parent), kept = occurrence(parent), bytes = readFileSync(file(parent), "utf8"), stored = readFileSync(record(parent), "utf8");
    const untouched = () => readFileSync(file(parent), "utf8") === bytes && kept !== undefined && occurrence(parent) === kept && mayTag(agent);
    check("confirm: a confirmed grant is left as it is", grantOccurrenceConfirmed(dir, parent) && confirmGrantOccurrence(dir, parent) === "confirmed" && untouched());
    check("confirm: another lifecycle than the stored one is not confirmed, and its grant is refused as changed", !grantOccurrenceConfirmed(dir, { ...parent, lifecycleUid: mintLifecycleUid() }) &&
      !grantOccurrenceConfirmed(dir, { ...parent, lifecycleUid: undefined }) &&
      thrown(() => confirmGrantOccurrence(dir, { ...parent, lifecycleUid: mintLifecycleUid() })) instanceof StoredGrantChanged && untouched());
    const faults = () => [() => grantOccurrenceConfirmed(dir, parent), () => confirmGrantOccurrence(dir, parent),
      () => widenInteractiveGrant(dir, next(parent, { scope: withRole }), parent)].map(thrown);
    const noAnswer = (errors: unknown[]) => errors.length === 3 && errors.every(error => error instanceof Error && !/not-a-record/.test(error.message) &&
      !(error instanceof InteractiveGrantNotWidened) && !(error instanceof StoredGrantChanged)) && readFileSync(file(parent), "utf8") === bytes;
    rmSync(record(parent));
    mkdirSync(record(parent));
    const unreadable = noAnswer(faults());
    rmdirSync(record(parent));
    writeFileSync(record(parent), "{ not-a-record", { mode: 0o600 });
    const malformed = noAnswer(faults());
    writeFileSync(record(parent), stored, { mode: 0o600 });
    check("confirm: an occurrence record that can't be read is not a missing one: nothing is written, and the agent holds the right when it is back",
      unreadable && malformed && untouched());
  }
  for (const [what, lose] of [
    ["without a record", (row: ActorRow) => clearGrantOccurrence(dir, owner, row.actor)],
    ["whose record names a file that is gone, as after a moved folder", (row: ActorRow) =>
      writeFileSync(record(row), JSON.stringify({ ...JSON.parse(readFileSync(record(row), "utf8")), file: `${file(row)}.gone` }), { mode: 0o600 })],
  ] as const) {
    const parent = person(), agent = start(parent), first = occurrence(parent);
    lose(parent);
    const asked = grantOccurrenceConfirmed(dir, parent), answer = confirmGrantOccurrence(dir, parent);
    const { ver: _ver, ...row } = JSON.parse(readFileSync(file(parent), "utf8")) as ActorRow & { ver: number };
    check(`confirm: a grant ${what} is written again, unchanged and with a new occurrence`, !asked && answer === "written" &&
      isDeepStrictEqual(next(row, {}), next(parent, {})) && occurrence(row) !== undefined && occurrence(row) !== first);
    check(`confirm: after a grant ${what}, only agents started from now on hold the tag right`, !mayTag(agent) && mayTag(start(row)));
  }
  {
    const parent = person(), changed = grantActor(dir, next(parent, { allowPublish: [] }), parent), bytes = readFileSync(file(parent), "utf8");
    clearGrantOccurrence(dir, owner, parent.actor);
    check("confirm: a grant changed in between is refused as changed and stays as it is",
      thrown(() => confirmGrantOccurrence(dir, parent)) instanceof StoredGrantChanged && readFileSync(file(parent), "utf8") === bytes && occurrence(changed) === undefined);
    revokeActor(dir, owner, changed.actor);
    check("confirm: a revoked grant is not written again", thrown(() => confirmGrantOccurrence(dir, changed)) instanceof StoredGrantChanged &&
      thrown(() => readFileSync(file(parent))) !== undefined);
  }
  {
    const parent = person(), agent = start(parent), blocked = [parent, agent].map(record);
    for (const path of blocked) { rmSync(path); mkdirSync(path); }
    const unremovable = blocked.every(path => thrown(() => rmSync(path, { force: true })) !== undefined);
    const cut = thrown(() => grantActor(dir, next(parent, { scope: ["run"] }), parent));
    check("cut: an occurrence record that can't be removed holds up no cut of a person's grant", unremovable && cut === undefined &&
      isDeepStrictEqual(JSON.parse(readFileSync(file(parent), "utf8")).scope, ["run"]) && occurrence(parent) === undefined);
    const revoked = [() => revokeManagedActor(dir, owner, agent.actor), () => revokeActor(dir, owner, parent.actor)].map(thrown);
    check("cut: nor a revoke of the grant or of an agent", revoked.every(error => error === undefined) &&
      findManagedActor(dir, owner, agent.actor) === undefined && thrown(() => readFileSync(file(parent))) !== undefined);
    const starter = person(), child = `agent${names + 1}`;
    blocked.push(record({ ...starter, actor: child }));
    mkdirSync(blocked[2]!);
    check("cut control: a start that can't get its own record still stops with nothing written",
      thrown(() => start(starter)) !== undefined && names === Number(child.slice(5)) && findManagedActor(dir, owner, child) === undefined);
    for (const path of blocked) rmdirSync(path);
  }
  {
    const parent = person(), agent = start(parent), stored = captureGrantOccurrence(dir, issued(parent))!, wider = { ...parent, scope: withRole };
    const child = fork(fileURLToPath(new URL("./_confirm-grant-occurrence.child.ts", import.meta.url)), [dir]), ended = once(child, "exit");
    try {
      await once(child, "message");
      const lock = acquireLock(join(dir, "managed-grant.lock"));
      let asked: unknown, answered: Promise<unknown[]> | undefined;
      try {
        writeFileSync(file(parent), JSON.stringify({ ...JSON.parse(readFileSync(file(parent), "utf8")), scope: withRole }));
        child.send(wider);
        [asked] = await once(child, "message");
        answered = once(child, "message");
        await delay(300);
        recordGrantOccurrence(dir, stored, file(parent));
      } finally { lock.release(); }
      const [answer] = await answered ?? [];
      check("confirm: another process between the two writes of a wider grant is waited for, and the grant keeps its occurrence",
        asked === false && answer === "confirmed" && occurrence(parent) === stored.grantOccurrence && mayTag(agent));
    } finally {
      if (child.exitCode === null) child.kill();
      await ended;
    }
  }
}
