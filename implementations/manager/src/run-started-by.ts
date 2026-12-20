/**
 * `startedBy` on the two served run reads (SPEC 14.8): who a run was admitted for, copied from its
 * admission record's `caller` and answered only to a reader of that caller's own owner.
 *
 * The reader is the broker-authenticated caller of the request subject the serve layer parsed,
 * which is the identity the command's own authorization rests on. Nothing here reads a request
 * body, and a call with no served context (a local drive) has no reader and gets no field.
 *
 * The admission store allows no direct get, so each read is the leader-served point read the run
 * operator already holds on that stream: one for a single run's status, and one per listed row for
 * a listing, by that row's own key. A listing issues them {@link ADMISSION_READS_IN_FLIGHT} at a
 * time, so its cost is that many round trips fewer than one read after another.
 *
 * The field is positive evidence only. A run with no admission record, a record that does not
 * parse, and a read this reader could not complete all answer the same way, so a reader learns
 * nothing from its absence. Each read stands alone, so one unreadable row leaves every other row's
 * field in place and never refuses the listing, and the audience check never tells a reader of
 * another owner that a record exists.
 */
import { Kvm, type KV } from "@nats-io/kv";
import {
  admissionBucket,
  admissionKey,
  admissionSnapshot,
  type EpCaller,
  type RunHostPlanes,
  type RunListRow,
  type RunStartedBy,
  type RunStatusView,
} from "@cotal-ai/core";

/**
 * How many of a listing's admission reads are in flight at once.
 *
 * Each read is one leader-served round trip, so a listing of N runs costs about N divided by this
 * number of round trips. Measured on the slow-link listing suite, 90 runs over a link holding every
 * chunk 30 ms each way: the listing answers in 903, 924 and 922 ms at this width, in about 6.2 s at
 * a width of one, and in 537 ms when it reads no admission at all. Sixteen therefore spends about
 * 380 ms of the CLI's 25 s budget on these reads. A wider setting buys progressively less, since
 * the records a row is built from already cost their own round trips, and each read in flight is
 * one more pending request on the single connection a served read holds.
 */
const ADMISSION_READS_IN_FLIGHT = 16;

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

function openAdmissions(planes: RunHostPlanes): Promise<KV> {
  return new Kvm(planes.nc).open(admissionBucket(planes.space));
}

/** One run's admitted caller, by that run's own admission key. Absent record, unreadable record and
 *  failed read are one answer, so this never throws and never speaks for another run. */
async function readStarter(admissions: KV, space: string, endpoint: string, runId: string): Promise<RunStartedBy | undefined> {
  try {
    const entry = await admissions.get(admissionKey(endpoint, runId));
    // A write-once store answers a deletion marker only when its row was tampered with; such a row
    // is not a record this reader may read a starter out of.
    if (entry === null || entry.operation !== "PUT") return undefined;
    return admittedCaller(entry.json(), space, endpoint, runId);
  } catch {
    return undefined;
  }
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
    caller = await readStarter(await openAdmissions(planes), planes.space, endpoint, runId);
  } catch {
    return view;
  }
  return caller?.owner === reader.owner ? { ...view, startedBy: caller } : view;
}

/** Run list rows, each with `startedBy` when its own admission names this reader's own owner. The
 *  rows keep their order and their other fields; a row is only ever replaced by itself plus the
 *  field. */
export async function listStartedBy(
  planes: RunHostPlanes,
  reader: EpCaller | undefined,
  rows: readonly RunListRow[],
): Promise<RunListRow[]> {
  const out = [...rows];
  if (reader === undefined || out.length === 0) return out;
  let admissions: KV;
  try {
    admissions = await openAdmissions(planes);
  } catch {
    return out;
  }
  let next = 0;
  const read = async (): Promise<void> => {
    for (let at = next++; at < out.length; at = next++) {
      const row = out[at]!;
      const caller = await readStarter(admissions, planes.space, row.endpoint, row.runId);
      if (caller?.owner === reader.owner) out[at] = { ...row, startedBy: caller };
    }
  };
  await Promise.all(Array.from({ length: Math.min(ADMISSION_READS_IN_FLIGHT, out.length) }, read));
  return out;
}
