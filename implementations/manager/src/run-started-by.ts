/**
 * `startedBy` on the two served run reads (SPEC 14.8): who a run was admitted for, copied from its
 * admission record's `caller` and answered only to a reader of that caller's own owner.
 *
 * The reader is the broker-authenticated caller of the request subject the serve layer parsed,
 * which is the identity the command's own authorization rests on. Nothing here reads a request
 * body, and a call with no served context (a local drive) has no reader and gets no field.
 *
 * The admission store allows no direct get, so every read is leader-served: one point read for one
 * run's status, one forward walk of the `admission.>` family for a listing.
 *
 * The field is positive evidence only. A run with no admission record, a record that does not
 * parse, and a store this reader cannot reach all answer the same way, so a reader learns nothing
 * from its absence. That is what keeps one unreadable row from refusing the rest of a listing, and
 * what keeps the audience check from telling a reader of another owner that a record exists.
 */
import { Kvm, type KV } from "@nats-io/kv";
import {
  admissionBucket,
  admissionKey,
  admissionSnapshot,
  endpointNameOf,
  assertIdToken,
  walkKvEntries,
  type EpCaller,
  type RunHostPlanes,
  type RunListRow,
  type RunStartedBy,
  type RunStatusView,
} from "@cotal-ai/core";

/** The admitted caller of one record, or undefined when the record is not this run's readable
 *  admission. Coordinates are checked as a host read checks them: a record naming another space,
 *  endpoint or run is not this run's. */
function admittedCaller(value: unknown, space: string, endpoint: string, runId: string): RunStartedBy | undefined {
  try {
    const admission = admissionSnapshot(value);
    if (admission.space !== space || admission.endpoint !== endpoint || admission.runId !== runId) return undefined;
    return admission.caller;
  } catch {
    return undefined;
  }
}

/** The run id one `admission.v1.<endpoint>.<runId>` key names, or undefined for any other key. */
function admissionCoordinates(key: string): { endpoint: string; runId: string } | undefined {
  const parts = key.split(".");
  if (parts.length !== 4 || parts[0] !== "admission" || parts[1] !== "v1") return undefined;
  try {
    return { endpoint: endpointNameOf(parts[2]!), runId: assertIdToken(parts[3]!, "runId") };
  } catch {
    return undefined;
  }
}

function openAdmissions(planes: RunHostPlanes): Promise<KV> {
  return new Kvm(planes.nc).open(admissionBucket(planes.space));
}

/** A status view with `startedBy` when the run's admission names this reader's own owner. */
export async function statusStartedBy(
  planes: RunHostPlanes,
  endpoint: string,
  runId: string,
  reader: EpCaller | undefined,
  view: RunStatusView,
): Promise<RunStatusView> {
  if (reader === undefined) return view;
  let caller: RunStartedBy | undefined;
  try {
    const entry = await (await openAdmissions(planes)).get(admissionKey(endpoint, runId));
    // A write-once store answers a deletion marker only when its row was tampered with; such a row
    // is not a record this reader may read a starter out of.
    if (entry !== null && entry.operation === "PUT") caller = admittedCaller(entry.json(), planes.space, endpoint, runId);
  } catch {
    return view;
  }
  return caller?.owner === reader.owner ? { ...view, startedBy: caller } : view;
}

/** Run list rows, each with `startedBy` when its admission names this reader's own owner. */
export async function listStartedBy(
  planes: RunHostPlanes,
  reader: EpCaller | undefined,
  rows: readonly RunListRow[],
): Promise<RunListRow[]> {
  if (reader === undefined || rows.length === 0) return [...rows];
  const admitted = new Map<string, RunStartedBy>();
  try {
    for (const entry of await walkKvEntries(await openAdmissions(planes), "admission.>")) {
      const at = admissionCoordinates(entry.key);
      if (at === undefined) continue;
      const caller = admittedCaller(entry.json(), planes.space, at.endpoint, at.runId);
      if (caller?.owner === reader.owner) admitted.set(`${at.endpoint}/${at.runId}`, caller);
    }
  } catch {
    return [...rows];
  }
  return rows.map((row) => {
    const caller = admitted.get(`${row.endpoint}/${row.runId}`);
    return caller === undefined ? row : { ...row, startedBy: caller };
  });
}
