/**
 * The renewal owner's heal schedule for daemon-served endpoints (SPEC 13.1), on a fake clock of real
 * timers with injected renewals and gate reads:
 *  - 3c (detection): with nothing renewed after a freeze, the poll reads the gate within its cadence, sees it
 *    frozen and arms a renewal; a renewal refused until T arms the timer for T plus at most 5 s; the
 *    healing renewal then runs;
 *  - the cadence: every minute while not healthy, every 10 minutes when open;
 *  - 2b2 (scheduling): a failure after the reopen arms a retry one minute out, repeated until a renewal
 *    succeeds;
 *  - stop and lease loss clear every timer, and nothing fires after;
 *  - a schedule started again when the lease is gained polls and renews within its first minute.
 * The live end to end of 3c and 2b2 on the real daemon is frozen-registration-heal.smoke.ts.
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { DaemonEndpointHealSchedule } from "../src/daemon-endpoint-heal-schedule.js";

const EXPECTED_CELLS = 7;
const { check, finish, passed, failed } = createSuite();

class NotYet extends Error { constructor(readonly eligibleAt: number) { super("not yet eligible"); } }
class AfterReopen extends Error {}

/** Advance the fake clock through real timers. */
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const timers: { at: number; fn: () => void; id: number }[] = [];
let ids = 0;
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout, realSetInterval = globalThis.setInterval, realClearInterval = globalThis.clearInterval;
(globalThis as { setTimeout: unknown }).setTimeout = (fn: () => void, ms: number) => { const t = { at: Date.now() + ms, fn, id: ++ids }; timers.push(t); return { unref() {}, id: t.id }; };
(globalThis as { clearTimeout: unknown }).clearTimeout = (h: { id?: number } | undefined) => { const i = timers.findIndex((t) => t.id === h?.id); if (i >= 0) timers.splice(i, 1); };
const intervals: { every: number; next: number; fn: () => void; id: number }[] = [];
(globalThis as { setInterval: unknown }).setInterval = (fn: () => void, ms: number) => { const t = { every: ms, next: Date.now() + ms, fn, id: ++ids }; intervals.push(t); return { unref() {}, id: t.id }; };
(globalThis as { clearInterval: unknown }).clearInterval = (h: { id?: number } | undefined) => { const i = intervals.findIndex((t) => t.id === h?.id); if (i >= 0) intervals.splice(i, 1); };
const flush = () => new Promise((r) => realSetTimeout(r, 0));
async function advance(ms: number): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const next = Math.min(...timers.map((t) => t.at), ...intervals.map((t) => t.next), end);
    offset += Math.max(0, next - Date.now());
    for (const t of timers.filter((x) => x.at <= Date.now())) { timers.splice(timers.indexOf(t), 1); t.fn(); }
    for (const t of intervals.filter((x) => x.next <= Date.now())) { t.next += t.every; t.fn(); }
    await flush(); await flush();
    if (Date.now() >= end) return;
  }
}

try {
  let gate: "open" | "frozen" = "open";
  // Read through a function: the renewal closure writes it, so a direct read would stay narrowed.
  const gateNow = (): "open" | "frozen" => gate;
  const reads: number[] = [];
  const renewals: number[] = [];
  let outcome: () => void = () => {};
  let owns = true;
  const schedule = new DaemonEndpointHealSchedule({
    endpoints: async () => ["artifacts"],
    readGate: async () => { reads.push(Date.now()); return gate; },
    renew: async () => { renewals.push(Date.now()); outcome(); },
    owns: () => owns,
    classify: (e) => e instanceof NotYet ? { eligibleAt: e.eligibleAt } : e instanceof AfterReopen ? { postReopen: true } : undefined,
    log: () => {},
  });
  schedule.start();

  // Healthy cadence: one read per 10 minutes.
  await advance(30 * 60_000);
  check("cadence: while the gate is open it is read once every 10 minutes", reads.length === 3, reads.length);

  // 3c: a freeze the owner never heard of is seen within 10 minutes, renewed, refused until T, then healed.
  const frozenAt = Date.now();
  gate = "frozen";
  const eligibleAt = frozenAt + 4 * 60_000;
  outcome = () => { if (Date.now() < eligibleAt) throw new NotYet(eligibleAt); gate = "open"; };
  await advance(10 * 60_000 + 10_000);
  const firstRenewal = renewals[0];
  check("3c: the poll sees the freeze within 10 minutes and arms a renewal", firstRenewal !== undefined && firstRenewal - frozenAt <= 10 * 60_000 + 5_000, renewals.map((r) => r - frozenAt));
  const heal = renewals.find((r) => r >= eligibleAt);
  check("3c: a refusal until T arms the timer for T plus at most 5 s, and that renewal heals", gateNow() === "open" && heal !== undefined && heal - eligibleAt <= 5_000, renewals.map((r) => r - eligibleAt));

  // Not-healthy cadence and 2b2 scheduling: post-reopen failures retry every minute until one succeeds.
  renewals.length = 0;
  let failures = 3;
  outcome = () => { if (failures-- > 0) throw new AfterReopen(); };
  schedule.settled("artifacts", new AfterReopen());
  await advance(5 * 60_000);
  const gaps = renewals.slice(1).map((r, i) => r - renewals[i]!);
  check("2b2: after a post-reopen failure the renewal is retried every minute (plus jitter) until it succeeds",
    renewals.length === 4 && gaps.every((g) => g >= 60_000 && g <= 65_000), gaps);
  const readsBefore = reads.length;
  await advance(3 * 60_000);
  check("cadence: back to healthy, the gate is not read every minute", reads.length - readsBefore <= 1, reads.length - readsBefore);

  // Lease loss and stop clear everything.
  gate = "frozen";
  owns = false;
  schedule.stop();
  const pending = timers.length + intervals.length;
  renewals.length = 0;
  await advance(30 * 60_000);
  check("stop and lease loss clear every timer, and nothing fires after", pending === 0 && renewals.length === 0, { pending, renewals });

  // The lease is gained again between passes: starting the schedule polls within a minute, sees the frozen
  // gate and renews, without waiting for the next renewal pass.
  owns = true;
  outcome = () => { gate = "open"; };
  const regainedAt = Date.now();
  schedule.start();
  await advance(2 * 60_000);
  check("a schedule started when the lease is gained polls again and renews a frozen gate within its first minute",
    renewals.length >= 1 && renewals[0]! - regainedAt <= 60_000 + 5_000 && gateNow() === "open", renewals.map((r) => r - regainedAt));
  schedule.stop();
} catch (e) {
  check("the schedule cells ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  Date.now = realNow;
  Object.assign(globalThis, { setTimeout: realSetTimeout, clearTimeout: realClearTimeout, setInterval: realSetInterval, clearInterval: realClearInterval });
}

finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
