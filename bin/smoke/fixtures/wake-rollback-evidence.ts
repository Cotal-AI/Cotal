import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readGoalIndex, readGoalResult, readGoalSpec, RECORD_KINDS, recordsBucket, recordSpecKey, runJournalConsumerConfig,
  wfjStreamName, wfjSubject, type ActionContext, type GoalRef, type RunHostPlanes, type RunJournalRecord, type RunStatusView } from "@cotal-ai/core";
import { rollbackWait } from "./wake-rollback-budget.js";

/** Use the actual journal deliveries with the same scoped reader as run status. */
export async function readWakeJournal(planes: RunHostPlanes, runId: string, takeoverId: string) {
  const { js, jsm, space } = planes;
  const stream = wfjStreamName(space), subject = wfjSubject(space, runId);
  const config = runJournalConsumerConfig(space, runId, takeoverId);
  const durable = config.durable_name!;
  const created = await jsm.consumers.add(stream, config);
  const rows: { seq: number; sha256: string; record: RunJournalRecord }[] = [];
  try {
    if (created.num_pending === 0) return rows;
    const consumer = await js.consumers.get(stream, durable);
    const expires = rollbackWait(5_000);
    assert.ok(expires >= 1000, "rollback journal read has less than one broker fetch window");
    const messages = await consumer.fetch({ max_messages: created.num_pending, expires });
    for await (const message of messages) {
      assert.equal(message.subject, subject);
      const record = message.json<RunJournalRecord>();
      assert.equal(record.n, rows.length, `noncontiguous journal for ${runId}`);
      rows.push({ seq: message.seq, sha256: hash(message.data), record });
      message.ack();
    }
    assert.equal(rows.length, created.num_pending, `incomplete journal for ${runId}`);
    return rows;
  } finally { await jsm.consumers.delete(stream, durable); }
}

export async function snapshotWakeHistory(planes: RunHostPlanes, takeoverId: string, runId: string, goal?: { ctx: ActionContext; ref: GoalRef }): Promise<WakeHistory> {
  const bucket = recordsBucket(planes.space);
  const key = recordSpecKey(RECORD_KINDS.run, ["manager", runId]);
  const entry = await planes.jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` });
  assert.ok(entry, `run spec was not found: ${runId}`);
  assert.ok(!entry.header?.get("KV-Operation"), `run spec was removed: ${runId}`);
  assert.equal((entry.json() as { pins: { languageVersion: string } }).pins.languageVersion, "3");
  const rows = await readWakeJournal(planes, runId, takeoverId);
  assert.ok(rows.some(({ record }) => record.kind === "activation"), `missing activation: ${runId}`);
  return { spec: { revision: entry.seq, sha256: hash(entry.data) }, journal: rows.map(({ seq, sha256 }) => ({ seq, sha256 })),
    ...(goal ? { relay: await acceptedRelay(goal.ctx, goal.ref) } : {}),
  };
}

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function acceptedRelay(ctx: ActionContext, ref: GoalRef) {
  const [spec, index, terminal] = await Promise.all([readGoalSpec(ctx, ref), readGoalIndex(ctx, ref), readGoalResult(ctx, ref)]);
  assert.ok(spec && index?.note, `no recoverable acceptance found for ${ref.goalId}`);
  const note = JSON.parse(index.note) as { payload?: unknown; deadlineAt?: unknown; managedParticipant?: { version?: unknown } };
  assert.equal(note.payload, undefined, "a released Manager must not be able to parse this note as an old relay");
  assert.equal(note.managedParticipant?.version, 1);
  assert.ok(spec.value.readinessDeadlineMs !== undefined);
  assert.equal(note.deadlineAt, spec.value.acceptedAt + spec.value.readinessDeadlineMs);
  assert.equal(terminal, undefined, `goal ${ref.goalId} reached a terminal before the rollback observation`);
  return { spec, index };
}

type WakeHistory = {
  spec: { revision: number; sha256: string };
  journal: { seq: number; sha256: string }[];
  relay?: Awaited<ReturnType<typeof acceptedRelay>>;
};

export function assertV2Resumed(before: RunStatusView, after: RunStatusView): void {
  assert.equal(after.runId, before.runId);
  assert.equal(before.spec.pins.languageVersion, "2");
  assert.deepEqual(after.spec.pins, before.spec.pins);
  assert.equal(after.status?.state, "completed");
  const activations = (view: RunStatusView) => view.journal.flatMap(row => row.kind === "activation" ? [row.epoch] : []);
  const earlier = activations(before);
  assert.ok(earlier.length > 0);
  assert.deepEqual(activations(after), [...earlier, earlier.at(-1)! + 1]);
}
