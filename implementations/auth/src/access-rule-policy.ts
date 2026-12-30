import { randomBytes } from "node:crypto";
import { EpEnvelopeError } from "@cotal-ai/core";
import { assertLiteralReadTarget, type PersonReadForbid } from "./access-rule-record.js";
import { isTagPolicyRevision } from "./channel-tag-input.js";
import { logTime } from "./channel-tag-log-broker.js";
import { commitPersonReadForbid, MAX_REVISION_DIGITS, personReadForbidden, policyOf, removePersonReadForbid, type Built } from "./channel-tag-policy-head.js";
import { readPolicy, writePolicyHead, type PolicyHeadStore } from "./policy-head-write.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { serializedFor } from "./serialized.js";

type HandoffState = { readers: number; epoch: number; writing: boolean };

const unavailable = () => new EpEnvelopeError("unavailable", "access policy authority could not prove a committed snapshot");
const moved = () => new EpEnvelopeError("unavailable", "access policy changed during the response check");

/** Use one policy instance for writes and releases on the authority plane. Preparing a response may wait;
 *  the final check and handoff may not. A matching write invalidates checks already in flight in this instance. */
export function accessRulePolicy(store: PolicyHeadStore, assertServing: () => void) {
  const { account, space, incarnation } = store.log.placement;
  const documents = store.policy.placement;
  if (documents.account !== account || documents.space !== space || documents.incarnation !== incarnation) throw unavailable();
  const writes = new Map<string, Promise<unknown>>();
  const handoffs = new Map<string, HandoffState>();
  const keyOf = (person: string, channel: string) => {
    assertLiteralReadTarget(person, channel);
    return JSON.stringify([person, channel]);
  };
  const stateFor = (key: string) => {
    const current = handoffs.get(key);
    if (current) return current;
    const state: HandoffState = { readers: 0, epoch: 0, writing: false };
    handoffs.set(key, state);
    return state;
  };
  const cleanup = (key: string, state: HandoffState) => {
    if (state.readers === 0 && !state.writing) handoffs.delete(key);
  };

  function currentTime(): number {
    assertServing();
    try { return logTime(store.log); } catch { throw unavailable(); }
  }

  async function checkCurrent<T>(person: string, channel: string, release: (revision: string) => T): Promise<T> {
    const key = keyOf(person, channel), state = stateFor(key), epoch = state.epoch;
    state.readers++;
    try {
      if (state.writing) throw moved();
      assertServing();
      const snapshot = await readPolicy(store).catch(() => { throw unavailable(); });
      if (snapshot.status !== "read") throw unavailable();
      if (state.epoch !== epoch) throw moved();
      let revision: string, forbidden: boolean;
      try {
        revision = policyOf(snapshot.head).revision;
        forbidden = personReadForbidden(snapshot.head, person, channel);
      } catch { throw unavailable(); }
      currentTime();
      let proved: boolean;
      try { proved = store.log.proofs.witness.check(snapshot.points, store.log.epoch); }
      catch { throw unavailable(); }
      if (!proved) throw unavailable();
      if (forbidden) throw new EpEnvelopeError("permission-denied", "channel read withdrawn");
      return release(revision);
    } finally {
      state.readers--;
      cleanup(key, state);
    }
  }

  async function commit(build: (head: RegistrationHead, at: number) => Built, expectedRevision: string): Promise<string> {
    currentTime();
    const result = await writePolicyHead(store, {
      reads: () => [],
      build: head => build(head, currentTime()),
      admitted: () => {
        try { currentTime(); return true; } catch { return false; }
      },
    });
    if (result.status === "unobserved") throw unavailable();
    if (result.status === "unknown") throw new EpEnvelopeError("unavailable", "access policy commit outcome is unknown", undefined, "unknown");
    if (result.status === "landed") {
      try { currentTime(); }
      catch { throw new EpEnvelopeError("unavailable", "access policy committed but authority continuity could not be proved", undefined, "unknown"); }
      return policyOf(result.head).revision;
    }
    currentTime();
    if (result.status === "unchanged") return expectedRevision;
    if (result.status === "restart" || result.status === "moved") throw new EpEnvelopeError("conflict", "the access policy revision changed");
    if (result.status === "full") throw new EpEnvelopeError("resource-exhausted", "the space has no room for another rule");
    throw unavailable();
  }

  async function change(target: string, channel: string, expectedRevision: string, action: "set" | "remove"): Promise<string> {
    const key = keyOf(target, channel);
    if (!isTagPolicyRevision(expectedRevision) || expectedRevision.length > MAX_REVISION_DIGITS)
      throw new EpEnvelopeError("bad-request", "invalid access policy revision");
    return serializedFor(writes, key, async () => {
      const state = stateFor(key);
      state.writing = true;
      state.epoch++;
      try {
        if (action === "remove") return await commit((head, at) => removePersonReadForbid(head, target, channel, expectedRevision, at), expectedRevision);
        const id = randomBytes(16).toString("hex");
        return await commit((head, at) => {
          const rule: PersonReadForbid = { v: 1, id, who: { kind: "person", id: target }, action: "read",
            which: { kind: "channel", id: channel }, effect: "may-not", createdAt: at };
          return commitPersonReadForbid(head, rule, expectedRevision);
        }, expectedRevision);
      } finally { state.writing = false; cleanup(key, state); }
    });
  }

  return {
    check: (person: string, channel: string) => checkCurrent(person, channel, revision => revision),
    withdraw: (person: string, channel: string, revision: string) => change(person, channel, revision, "set"),
    remove: (person: string, channel: string, revision: string) => change(person, channel, revision, "remove"),
    async release(person: string, channel: string, verify: () => Promise<void>, send: () => Promise<void>): Promise<void> {
      assertLiteralReadTarget(person, channel);
      await verify();
      return checkCurrent(person, channel, () => send());
    },
  };
}
