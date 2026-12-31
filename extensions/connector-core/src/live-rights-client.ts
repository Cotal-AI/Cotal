import type { CotalEndpoint } from "@cotal-ai/core";
import { askLiveRight, BASELINE_DELIVERY_ENDPOINT, canAskLiveRight, undeclaredArg } from "@cotal-ai/core";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const WAIT_MS = 25_000;
const askStatus = z.object({ id: z.string().min(1), state: z.enum(["pending", "approved", "denied", "expired"]),
  revision: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative() });
const ownRights = z.object({ revision: z.number().int().nonnegative(), scope: z.array(z.string()),
  allowSubscribe: z.array(z.string()), allowPublish: z.array(z.string()), ownAsks: z.array(askStatus) });
const answer = z.object({ rights: z.union([ownRights, z.literal("unavailable")]).optional() });
const ASK_RIGHT = "ask-right";
export const ASK_RIGHT_UNAVAILABLE = "This session cannot request access on its current connection.";
export type OwnLiveRights = z.infer<typeof ownRights>;
export type LiveRightsResult = OwnLiveRights | "unavailable" | undefined;
export type LiveRightsAskStatus = z.infer<typeof askStatus>;
export type RequestedRight = { kind: "capability"; capability: "artifacts" | "artifacts-read" | "spawn" | "run" } |
  { kind: "channel"; action: "read" | "post"; channel: string };

export interface LiveRightAskTransport {
  canAsk(endpoint: CotalEndpoint): Promise<boolean>;
  ask(endpoint: CotalEndpoint, input: { rights: RequestedRight[]; reason: string }, signal?: AbortSignal): Promise<LiveRightsAskStatus>;
}

export const brokerLiveRightAsk: LiveRightAskTransport = { canAsk: canAskLiveRight, ask: askLiveRight };

export async function askOwnLiveRight(endpoint: Pick<CotalEndpoint, "invokeService">, input: { rights: RequestedRight[]; reason: string }, signal?: AbortSignal): Promise<LiveRightsAskStatus> {
  const { reply } = await endpoint.invokeService(BASELINE_DELIVERY_ENDPOINT, ASK_RIGHT, input,
    { deadlineMs: 5_000, signal, repairPermission: false });
  if (!reply.ok) throw new Error(ASK_RIGHT_UNAVAILABLE);
  return askStatus.parse(reply.data);
}

export async function readOwnLiveRights(endpoint: Pick<CotalEndpoint, "invokeService">, afterRevision: number | undefined, signal: AbortSignal): Promise<LiveRightsResult> {
  try {
    const request = afterRevision === undefined ? {} : { afterRevision, waitMs: WAIT_MS };
    const { reply } = await endpoint.invokeService(BASELINE_DELIVERY_ENDPOINT, "list", { rights: request },
      { deadlineMs: afterRevision === undefined ? 5_000 : WAIT_MS + 5_000, signal, repairPermission: false });
    if (!reply.ok) return "unavailable";
    return answer.parse(reply.data).rights;
  } catch (error) {
    if (undeclaredArg(error) === "rights") return undefined;
    if (signal.aborted) throw signal.reason;
    return "unavailable";
  }
}

const FIRST_PAUSE_MS = 250;
/** How long {@link watchOwnLiveRights} waits after a question nobody answered. Each one doubles the pause, an answer sets it back. */
export interface RightsQuestionPace { pauseMs: number; longestMs: number }
export const rightsQuestionPace = (longestMs: number): RightsQuestionPace => ({ pauseMs: FIRST_PAUSE_MS, longestMs });

export async function watchOwnLiveRights(
  read: (afterRevision: number | undefined, signal: AbortSignal) => Promise<LiveRightsResult>,
  signal: AbortSignal,
  pace: RightsQuestionPace,
  update: (result: LiveRightsResult) => void | Promise<void>,
): Promise<void> {
  let revision: number | undefined;
  while (!signal.aborted) {
    const result = await read(revision, signal);
    if (signal.aborted) return;
    if (result === undefined) { await update(undefined); return; }
    if (result === "unavailable" || (revision !== undefined && result.revision < revision)) {
      await update("unavailable");
      await delay(pace.pauseMs, undefined, { signal, ref: false });
      pace.pauseMs = Math.min(pace.longestMs, pace.pauseMs * 2);
      continue;
    }
    revision = result.revision;
    pace.pauseMs = FIRST_PAUSE_MS;
    await update(result);
  }
}
