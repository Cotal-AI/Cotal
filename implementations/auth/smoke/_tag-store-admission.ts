// Fixture for the write admission cells. It is the proposed surface of ../src/tag-store-admission.ts,
// loaded through a variable specifier so a missing module fails each cell, not the typecheck.
import assert from "node:assert/strict";

export const alice = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
export const bob = "u_bbbbbbbbbbbbbbbbbbbbbbbbbb";
export const carol = "u_cccccccccccccccccccccccccc";
export const red = "ag_aaaaaaaaaaaaaaaaaaaaaaaaaa";
export const blue = "ag_bbbbbbbbbbbbbbbbbbbbbbbbbb";
export const gone = "ag_dddddddddddddddddddddddddd";
export const unlinked = "ag_eeeeeeeeeeeeeeeeeeeeeeeeee";
export const T = 7000;

export type Caller = { kind: "person"; key: string } | { kind: "agent"; agentUid: string };
export type Row = { v: 1; object: { kind: string; id: unknown }; tag: string; writerOwner: string;
  addedBy: { kind: "person"; id: string } | { kind: "agent"; agentUid: string }; addedAt: number };
export type Store = { version: number; auditSeq: number; assignments: Row[] };
export type Blocker = { id: string; delegation: boolean; readable: boolean };
export type World = {
  members: Record<string, "active" | "ended">;
  spaceOwners: string[];
  agents: Record<string, { owner: string; state: "active" | "revoked"; linked: boolean }>;
  endpoints: [string, string][];
  channels: string[];
  holdsTags: (caller: Caller) => boolean;
  settings: { values: Record<string, string[]>; oneValue: string[] };
  rulesReading: (object: Row["object"], tag: string, owner: string) => Blocker[];
};
export type Reply = { v?: 1; ok: false; error: { code: string; message: string; outcome: "not-executed"; details: { kind: string; clause?: string; ruleId?: string }[] } };
export type Outcome =
  | { status: "stored"; store: Store; entries: { seq: number; op: string }[] }
  | { status: "unchanged" }
  | { status: "refused"; reply: Reply };
export type Request = { op: "add" | "remove" | "set"; object: Row["object"]; tag: string; caller: Caller; owner?: string; at?: number };
type Admission = { admitTagWrite(store: Store, request: Request, world: World): Outcome };

export const person = (key: string): Caller => ({ kind: "person", key });
export const agent = (agentUid: string): Caller => ({ kind: "agent", agentUid });
export const chan = (id: string) => ({ kind: "channel", id });
export const ofAgent = (id: string) => ({ kind: "agent", id });
export const ofPerson = (id: string) => ({ kind: "person", id });
export const ofEndpoint = (name: string, owner: string) => ({ kind: "endpoint", id: [name, owner] });
export const row = (object: Row["object"], tag: string, owner: string, by: Caller, addedAt = 1000): Row => ({
  v: 1, object, tag, writerOwner: owner,
  addedBy: by.kind === "person" ? { kind: "person", id: by.key } : { kind: "agent", agentUid: by.agentUid }, addedAt,
});

export function world(patch: Partial<World> = {}): World {
  return {
    members: { [alice]: "active", [bob]: "active", [carol]: "ended" },
    spaceOwners: [alice],
    agents: {
      [red]: { owner: bob, state: "active", linked: true }, [blue]: { owner: alice, state: "active", linked: true },
      [gone]: { owner: bob, state: "revoked", linked: true }, [unlinked]: { owner: bob, state: "active", linked: false },
    },
    endpoints: [["linear", bob]],
    channels: ["build"],
    holdsTags: () => true,
    settings: { values: {}, oneValue: [] },
    rulesReading: () => [],
    ...patch,
  };
}

export const empty = (): Store => ({ version: 0, auditSeq: 0, assignments: [] });
export const storeOf = (...assignments: Row[]): Store => ({ version: assignments.length, auditSeq: assignments.length, assignments });
export const snapshot = (store: Store): string => JSON.stringify(store);

const admissionModule = "../src/tag-store-admission.js";

export async function admission(): Promise<Admission> {
  return await import(admissionModule) as Admission;
}

export async function admit(store: Store, request: Request, w: World = world()): Promise<Outcome> {
  const before = snapshot(store);
  Object.freeze(store.assignments);
  const outcome = (await admission()).admitTagWrite(store, request, w);
  assert.equal(snapshot(store), before, "admission must not mutate the store it was given");
  return outcome;
}

export function refusedWith(outcome: Outcome, clauses: string[]): Reply["error"] {
  assert.equal(outcome.status, "refused", `expected a refusal, got ${outcome.status}`);
  if (outcome.status !== "refused") throw new Error("unreachable");
  const { reply } = outcome;
  assert.equal(reply.ok, false);
  assert.equal(reply.error.outcome, "not-executed");
  assert.match(reply.error.message, /nothing (was )?stored/i, "the message says nothing was stored");
  const found = reply.error.details.filter(d => d.kind === "ai.cotal.access.refused").map(d => d.clause).sort();
  assert.deepEqual(found, [...clauses].sort(), "one refused entry per subsection that refused the write");
  return reply.error;
}

export async function refusedAndUnchanged(store: Store, request: Request, clauses: string[], w: World = world()) {
  const before = snapshot(store);
  const error = refusedWith(await admit(store, request, w), clauses);
  assert.equal(snapshot(store), before, "records, version and audit sequence are unchanged after the refusal");
  return error;
}

export function stored(outcome: Outcome) {
  assert.equal(outcome.status, "stored", `expected a stored write, got ${outcome.status}`);
  if (outcome.status !== "stored") throw new Error("unreachable");
  return outcome;
}
