import { issuanceFenceRead, membershipBeforeBranch, releaseCheck } from "./cut-fence-reads.js";
import { findActorUnified, findManagedActor } from "./ledger.js";
import type { LifecycleRegistry } from "./lifecycle-registry.js";
import { readPolicy, type PolicyHeadStore } from "./policy-head-write.js";
import { IssuanceFenced, NotAMember, StartersUnknown, type ReleasePolicy, type ReleaseSubject } from "./release-policy.js";
import { recordedStartChain } from "./spawner-chain.js";

type Options = { store: PolicyHeadStore; registry: LifecycleRegistry; dir: string };

function fenced(reason: string, cause?: unknown): never {
  const detail = cause === undefined ? "" : `: ${cause instanceof Error ? cause.message : String(cause)}`;
  console.error(`auth-service: issuance policy fenced: ${reason}${detail}`);
  throw new IssuanceFenced();
}

function managedRow(dir: string, subject: Extract<ReleaseSubject, { kind: "agent" }>) {
  let row: ReturnType<typeof findManagedActor>;
  try { row = findManagedActor(dir, subject.owner, subject.actor); }
  catch (error) { return fenced(`managed row unreadable for ${subject.owner}.${subject.actor}`, error); }
  if (!row || row.lifecycleUid !== subject.lifecycleUid || row.agentUid !== undefined) return fenced("managed binding unproved");
  return row;
}

function fenceSubject(dir: string, subject: ReleaseSubject): Parameters<typeof issuanceFenceRead>[2] {
  switch (subject.kind) {
    case "person": return { kind: "person", person: subject.owner };
    case "chat-session": return { kind: "chat-session", row: { owner: subject.owner } };
    case "agent": {
      const row = managedRow(dir, subject);
      return { kind: "unlinked-agent", owner: row.owner, lifecycle: subject.lifecycleUid, chain: row.startChain };
    }
    case "new-agent": {
      try {
        const chain = recordedStartChain(subject.parent, (owner, actor) => findActorUnified(dir, owner, actor));
        return { kind: "unlinked-agent", owner: subject.owner, chain };
      } catch (error) { return fenced(`starter row unreadable for owner ${subject.owner}`, error); }
    }
  }
}

/** Private adapter used only when a caller is explicitly given the policy store for its space. */
export function policyRelease({ store, registry, dir }: Options): ReleasePolicy {
  async function check(subject: ReleaseSubject): Promise<void> {
    if (store.log.placement.space !== registry.space || store.policy.placement.space !== registry.space
      || store.log.placement.account !== store.policy.placement.account || store.log.placement.incarnation !== store.policy.placement.incarnation) {
      return fenced("policy placement mismatch");
    }
    const snapshot = await readPolicy(store).catch(error => fenced("policy head unreadable", error));
    if (snapshot.status !== "read") return fenced("policy head unavailable");
    // The managed-row lookup is keyed by this owner and cannot return a row for another principal.
    const membership = membershipBeforeBranch(snapshot.head, { kind: "person", person: subject.owner });
    if (membership.answer === "refused") {
      if (membership.why === "unusable-record" || membership.why === "malformed-key") return fenced(`membership ${membership.why}`);
      console.error(`auth-service: issuance policy refused: ${membership.why}`);
      throw new NotAMember(subject.kind);
    }
    const target = fenceSubject(dir, subject);
    let result: ReturnType<typeof issuanceFenceRead>;
    try { result = issuanceFenceRead(snapshot, snapshot.documents, target); }
    catch (error) { return fenced("policy fence unreadable", error); }
    if (result.answer === "refused") {
      console.error(`auth-service: issuance policy refused: ${result.why}`);
      throw new StartersUnknown();
    }
    if (result.answer === "fenced") return fenced(`${result.why}; intents=${result.intents.join(",")} records=${result.records.join(",")} ends=${result.ends.join(",")}`);
    if (!releaseCheck(result, snapshot)) return fenced("policy position unproved");
  }
  return { admit: check, release: check };
}
