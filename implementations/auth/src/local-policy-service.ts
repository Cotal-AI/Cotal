import { isDeepStrictEqual } from "node:util";
import { EpEnvelopeError } from "@cotal-ai/core";
import { accessRulePolicy } from "./access-rule-policy.js";
import { openRequestLog, readRequestLog } from "./channel-tag-log-broker.js";
import type { RequestLogAuthority, RequestLogLimits } from "./channel-tag-log-proof.js";
import { serveLocalPolicySocket, type LocalPolicyUnix } from "./local-policy-socket.js";
import { holdLocalPolicyWitness } from "./local-policy-witness.js";
import { openPolicyStores, type PolicyStoreConnection, type PolicyStorePins } from "./policy-store-broker.js";

type Pins = { logCreated: string; storesCreated: PolicyStorePins };
type LocalPolicyPlacement = PolicyStoreConnection & {
  brokerDir: string;
  limits: RequestLogLimits;
  pins: Pins;
  unix: LocalPolicyUnix;
};
type Options = LocalPolicyPlacement & {
  stateDir: string;
  assertServing: () => void;
  attachReader: (reader: Pick<ReturnType<typeof accessRulePolicy>, "check" | "release">) => void | Promise<void>;
};

export function localLogAuthority(live: () => boolean, limits: RequestLogLimits): RequestLogAuthority {
  let accepting = false;
  let latest = 0;
  return {
    // This private placement admits only person-rule settings, removals and checkpoints.
    read() {
      if (!live()) return null;
      latest = Math.max(latest, Date.now());
      return { epoch: 1, now: latest };
    },
    budget(allocated) {
      const { duplicateWindow, ...bounds } = allocated;
      const { duplicateWindow: expectedWindow, ...expected } = limits;
      return isDeepStrictEqual(bounds, expected) && (expectedWindow === undefined || duplicateWindow === expectedWindow);
    },
    excludes: () => false,
    async accept(cut, append) {
      const allowed = cut.kind === "checkpoint" || cut.kind === "end" && cut.personForbid === "set"
        || cut.kind === "policy" && cut.personForbid === "remove";
      if (!live() || accepting || cut.epoch !== 1 || cut.at !== latest || cut.row || cut.audit || cut.checked
        || !allowed) return "authority";
      accepting = true;
      try { return await append(); } finally { accepting = false; }
    },
  };
}

/** Private self-hosted auth composition for a store that has its marker and its witness. */
export async function startLocalPolicyService(options: Options) {
  const { stateDir, brokerDir, pins, limits, account, space, incarnation, assertServing, unix } = options;
  assertServing();
  const hold = holdLocalPolicyWitness(stateDir, brokerDir, { account, space, incarnation }, false, unix);
  let accepting = false, closed = false, closePromise: Promise<void> | undefined;
  const live = () => {
    if (closed || !hold.live()) return false;
    try { assertServing(); return true; } catch { return false; }
  };
  const authority = localLogAuthority(live, limits);
  const connection = { ...options, proofs: { authority, witness: hold.witness } };
  try {
    const log = await openRequestLog({ ...connection, created: pins.logCreated });
    const policy = await openPolicyStores({ ...options, created: pins.storesCreated });
    const store = { log, policy };
    const snapshot = (await readRequestLog(log)).snapshot;
    if (snapshot?.head.cut?.forbidWrite !== true) throw new Error("the local policy marker is missing");
    const rules = accessRulePolicy(store, () => {
      if (!accepting || !live()) throw new EpEnvelopeError("unavailable", "local policy authority is unavailable");
    });
    await options.attachReader({ check: rules.check, release: rules.release });
    const closeSocket = await serveLocalPolicySocket(stateDir, rules, unix, hold.live);
    accepting = true;
    return {
      close() {
        if (closePromise) return closePromise;
        closed = true;
        closePromise = closeSocket().finally(() => hold.close());
        return closePromise;
      },
    };
  } catch (error) { closed = true; hold.close(); throw error; }
}
