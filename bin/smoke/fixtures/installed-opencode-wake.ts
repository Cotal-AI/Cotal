import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { readGoalSpec, runDriverCaller, seatStoreDir, type GoalRef, type RunStatusView } from "@cotal-ai/core";
import { controlCall } from "@cotal-ai/core/control-exchange";
import type { OpenCode2MessagePage } from "../../../extensions/connector-opencode/src/agui-source2.js";
import { privateOpenCodeApi } from "../../../extensions/connector-opencode/src/opencode2-http.js";
import { adoptRetainedControlEndpoint } from "../../../implementations/manager/src/control-custody.js";
import type { InstalledServiceSpace } from "./installed-service-manager.js";
import { readWakeJournal } from "./wake-rollback-evidence.js";
import { rollbackWait } from "./wake-rollback-budget.js";

const exec = promisify(execFile);

export async function awaitWakeFixture<T>(label: string, read: () => T | undefined | Promise<T | undefined>, ms = 30_000): Promise<T> {
  const end = performance.now() + rollbackWait(ms);
  for (;;) {
    const observed = await read();
    const remaining = end - performance.now();
    assert.ok(remaining > 0, `timed out: ${label}`);
    if (observed !== undefined) return observed;
    await delay(Math.min(100, remaining));
  }
}

export function installedWakeRun(cli: string, root: string, env: NodeJS.ProcessEnv, space: string, instance: string) {
  const command = (...args: string[]) => exec(cli, [...args, "--space", space, "--on", instance, "--json"], { cwd: root, env, timeout: rollbackWait(60_000) });
  const run = async (...args: string[]) => JSON.parse((await command("run", ...args)).stdout);
  return {
    command,
    start: async (file: string): Promise<string> => (await run("start", "--file", file)).result.result.runId,
    show: async (runId: string): Promise<RunStatusView> => (await run("show", runId)).result.view,
    answer: (runId: string, name: string) => run("answer", runId, `/checkpoint:${name}#0`, "--value", '"continue"'),
  };
}

export async function scheduleInstalledWake(seat: Awaited<ReturnType<typeof installedWakeSeat>>, marker: string, source: string): Promise<string> {
  const text = await installedWakeTool(seat, marker, "cotal_run", { verb: "start", source });
  const runId = /\bStarted run (run-[a-f0-9]{32})\b/.exec(text)?.[1];
  assert.ok(runId, `native cotal_run did not start ${marker}`);
  return runId;
}

export async function installedWakeTool(seat: Awaited<ReturnType<typeof installedWakeSeat>>, marker: string, tool: string, args: Record<string, unknown>): Promise<string> {
  await seat.prompt(`${marker}\nTOOL:${tool}:${JSON.stringify(args)}`);
  return await awaitWakeFixture(`${tool} result for ${marker}`, async () => {
    const messages = await seat.messages();
    const trigger = messages.find(row => row.type === "user" && row.text?.startsWith(marker));
    if (!trigger) return;
    for (const row of messages) {
      if (row.id === trigger.id) break;
      const call = row.content?.find(item => item.type === "tool" && item.name === tool);
      if (!call || call.type !== "tool" || !["completed", "error"].includes(call.state.status)) continue;
      assert.equal(call.state.status, "completed", `${tool} failed in ${marker}`);
      return call.state.content?.map(item => item.text ?? "").join("\n") ?? "";
    }
  });
}

export async function acceptedWakeGoal(fixture: InstalledServiceSpace, runId: string, uid: string, ms?: number): Promise<{ ref: GoalRef; deadlineAt: number }> {
  return await awaitWakeFixture(`one accepted wake for ${runId}`, async () => {
    const records = await fixture.withRunJournal(runId, (planes, takeoverId) => readWakeJournal(planes, runId, takeoverId));
    const turn = records.findLast(({ record }) => record.kind === "step" && (record.entry as { kind?: string }).kind === "turn");
    const entry = turn?.record.kind === "step" ? turn.record.entry as { requestId?: string; external?: { deadlineAt?: number } } : undefined;
    if (!entry?.requestId || !entry.external?.deadlineAt) return;
    const ref = { endpoint: "manager", caller: runDriverCaller(runId, fixture.owner), goalId: entry.requestId };
    const accepted = await fixture.withGoals(ctx => readGoalSpec(ctx, ref));
    if (!accepted) return;
    const { target, acceptedAt, readinessDeadlineMs } = accepted.value;
    assert.ok(target && readinessDeadlineMs);
    assert.equal(target.owner, fixture.owner);
    assert.equal(target.lifecycleUid, uid);
    assert.equal(entry.external.deadlineAt, acceptedAt + readinessDeadlineMs);
    return { ref, deadlineAt: entry.external.deadlineAt };
  }, ms);
}

export async function awaitInstalledPause(run: ReturnType<typeof installedWakeRun>, runId: string, name: string) {
  return await awaitWakeFixture(`armed ${name} in ${runId}`, async () => {
    const view = await run.show(runId);
    assert.notEqual(view.status?.state, "failed", `${runId} failed before ${name}`);
    const step = view.journal.findLast(row => row.kind === "step" && row.name === name);
    return step?.kind === "step" && step.state === "pending" && step.deadlineAt !== undefined ? view : undefined;
  });
}

/** Read the fixture seat's stock private OpenCode server and its durable session by lifecycle. */
export async function installedWakeSeat(workspace: string, space: string, instanceId: string, name: string, uid: string, binary: string) {
  const statePath = join(workspace, ".cotal", "opencode-sessions", `${name}-${uid}.json`);
  const home = seatStoreDir(workspace, uid);
  const live = await awaitWakeFixture(`native session for ${name} (${uid})`, () => {
    try {
      const { sessionId } = JSON.parse(readFileSync(statePath, "utf8")) as { sessionId?: string };
      if (!sessionId) return;
      for (const file of readdirSync(home).filter(name => /^serve\.[a-f0-9]+\.pid$/.test(name))) {
        const pid = Number(readFileSync(join(home, file), "utf8"));
        if (!Number.isSafeInteger(pid) || pid <= 1 || readlinkSync(`/proc/${pid}/exe`) !== binary) continue;
        const entries = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").map(row => [row.slice(0, row.indexOf("=")), row.slice(row.indexOf("=") + 1)]);
        const env = Object.fromEntries(entries);
        if (env.COTAL_LIFECYCLE_UID !== uid || env.COTAL_OPENCODE_HOME !== workspace) continue;
        const url = env.COTAL_OPENCODE_SERVER_URL, secret = env.OPENCODE_SERVER_PASSWORD;
        assert.ok(url && /^http:\/\/127\.0\.0\.1:[0-9]+$/.test(url) && secret, "fixture OpenCode process has no private loopback endpoint");
        return { pid, sessionId, api: privateOpenCodeApi(url, `Basic ${Buffer.from(`opencode:${secret}`).toString("base64")}`) };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  });
  const session = `/api/session/${encodeURIComponent(live.sessionId)}`;
  const messages = async () => {
    const rows: OpenCode2MessagePage["data"] = [];
    for (let cursor: string | undefined; ;) {
      const query = cursor === undefined ? "order=desc" : `cursor=${encodeURIComponent(cursor)}`;
      const page: OpenCode2MessagePage = await live.api(`${session}/message?limit=200&${query}`, undefined, rollbackWait(10_000));
      rows.push(...page.data);
      if (!page.cursor.next) return rows;
      assert.notEqual(page.cursor.next, cursor, "OpenCode session stopped advancing its message cursor");
      cursor = page.cursor.next;
    }
  };
  return {
    pid: live.pid,
    prompt: (text: string) => live.api(`${session}/prompt`, { method: "POST", body: JSON.stringify({ text }) }, rollbackWait(10_000)),
    reload: () => live.api("/api/location/reload", { method: "POST" }, rollbackWait(10_000)),
    messages,
    async finished(marker: string): Promise<true | undefined> {
      const rows = await messages();
      const at = rows.findIndex(row => row.type === "user");
      const last = rows[at];
      if (at > 0 && last?.type === "user" && last.text?.startsWith(marker) && rows.slice(0, at).some(row => row.type === "idle" && row.outcome === "succeeded")) return true;
    },
    async holdingWorkflowTurn(): Promise<true | undefined> {
      const proof = await adoptRetainedControlEndpoint({ root: workspace, space, name, lifecycleUid: uid, instanceId, expectedSessionId: live.sessionId });
      assert.ok(proof, "The fixture could not authenticate the retained control endpoint for the exact OpenCode seat and session.");
      const raw = await controlCall(proof.control, { op: "quiesce" }, { timeoutMs: rollbackWait(2000), maxReplyBytes: 8192 });
      const reply = JSON.parse(raw) as { ok?: boolean; reason?: string };
      assert.equal(reply.ok, false, "the native prompt should keep the seat busy during the held-turn probe");
      return reply.reason === "holding workflow turn" ? true : undefined;
    },
    claimId: (goalId: string) => {
      try { return readFileSync(join(`${statePath}.managed-wakes`, createHash("sha256").update(goalId).digest("hex")), "utf8").trim(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    },
  };
}
