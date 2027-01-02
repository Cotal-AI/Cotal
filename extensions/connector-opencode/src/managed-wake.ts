import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MeshAgent } from "@cotal-ai/connector-core";
import type { OpenCode2MessagePage } from "./agui-source2.js";
import { activeSessionsOf, sessionRecordIdle } from "./native-idle.js";
import type { OpenCodeApi } from "./opencode2-http.js";
import { ownerMessageId } from "./sent-runs.js";

/** A claim survives process loss. An ambiguous post can be reconciled, but cannot be sent again. */
export function claimManagedWake(statePath: string, goalId: string): { messageId: string; fresh: boolean } {
  const root = `${statePath}.managed-wakes`;
  mkdirSync(root, { mode: 0o700, recursive: true });
  const key = createHash("sha256").update(goalId).digest("hex");
  const path = join(root, key);
  let fd: number;
  try { fd = openSync(path, "wx", 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const messageId = readFileSync(path, "utf8").trim();
    if (!/^msg_[a-f0-9]{12}wake[a-f0-9]{22}$/.test(messageId) || !messageId.endsWith(key.slice(0, 22)))
      throw new Error("the saved native dispatch claim is unreadable");
    return { messageId, fresh: false };
  }
  const messageId = ownerMessageId(`wake${key}`);
  try {
    writeFileSync(fd, `${messageId}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  // Process loss on a live filesystem preserves the exclusive create. Also sync the directory
  // entries where opening a directory for fsync is supported.
  if (process.platform !== "win32") for (const dir of [root, dirname(root)]) {
    const entry = openSync(dir, "r");
    try { fsyncSync(entry); } finally { closeSync(entry); }
  }
  return { messageId, fresh: true };
}

/** Read the real session: only its stored user message and the following idle record prove an end. */
export async function managedWakeResult(page: (cursor: string | undefined) => Promise<OpenCode2MessagePage>, messageId: string): Promise<"done" | "blocked" | undefined> {
  let cursor: string | undefined;
  let outcome: "done" | "blocked" | undefined;
  for (;;) {
    const result = await page(cursor);
    for (const message of result.data) {
      if (message.id === messageId && message.type === "user") return outcome;
      if (message.type === "user") outcome = undefined;
      if (message.type === "idle" && message.outcome !== undefined) outcome = message.outcome === "succeeded" ? "done" : "blocked";
    }
    if (!result.cursor.next || result.cursor.next === cursor) return undefined;
    cursor = result.cursor.next;
  }
}

/** Read the live active map first, then the session record. An unreadable reply cannot prove idle. */
export async function confirmSessionIdle2(opencodeApi: OpenCodeApi, id: string): Promise<boolean> {
  const active = await opencodeApi<unknown>("/api/session/active", undefined, 10_000).catch(() => undefined);
  const info = await opencodeApi<unknown>(`/api/session/${encodeURIComponent(id)}`, undefined, 10_000);
  return sessionRecordIdle(activeSessionsOf(active), info, id);
}

type ManagedWakeDispatch = { messageId: string } | { recovery: Promise<void> };
type ManagedWakeAgent = Pick<MeshAgent, "commitSurfacedTurns" | "yieldTurn" | "unsurfaceTurns">;
const pendingRecoveries = new WeakMap<ManagedWakeAgent, Map<string, Promise<void>>>();

/** A fresh claim returns synchronously so there is no scheduling gap before its POST.
 *  A claim from an earlier dispatch can only recover from history. */
export function prepareManagedWake(statePath: string, goal: { goalId: string; deadlineAt: number },
  page: () => (cursor: string | undefined) => Promise<OpenCode2MessagePage>,
  agent: ManagedWakeAgent,
  stopped: () => boolean, abandon: () => void, log: (message: string) => void): ManagedWakeDispatch | undefined {
  const { goalId, deadlineAt } = goal;
  const failed = (error: unknown) => {
    abandon();
    log(`managed wake ${goalId} could not be reconciled: ${(error as Error).message}`);
  };
  let claim: ReturnType<typeof claimManagedWake>;
  try {
    claim = claimManagedWake(statePath, goalId);
    if (!claim.fresh) {
      abandon();
      // A replacement agent must recover independently of a stopped agent's pending read.
      const recoveries = pendingRecoveries.get(agent) ?? new Map<string, Promise<void>>();
      const pending = recoveries.get(goalId);
      if (pending) return { recovery: pending };
      const recovery = recover(claim.messageId).catch(failed).finally(() => { recoveries.delete(goalId); });
      recoveries.set(goalId, recovery);
      pendingRecoveries.set(agent, recoveries);
      return { recovery };
    }
  } catch (error) {
    failed(error);
    return;
  }
  if (Date.now() >= deadlineAt) { abandon(); return; }
  return { messageId: claim.messageId };

  async function recover(messageId: string): Promise<void> {
    const outcome = await managedWakeResult(page(), messageId);
    if (!outcome || stopped()) return;
    agent.commitSurfacedTurns([goalId], { endsApart: true });
    try {
      if ((await agent.yieldTurn(outcome, { turn: goalId })).ok) return;
    } catch (error) {
      log(`managed wake ${goalId} could not be yielded: ${(error as Error).message}`);
    }
    agent.unsurfaceTurns([goalId]);
  }
}
