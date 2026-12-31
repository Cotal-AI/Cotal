import { connectorVersion, type MeshAgent } from "@cotal-ai/connector-core";
import type { CommandFeed } from "./command-feed.js";
import type { WakePolicy } from "./hooks.js";
import type { ClaudeWorkerHandle } from "./seat-surface.js";

const CLAUDE_WAKE_META_KEY = "ai.cotal.claude.idle-wake";

type WakeStatus = ReturnType<ClaudeWorkerHandle["wakeStatus"]>;

/** The command-reader half of one managed worker's idle wake and its non-secret status. */
export function managedWake(
  agent: MeshAgent,
  claudePid: number | undefined,
  channelActive: () => boolean,
  feed: () => CommandFeed | undefined,
  settleSkills?: () => Promise<void> | undefined,
): {
  commandWake(): ((text: string) => Promise<void>) | undefined;
  report(): void;
  status(): WakeStatus;
} {
  let failureSince: number | undefined;
  let conditionSet = false;
  const commandWake = (): ((text: string) => Promise<void>) | undefined => {
    const current = feed();
    if (!current || current.unsupported() !== undefined) return undefined;
    return async (text: string): Promise<void> => {
      await settleSkills?.();
      const answer = await current.request({ op: "wake", text });
      if (answer.op === "error") throw new Error(answer.reason);
      if (answer.op !== "wake") throw new Error(`the command mod answered a wake request with ${answer.op}`);
      if (answer.outcome === "refused") throw new Error(answer.reason);
    };
  };
  const status = (): WakeStatus => {
    const reader = feed()?.readerStatus() ?? { attached: false, awaiting: claudePid !== undefined };
    return { connectorVersion: connectorVersion(), channelActive: channelActive(), commandReaderAttached: reader.attached,
      commandReaderAwaiting: reader.awaiting, ...(reader.claudeVersion ? { claudeVersion: reader.claudeVersion } : {}),
      ...(reader.reason ? { commandReaderReason: reader.reason } : {}) };
  };
  return {
    commandWake,
    status,
    report(): void {
      const reader = feed()?.readerStatus();
      const channel = channelActive();
      void agent.setCardMeta({ [CLAUDE_WAKE_META_KEY]: {
        connectorVersion: connectorVersion(), ...(reader?.claudeVersion ? { harnessVersion: reader.claudeVersion } : {}),
        commandReader: reader?.attached ? "attached" : "not-attached", channel: channel ? "active" : "off",
      } }).catch(() => {});
      if (reader?.attached || channel) {
        failureSince = undefined;
        if (conditionSet && agent.connected && agent.status !== "working") {
          conditionSet = false;
          void agent.setCondition(null).catch(() => {});
        }
        return;
      }
      const reason = reader?.reason ?? "the command reader did not attach and Claude channel admission is off";
      failureSince ??= Date.now();
      if (agent.connected) {
        conditionSet = true;
        void agent.setCondition({ code: "failed", source: "claude-idle-wake", message: reason, since: failureSince }).catch(() => {});
      }
    },
  };
}

/** Arm the worker's bounded reader diagnostic and return its teardown. */
export function armManagedWakeReport(report: () => void): () => void {
  const timer = setTimeout(report, 15_000);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Attach wake reconciliation to the reader and return its teardown. */
export function watchManagedWake(feed: CommandFeed, wake: () => WakePolicy | undefined, report: () => void): () => void {
  return feed.watch(() => { wake()?.commandReaderChanged(); report(); });
}
