import { controlCall, type ControlEndpoint } from "@cotal-ai/core";

const MAX_REPLY_BYTES = 16 * 1024;

export interface ClaudeWakeStatus {
  connectorVersion: string;
  channelActive: boolean;
  commandReaderAttached: boolean;
  commandReaderAwaiting: boolean;
  claudeVersion?: string;
  commandReaderReason?: string;
}

export const CLAUDE_WAKE_STATUS_MAX_WAIT_MS = 1_000;
export const CLAUDE_WAKE_PROOF_FROM_LAUNCH_MS = 35_000;
const SEAT_OVER_WAIT_MS = 2_000;

/** Read non-secret Claude idle-wake capability facts from its authenticated local control endpoint. */
export async function controlWakeStatus(endpoint: ControlEndpoint, timeoutMs = CLAUDE_WAKE_STATUS_MAX_WAIT_MS): Promise<ClaudeWakeStatus> {
  const raw = await controlCall(endpoint, { op: "wake-status" }, { timeoutMs, maxReplyBytes: MAX_REPLY_BYTES });
  let reply: Record<string, unknown>;
  try { reply = JSON.parse(raw) as Record<string, unknown>; }
  catch { throw new Error("idle-wake status returned malformed JSON"); }
  if (reply.ok !== true || typeof reply.connectorVersion !== "string" || !reply.connectorVersion ||
      typeof reply.channelActive !== "boolean" || typeof reply.commandReaderAttached !== "boolean" ||
      typeof reply.commandReaderAwaiting !== "boolean" ||
      (reply.claudeVersion !== undefined && typeof reply.claudeVersion !== "string") ||
      (reply.commandReaderReason !== undefined && typeof reply.commandReaderReason !== "string"))
    throw new Error("idle-wake status returned invalid fields");
  return {
    connectorVersion: reply.connectorVersion,
    channelActive: reply.channelActive,
    commandReaderAttached: reply.commandReaderAttached,
    commandReaderAwaiting: reply.commandReaderAwaiting,
    ...(typeof reply.claudeVersion === "string" ? { claudeVersion: reply.claudeVersion } : {}),
    ...(typeof reply.commandReaderReason === "string" ? { commandReaderReason: reply.commandReaderReason } : {}),
  };
}

/** Tell a managed Claude seat what its startup watch established about Channel admission. */
export async function setControlWakeChannel(endpoint: ControlEndpoint, active: boolean): Promise<boolean> {
  const raw = await controlCall(endpoint, { op: "wake-channel", active }, { timeoutMs: CLAUDE_WAKE_STATUS_MAX_WAIT_MS, maxReplyBytes: MAX_REPLY_BYTES });
  let reply: Record<string, unknown>;
  try { reply = JSON.parse(raw) as Record<string, unknown>; }
  catch { throw new Error("idle-wake channel update returned malformed JSON"); }
  if (reply.ok !== true || typeof reply.active !== "boolean")
    throw new Error(typeof reply.error === "string" && reply.error ? reply.error : "idle-wake channel update was refused");
  return reply.active;
}

/** Apply Channel admission and prove it by read-back, including when the update reply was lost. */
export async function reconcileControlWakeChannel(endpoint: ControlEndpoint, active: boolean): Promise<ClaudeWakeStatus> {
  let updateError: string | undefined;
  try {
    const applied = await setControlWakeChannel(endpoint, active);
    if (applied !== active) updateError = `the connector answered Channel ${applied ? "active" : "off"}`;
  } catch (error) { updateError = error instanceof Error ? error.message : String(error); }
  const status = await controlWakeStatus(endpoint).catch((error: unknown) => {
    const readError = error instanceof Error ? error.message : String(error);
    throw new Error(`Channel state is unconfirmed after its update${updateError ? ` (${updateError})` : ""}: ${readError}`);
  });
  if (status.channelActive !== active)
    throw new Error(`Channel state is unconfirmed after its update${updateError ? ` (${updateError})` : ""}: status still reports ${status.channelActive ? "active" : "off"}`);
  if (updateError !== undefined && !/closed before a proven reply|timed out/.test(updateError))
    throw new Error(`Channel state is unconfirmed after its update (${updateError}): status reports ${active ? "active" : "off"}, but the connector refused the update`);
  return status;
}

/** Wait within the launch's existing 35-second outcome window for a reader to attach or refuse. A
 *  seat that is being stopped or whose program ended ends the wait, since no reader will attach to it. */
export async function awaitControlWakeStatus(endpoint: ControlEndpoint, deadline: number, over: () => boolean): Promise<ClaudeWakeStatus | undefined> {
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0 || over()) return undefined;
    const status = await controlWakeStatus(endpoint, Math.min(left, CLAUDE_WAKE_STATUS_MAX_WAIT_MS)).catch(() => undefined);
    if (status?.commandReaderAttached || status?.commandReaderReason) return status;
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))));
  }
}

/** Give a wake check that failed a moment to learn that the seat is over. A program that ends breaks its control
 *  connection before its runtime reports the end. */
export async function awaitSeatOver(over: () => boolean): Promise<void> {
  for (const until = Date.now() + SEAT_OVER_WAIT_MS; !over() && Date.now() < until;)
    await new Promise((resolve) => setTimeout(resolve, 50));
}

/** One unsupported cause and its one operator action. */
export function claudeWakeRemedy(reason: string): string {
  if (/older than 2\.1\.330/.test(reason)) return `${reason}. Upgrade Claude Code to 2.1.330 or later`;
  if (/Windows/.test(reason)) return `${reason}. Use a macOS or Linux host for this managed seat`;
  if (/Channel state is unconfirmed|did not accept the startup Channel state/.test(reason))
    return `${reason}. Restart the managed seat; if this repeats, update Cotal so the Manager and connector use the same control protocol`;
  return `${reason}. Enable Claude Code modules and reopen the seat`;
}
