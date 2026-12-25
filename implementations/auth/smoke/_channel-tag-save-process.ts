import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { decideChannelTagWrite } from "../src/channel-tag-decision.js";
import { enterChannelTagWrite, type EntryAuthority } from "../src/channel-tag-entry.js";
import type { RequestLogPoint } from "../src/channel-tag-log-proof.js";
import { openChannelTagPolicyStore, pinChannelTagSpace } from "../src/channel-tag-policy.js";
import { recoverChannelTagEntries } from "../src/channel-tag-store.js";
import { defaultEvidence, limitsFor, openConnection, operationId, person } from "./_channel-tag-decision-fixture.js";
import { effectFixtureEvidence, fact, grant, rule, worker } from "./channel-tag-decision-effects.js";
import { memberSchedule, native, type nativeProof } from "./channel-tag-decision-guarantee.js";
import { pathAuthority } from "./channel-tag-decision-staging.js";
import { RequestFixtureAuthority, type FixtureWitness } from "./_channel-tag-log-proof.js";

export type SaveProcessInput = { mode: "escaped" | "before-send" | "recover"; witnessFile: string; created: string;
  space: string; incarnation: string; account: string; servers: string; signingSeed: string; advanceAfterRecovery?: true;
  native: Awaited<ReturnType<typeof nativeProof>> };

export const neutralSave = {
  privateSave: true,
  rules: [rule("01", { tags: ["team:eng", "missing"] })],
  guarantee: (cut: Parameters<NonNullable<Parameters<typeof effectFixtureEvidence>[0]["guarantee"]>>[0]) => ({
    position: cut.snapshot.revision, native: [], service: null, window: null,
  }),
  // STAND-IN: stable independent authorities; this case requires no external controls.
  extraEvidence: { gate6: {
    generations: () => ({ authority: "a1", sources: "s1", effect: "e1" }), register: async () => true,
    acquire: async () => assert.fail("neutral selection has no controls"), inspect: () => assert.fail("neutral selection has no controls"),
    close: async () => true,
    pathGeneration: () => assert.fail("neutral selection has no paths"), retire: async () => assert.fail("neutral selection has no controls"),
    intents: async () => "absent" as const,
  } },
} as const;

// STAND-IN: the same bounded issuer material and ordered slot facts reach both processes.
export function processSaveScenario(proof: SaveProcessInput["native"]) {
  const profile = native("worker", worker);
  return {
    privateSave: true as const, rules: [rule("01")], grants: [grant("owner", fact(person))], profiles: [profile],
    schedules: [memberSchedule()], extraEvidence: { gate6: pathAuthority([], { profiles: [profile] }) },
    guarantee: (cut: Parameters<typeof neutralSave.guarantee>[0]) => ({ position: cut.snapshot.revision, native: [proof],
      window: { revision: "1", start: 0, end: 2, spent: 0, carry: 0, unresolved: false },
      service: { outstanding: [], windows: [{ at: 2, units: 1, spent: 0, reserved: 0 }], offline: [] } }),
  };
}

async function run(input: SaveProcessInput) {
  const { mode, witnessFile, account, signingSeed, advanceAfterRecovery, native, ...placement } = input;
  const authority = new RequestFixtureAuthority(limitsFor());
  const { witness } = authority;
  // STAND-IN: outside the publisher and JetStream; persist each pre-send intent before it escapes.
  witness.restore(JSON.parse(readFileSync(witnessFile, "utf8")) as ReturnType<FixtureWitness["snapshot"]>);
  const persist = () => {
    writeFileSync(`${witnessFile}.next`, JSON.stringify(witness.snapshot()), { mode: 0o600, flush: true });
    renameSync(`${witnessFile}.next`, witnessFile);
  };
  const begin = witness.begin.bind(witness), settle = witness.settle.bind(witness);
  witness.begin = (previous, next) => {
    if (!begin(previous, next)) return false;
    persist();
    return true;
  };
  witness.settle = (next: RequestLogPoint, result: "landed" | "excluded") => { settle(next, result); persist(); };
  const connection = await openConnection(placement, { accountPublicKey: account, auth: { account: { signingSeed } } });
  const { nc } = connection;
  try {
    const { seed } = effectFixtureEvidence(processSaveScenario(native));
    const owner = "fixture-owner";
    const gate6 = seed.evidence.gate6;
    assert(gate6);
    authority.generations = () => gate6.generations(undefined as never);
    const store = await openChannelTagPolicyStore({ ...placement, ...connection, account, proofs: { authority, witness },
      historyProved: () => true, withExclusiveSelection: run => run(() => owner), privateSave: true,
      decisionEvidence: { ...defaultEvidence, ...seed.evidence },
    });
    const entry: EntryAuthority = { store, owner, registrationCeiling: () => "cap-1", project: () => "visible",
      relinquish: () => authority.forgetOwner(owner), atHandoff: (_requester, release) => release(true) };
    const call = (form: "submit" | "observe") => enterChannelTagWrite(entry, { requester: person, transportId: mode,
      raw: Buffer.from(JSON.stringify({ form, operationId, channel: "build", tag: "team:eng", expectedRevision: "7" })) });
    if (mode === "recover") {
      authority.forgetOwner(owner);
      const recovery = await recoverChannelTagEntries(store, { owner });
      if (advanceAfterRecovery) {
        const snapshot = await store.read();
        assert(snapshot);
        assert.equal(await store.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 }), "landed");
        persist();
        process.send!({ advanced: true });
        return;
      }
      process.send!({ recovery, seen: await call("observe") });
      return;
    }
    const request = nc.request, subject = `$KV.cotal_tag_operations_${placement.space}.entry.v1`;
    nc.request = async function(name, data, options) {
      if (name !== subject || !options?.headers?.get("Cotal-Tag-Transition")?.startsWith("save:")) {
        return request.call(this, name, data, options);
      }
      if (mode === "escaped") {
        // Give the native publish a reply subject but never subscribe to its acknowledgement.
        nc.publish(name, data, { headers: options.headers, reply: `_INBOX.${randomUUID()}` });
        await nc.flush();
      }
      process.send!({ poised: mode });
      return new Promise<never>(() => {});
    };
    const registered = await call("submit");
    assert.equal(registered.kind, "registered");
    const unexpected = await decideChannelTagWrite(registered, await pinChannelTagSpace(store));
    throw new Error(`expected a Save publish boundary; got ${unexpected.kind}`);
  } finally { await nc.close(); }
}

export async function runSaveProcess() {
  assert(process.send);
  try { await run((await once(process, "message"))[0] as SaveProcessInput); }
  catch (error) { process.send({ error: error instanceof Error ? error.message : String(error) }); }
  finally { process.disconnect?.(); }
}
