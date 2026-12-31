/**
 * Stand-in conformance smoke for pending steer handling (cell 14) and same-key replay (cell 29)
 * in `live-conformance/cells.ts`. Runs with no broker, no real model, and no harness CLI.
 * Prints fixed labels and counts only.
 */
import type { SentItem, SentItemOutput, SentOutput } from "@cotal-ai/core";
import { STEER_STATE_DETAIL } from "@cotal-ai/owner-session";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { AgentCallFailed, type Mesh, type SeatFrame, type SeatRef } from "../src/owner-session/index.js";
import { call, runCells, type RunCtx, type SeatProbe } from "./live-conformance/cells.js";
import type { Harness } from "./live-conformance/harnesses.js";

type SteerMode = "immediate" | "pending-settles" | "pending-unsettled" | "invalid-detail" | "replay-double-delivery";

interface StandInStats {
  steerCallsForRun: number;
  deliveries: number;
  alternateWrites: number;
  lastTurnText: string;
}

function makeStandIn(mode: SteerMode, turnMs = 3_000): {
  probe: SeatProbe;
  ctx: RunCtx;
  stats: StandInStats;
  cleanup: () => void;
} {
  const seat: SeatRef = { owner: "local", actor: "standin", lifecycleUid: "u0000000000000000000000001", name: "standin" };
  const frames: SeatFrame[] = [];
  const providerRequests: string[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  const stats: StandInStats = { steerCallsForRun: 0, deliveries: 0, alternateWrites: 0, lastTurnText: "" };

  let status: "idle" | "working" = "idle";
  let runCounter = 0;
  let activeRun: { threadId: string; runId: string } | undefined;
  let seq = 0;
  let itemN = 0;
  const items = new Map<string, { item: SentItem; text: string; state: SentItemOutput["state"] }>();
  const boundKeys = new Map<string, {
    id: string;
    text: string;
    run: string;
    state: "pending" | "delivered";
  }>();

  const runtime = { id: "standin-rt-1", startedAt: Date.now() };
  const runKeyOf = (r: { threadId: string; runId: string }) => `${r.threadId}:${r.runId}`;

  const pushFrame = (runId: string, threadId: string, events: SeatFrame["events"]): void => {
    frames.push({
      plane: "events",
      owner: seat.owner,
      actor: seat.actor,
      threadId,
      runId,
      epoch: "standin-epoch-1",
      seq: ++seq,
      events,
      ts: Date.now(),
    });
  };

  const deliverSteer = (id: string, key: string, text: string, run: { threadId: string; runId: string }): void => {
    const entry = boundKeys.get(key);
    if (entry) entry.state = "delivered";
    const row = items.get(id);
    if (row) {
      row.item = { ...row.item, status: "started" };
      row.state = { kind: "started" };
    }
    stats.deliveries++;
    providerRequests.push(text);
    pushFrame(run.runId, run.threadId, [{ type: "TEXT_MESSAGE_CONTENT", delta: text }]);
  };

  const mesh = {
    served: () => ({
      interrupt: true,
      turn: true,
      images: false,
      usage: false,
      sent: true,
      steer: true,
      ...(mode === "pending-settles" || mode === "pending-unsettled"
        ? { steerReach: "tool-boundary" as const, steerAs: "note" as const }
        : {}),
    }),
    presence: () => ({ status }),
    agentCall: async (_seat: SeatRef, command: string, args: Record<string, unknown> = {}) => {
      if (command === "turn") {
        if (activeRun !== undefined) stats.alternateWrites++;
        stats.lastTurnText = String(args.text ?? "");
        runCounter++;
        const runId = `run-${runCounter}`;
        const threadId = "thread-1";
        activeRun = { threadId, runId };
        status = "working";
        pushFrame(runId, threadId, [{ type: "RUN_STARTED" }]);
        return { id: `turn-${runCounter}` };
      }
      if (command === "interrupt") {
        if (activeRun) {
          pushFrame(activeRun.runId, activeRun.threadId, [{ type: "RUN_FINISHED" }]);
          activeRun = undefined;
        }
        status = "idle";
        return { state: "interrupted" };
      }
      if (command === "sent") {
        const list = [...items.values()].map((e) => e.item);
        const out: SentOutput = { runtime, seq: ++seq, accepted: list.length, dropped: 0, items: list };
        return out;
      }
      if (command === "sent-item") {
        const id = String(args.id ?? "");
        const row = items.get(id);
        if (!row) throw new AgentCallFailed("not found", "not-found", undefined, "not-executed");
        const out: SentItemOutput = { runtime, seq: ++seq, id, state: row.state, text: row.text };
        return out;
      }
      if (command === "steer") {
        const text = String(args.text ?? "");
        const key = String(args.key ?? "");
        const run = args.run as { threadId: string; runId: string };
        const rk = runKeyOf(run);
        if (!activeRun || runKeyOf(activeRun) !== rk) {
          throw new AgentCallFailed("no active matching run", "failed-precondition", undefined, "not-executed");
        }
        stats.steerCallsForRun++;
        const existing = boundKeys.get(key);
        if (existing) {
          if (mode === "replay-double-delivery") {
            deliverSteer(existing.id, key, text, run);
            return { id: existing.id, delivered: "running-turn" };
          }
          if (existing.state === "delivered") {
            return { id: existing.id, delivered: "running-turn" };
          }
          throw new AgentCallFailed(
            "steer pending",
            "unavailable",
            [{ kind: STEER_STATE_DETAIL, id: existing.id, state: "pending" }],
            "unknown",
          );
        }
        if (mode === "invalid-detail") {
          throw new AgentCallFailed(
            "bad detail",
            "unavailable",
            [{ kind: STEER_STATE_DETAIL, id: "", state: "pending" }],
            "unknown",
          );
        }
        const id = `steer-id-${++itemN}`;
        const immediate = mode === "immediate" || mode === "replay-double-delivery";
        const baseItem: SentItem = {
          kind: "steer",
          id,
          n: itemN,
          status: immediate ? "started" : "taken",
          at: new Date().toISOString(),
          run,
          preview: text.slice(0, 64),
          key,
        };
        items.set(id, { item: baseItem, text, state: { kind: immediate ? "started" : "taken" } });
        boundKeys.set(key, { id, text, run: rk, state: immediate ? "delivered" : "pending" });

        if (immediate) {
          deliverSteer(id, key, text, run);
          return { id, delivered: "running-turn" };
        }
        if (mode === "pending-settles") {
          const t = setTimeout(() => {
            if (activeRun && runKeyOf(activeRun) === rk) deliverSteer(id, key, text, run);
          }, 250);
          t.unref?.();
          timers.push(t);
        }
        throw new AgentCallFailed(
          "steer held pending",
          "unavailable",
          [{ kind: STEER_STATE_DETAIL, id, state: "pending" }],
          "unknown",
        );
      }
      throw new AgentCallFailed(`unsupported command ${command}`, "unimplemented", undefined, "not-executed");
    },
  } as unknown as Mesh;

  const harness: Harness = {
    name: "standin",
    bin: "standin",
    model: "mock-model",
    supports: { askPermissions: false, reasoningEvents: false },
    reasoningRoute: false,
    setup: () => ({ env: {} }),
    prompt: (_words, directives) => directives,
    writeFilePrompt: (file) => `WRITE:${file}`,
    command: () => undefined,
  };

  const probe: SeatProbe = {
    mesh,
    seat,
    harness,
    frames: () => frames,
    providerSaw: (since) => providerRequests.slice(since),
  };

  const ctx: RunCtx = {
    turnMs,
    nativeExpected: undefined,
    cwd: ".",
    respawn: async () => probe,
    fileExists: () => false,
    connectOwner: async () => mesh,
  };

  return {
    probe,
    ctx,
    stats,
    cleanup: () => {
      for (const t of timers) clearTimeout(t);
    },
  };
}

let passed = 0;
let failed = 0;
const record = (label: string, ok: boolean, detail: string): void => {
  if (ok) {
    passed++;
    console.log(`  PASS ${label} (${detail})`);
  } else {
    failed++;
    console.log(`  FAIL ${label} (${detail})`);
  }
};

// 1. call() preserves details and outcome on AgentCallFailed.
{
  const standIn = makeStandIn("pending-unsettled");
  try {
    await call(standIn.probe, "turn", { text: "SLOW:30" });
    const refused = await call(standIn.probe, "steer", {
      text: "ECHO:CHECK",
      run: { threadId: "thread-1", runId: "run-1" },
      key: "steer-call-details-key-0001",
    }) as { ok: boolean; code?: string; details?: readonly unknown[]; outcome?: string };
    const firstDetail = Array.isArray(refused.details) ? refused.details[0] as { kind?: unknown; id?: unknown; state?: unknown } : undefined;
    const ok =
      refused.ok === false &&
      refused.code === "unavailable" &&
      refused.outcome === "unknown" &&
      firstDetail?.kind === STEER_STATE_DETAIL &&
      typeof firstDetail.id === "string" &&
      firstDetail.id.length > 0 &&
      firstDetail.state === "pending";
    record(
      "call-keeps-details-and-outcome",
      ok,
      `code=${String(refused.code)} outcome=${String(refused.outcome)} hasDetail=${Boolean(firstDetail)}`,
    );
  } finally {
    standIn.cleanup();
  }
}

// 2. Cell 14 immediate control keeps SLOW:30 HOLD and still passes with one steer write.
{
  const standIn = makeStandIn("immediate");
  try {
    const [res] = await runCells(standIn.probe, standIn.ctx, new Set([14]));
    const ok =
      res?.verdict === "pass" &&
      standIn.stats.lastTurnText === "SLOW:30 HOLD" &&
      standIn.stats.steerCallsForRun === 1 &&
      standIn.stats.deliveries === 1;
    record(
      "cell14-immediate-control",
      ok,
      `verdict=${res?.verdict ?? "missing"} directive=${standIn.stats.lastTurnText} writes=${standIn.stats.steerCallsForRun} deliveries=${standIn.stats.deliveries}`,
    );
  } finally {
    standIn.cleanup();
  }
}

// 3. Cell 14 tool-boundary seat uses bounded SLOW:30 and settles pending steer via sent/sent-item with ONE steer write.
{
  const standIn = makeStandIn("pending-settles");
  try {
    const [res] = await runCells(standIn.probe, standIn.ctx, new Set([14]));
    const ok =
      res?.verdict === "pass" &&
      standIn.stats.lastTurnText === "SLOW:30" &&
      standIn.stats.steerCallsForRun === 1 &&
      standIn.stats.alternateWrites === 0 &&
      standIn.stats.deliveries === 1;
    record(
      "cell14-pending-settles",
      ok,
      `verdict=${res?.verdict ?? "missing"} directive=${standIn.stats.lastTurnText} writes=${standIn.stats.steerCallsForRun} alt=${standIn.stats.alternateWrites} deliveries=${standIn.stats.deliveries}`,
    );
  } finally {
    standIn.cleanup();
  }
}

// 4. Cell 14 pending steer that never settles within turnMs uses the runner's no-evidence state with fixed NOT REACHED label, never pass.
{
  const standIn = makeStandIn("pending-unsettled", 600);
  try {
    const [res] = await runCells(standIn.probe, standIn.ctx, new Set([14]));
    const ok =
      res !== undefined &&
      res.verdict === "no-evidence" &&
      res.detail.includes("NOT REACHED") &&
      standIn.stats.lastTurnText === "SLOW:30" &&
      standIn.stats.steerCallsForRun === 1 &&
      standIn.stats.deliveries === 0;
    record(
      "cell14-pending-unsettled",
      ok,
      `verdict=${res?.verdict ?? "missing"} notReached=${Boolean(res?.detail.includes("NOT REACHED"))} directive=${standIn.stats.lastTurnText} writes=${standIn.stats.steerCallsForRun}`,
    );
  } finally {
    standIn.cleanup();
  }
}

// 5. Cell 14 refuses invalid steer-state detail without treating it as pending.
{
  const standIn = makeStandIn("invalid-detail", 600);
  try {
    const [res] = await runCells(standIn.probe, standIn.ctx, new Set([14]));
    const ok =
      res !== undefined &&
      res.verdict === "fail" &&
      !res.detail.includes("NOT REACHED") &&
      standIn.stats.steerCallsForRun === 1;
    record(
      "cell14-invalid-detail-refused",
      ok,
      `verdict=${res?.verdict ?? "missing"} notReached=${Boolean(res?.detail.includes("NOT REACHED"))} writes=${standIn.stats.steerCallsForRun}`,
    );
  } finally {
    standIn.cleanup();
  }
}

// 6. Cell 29 same-key replay uses seat-appropriate directive, returns same id and current state with no second delivery, reports no-evidence on unsettled pending, and fails on double delivery.
{
  const good = makeStandIn("pending-settles");
  const unsettled = makeStandIn("pending-unsettled", 600);
  const bad = makeStandIn("replay-double-delivery");
  try {
    const [goodRes] = await runCells(good.probe, good.ctx, new Set([29]));
    const [unsettledRes] = await runCells(unsettled.probe, unsettled.ctx, new Set([29]));
    const [badRes] = await runCells(bad.probe, bad.ctx, new Set([29]));
    const ok =
      goodRes?.verdict === "pass" &&
      good.stats.lastTurnText === "SLOW:30" &&
      good.stats.deliveries === 1 &&
      unsettledRes?.verdict === "no-evidence" &&
      unsettledRes.detail.includes("NOT REACHED") &&
      unsettled.stats.lastTurnText === "SLOW:30" &&
      unsettled.stats.deliveries === 0 &&
      badRes?.verdict === "fail" &&
      bad.stats.lastTurnText === "SLOW:30 HOLD";
    record(
      "cell29-same-key-replay",
      ok,
      `good=${goodRes?.verdict ?? "missing"} goodDir=${good.stats.lastTurnText} goodDeliveries=${good.stats.deliveries} unsettled=${unsettledRes?.verdict ?? "missing"} bad=${badRes?.verdict ?? "missing"} badDir=${bad.stats.lastTurnText}`,
    );
  } finally {
    good.cleanup();
    unsettled.cleanup();
    bad.cleanup();
  }
}

emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
