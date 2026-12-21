/**
 * `startedBy` on the two served run reads (SPEC 14.8): who a run was admitted for, copied from its
 * admission record's `caller` and answered only to a reader of that caller's own owner.
 *
 * The reader is the broker-authenticated caller of the request subject the serve layer parsed,
 * which is the identity the command's own authorization rests on. Nothing here reads a request
 * body, and a call with no served context (a local drive) has no reader and gets no field.
 *
 * The admission store allows no direct get, so each read is the leader-served point read the run
 * operator already holds on that stream: one per run, by that run's own key, plus the one call that
 * opens the store for whichever read asks first. Every one of them is asked for through the gate the
 * asking read hands in, immediately before it is issued, so a read under a deadline never issues the
 * second call of a pair on the strength of a check taken before the first.
 *
 * The full listing is not measured against a reply limit, so it resolves its rows
 * {@link ADMISSION_READS_IN_FLIGHT} at a time once the host has built them, and its cost is that
 * many round trips fewer than one read after another. The two answers a host measures, a status
 * journal page and an inventory page, instead take {@link runStarter} itself and ask it for a run
 * before they measure it, so the field is inside what they fit.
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
  ISSUE_UNBOUNDED,
  type EpCaller,
  type RunHostPlanes,
  type RunListRow,
  type RunStartedBy,
  type RunStarterReader,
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

/**
 * This reader's view of who started a run, for one served read: the admitted caller when the record
 * names this reader's own owner, and nothing at all otherwise. Absent for a call with no reader.
 *
 * The store is opened once for the read that asks, and never held across requests. A failed open
 * leaves every run without the field, as a failed point read leaves its own run without it, and
 * neither refuses the answer the caller is building. A call the gate refuses also returns nothing,
 * which is why the gate, not this answer, is what tells the asking read that a row is unfinished.
 */
export function runStarter(planes: RunHostPlanes, reader: EpCaller | undefined): RunStarterReader | undefined {
  if (reader === undefined) return undefined;
  let admissions: Promise<KV> | undefined;
  return async (endpoint, runId, issue) => {
    // Two storage calls with an await between them: opening the store, then the point read. Each is
    // asked for immediately before it is issued, so a deadline that passes while the open is in
    // flight stops this read instead of letting the point read out past it. Both asks sit outside
    // the catch below, because a gate that refuses is the asking read's decision to carry out, not
    // an unreadable record to swallow.
    if (admissions === undefined) {
      if (!issue()) return undefined;
      admissions = openAdmissions(planes);
    }
    let store: KV;
    try {
      store = await admissions;
    } catch {
      return undefined;
    }
    if (!issue()) return undefined;
    const caller = await readStarter(store, planes.space, endpoint, runId);
    return caller?.owner === reader.owner ? caller : undefined;
  };
}

/** Run list rows, each with `startedBy` when its own admission names this reader's own owner. The
 *  rows keep their order and their other fields; a row is only ever replaced by itself plus the
 *  field. Nothing measures this answer, so the rows are resolved after the host has built them. */
export async function listStartedBy(
  planes: RunHostPlanes,
  reader: EpCaller | undefined,
  rows: readonly RunListRow[],
): Promise<RunListRow[]> {
  const starter = runStarter(planes, reader);
  const out = [...rows];
  if (starter === undefined || out.length === 0) return out;
  let next = 0;
  const read = async (): Promise<void> => {
    for (let at = next++; at < out.length; at = next++) {
      const row = out[at]!;
      // No reply limit measures this answer and no deadline bounds it, so every call this read is
      // about to issue may be issued, and no row is ever left unfinished by the gate.
      const caller = await starter(row.endpoint, row.runId, ISSUE_UNBOUNDED);
      if (caller !== undefined) out[at] = { ...row, startedBy: caller };
    }
  };
  await Promise.all(Array.from({ length: Math.min(ADMISSION_READS_IN_FLIGHT, out.length) }, read));
  return out;
}
