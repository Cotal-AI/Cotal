import { setTimeout as wait } from "node:timers/promises";
import { isPrincipalOwnerToken, parseAgentStartChain, type ReadRules } from "@cotal-ai/core";
import { isPersonId } from "./channel-tag-store.js";
import { readChatSessionRow } from "./chat-session-row.js";
import { membershipBeforeBranch, namesFenceSubject } from "./cut-fence-reads.js";
import { findActorUnified } from "./ledger.js";
import type { LifecycleRegistry } from "./lifecycle-registry.js";
import { openRecord, readPolicyChangeDocument, type PolicyChangeDocument, type PolicyEntity } from "./policy-change-document.js";
import { policyUnchanged, readPolicy, type PolicyHeadStore, type PolicyRead } from "./policy-head-write.js";

type Reading = Extract<PolicyRead, { status: "read" }>;
type Reader = Parameters<ReadRules["decide"]>[0];

function readOpenChanges(read: Reading): PolicyChangeDocument[] {
  return Object.entries(read.head.cut?.changes ?? {}).flatMap(([key, entry]) => {
    if (!entry.open) return [];
    const changeId = key.slice("policychange.".length);
    const result = readPolicyChangeDocument(read.documents, entry.document, { space: read.head.space, incarnation: read.position.incarnation,
      changeId, kind: entry.kind, revision: entry.revision });
    if (result.status !== "read" || result.document.kind === "end-membership" && result.document.keys[0]?.person !== entry.person)
      throw new Error(`change ${changeId} unreadable`);
    return [result.document];
  });
}

function unresolvedFor(dir: string, reader: Reader, unresolved: readonly PolicyEntity[]): boolean {
  if (!unresolved.length) return false;
  if (unresolved.some(name => namesFenceSubject(name, undefined, reader.owner, []))) return true;
  const row = findActorUnified(dir, reader.owner, reader.actor);
  if (row === undefined) {
    const chat = readChatSessionRow(dir, reader.owner, reader.actor);
    if (chat?.row.lifecycleUid !== reader.lifecycleUid) throw new Error("reader binding unproved");
    return false;
  }
  if (row.lifecycleUid !== reader.lifecycleUid) throw new Error("reader binding unproved");
  if (row.kind === "interactive") return false;
  const chain = parseAgentStartChain(row.startChain, row.agentUid);
  const who = row.agentUid === undefined ? undefined : { kind: "agent" as const, id: row.agentUid };
  return unresolved.some(name => namesFenceSubject(name, who, reader.owner, chain));
}

function decideRead(dir: string, read: Reading, reader: Reader): Awaited<ReturnType<ReadRules["decide"]>> {
  const changes = readOpenChanges(read);
  const membership = membershipBeforeBranch(read.head, { kind: "person", person: reader.owner });
  if (membership.answer === "refused") return membership.why === "ended" || membership.why === "unrecorded" ? "denied" : "undecided";
  const record = openRecord(changes, reader.lifecycleUid);
  if (record && ("status" in record || record.readSteps)) return "undecided";
  const unresolved = changes.flatMap(change => change.kind === "end-membership" ? change.unresolved : []);
  try { return unresolvedFor(dir, reader, unresolved) ? "undecided" : "by-list"; }
  catch { return "undecided"; }
}

/** A row with readSteps must not go live before its readers are decided. An ordinary rule change
 *  must never lose entries. Open intents do not change the answer: the bound starts at commit. */
export function policyReads({ store, registry, dir }: { store: PolicyHeadStore; registry: LifecycleRegistry; dir: string }): ReadRules {
  let retained: Reading | undefined, scheduled: Promise<Reading> | undefined, highest = 0;

  async function current(prior?: Reading): Promise<Reading> {
    if (store.log.placement.space !== registry.space || store.policy.placement.space !== registry.space
      || store.log.placement.account !== store.policy.placement.account || store.log.placement.incarnation !== store.policy.placement.incarnation)
      throw new Error("policy placement mismatch");
    const deadline = performance.now() + 1000;
    for (let attempt = 0; attempt < 3; attempt++) {
      const readFloor = highest;
      const read = prior ?? await readPolicy(store);
      if (read.status === "read") {
        if (!prior && read.position.sequence < readFloor) throw new Error("policy position went backwards");
        highest = Math.max(highest, read.position.sequence);
        const proofFloor = highest;
        const proof = await policyUnchanged(store, read);
        if (proof.sequence < proofFloor) throw new Error("policy position went backwards");
        highest = Math.max(highest, proof.sequence);
        if (proof.unchanged && read.position.sequence === highest) return read;
        if (read.position.sequence < highest) {
          prior = undefined;
          continue;
        }
      }
      const left = deadline - performance.now();
      if (attempt === 2 || left <= 0) break;
      await wait(Math.min(100, left));
    }
    throw new Error("policy position unavailable");
  }

  function reading(): Promise<Reading> {
    return scheduled ??= Promise.resolve().then(() => {
      scheduled = undefined; // Only callers that arrived before the request was sent may share it.
      return current(retained);
    });
  }

  return { async readAt(position) {
    if (store.log.placement.incarnation !== position.incarnation) return false;
    const read = await current();
    readOpenChanges(read);
    if (read.position.sequence < position.sequence) return false;
    if (read.position.sequence === highest) retained = read;
    return true;
  }, async decide(reader) {
    if (!isPersonId(reader.owner)) return isPrincipalOwnerToken(reader.owner, { allowLocal: true, allowPlatform: true }) ? "by-list" : "undecided";
    try {
      const read = await reading();
      const result = decideRead(dir, read, reader);
      if (result !== "undecided") {
        if (read.position.sequence === highest) retained = read;
        return result;
      }
      retained = undefined;
      const fresh = await current();
      const retried = decideRead(dir, fresh, reader);
      if (retried !== "undecided" && fresh.position.sequence === highest) retained = fresh;
      return retried;
    } catch (error) {
      retained = undefined;
      throw error;
    }
  } };
}
