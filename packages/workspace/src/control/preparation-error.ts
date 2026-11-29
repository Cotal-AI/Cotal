import { isStreamNotFound } from "@cotal-ai/core";
import { TimeoutError } from "@nats-io/transport-node";
import type { MeshTarget } from "../mesh-target.js";
import { CommandFailure } from "../output.js";
import { localStackRoot, spaceStreamsAbsent, spaceStreamsExpected } from "../space-streams.js";

/** The broker passed preflight after preparation failed. A timeout does not say whether a write committed. */
export function controlPreparationError(error: unknown, target: Pick<MeshTarget, "space" | "mode">): unknown {
  if (error instanceof TimeoutError)
    return new CommandFailure("refused", "TARGET_UNAVAILABLE", "timed out preparing access for this manager request; the request was not sent", {
      target: { space: target.space }, cause: error, remedy: "Check the connection to this space's broker and its JetStream health before retrying.",
    });
  if (isStreamNotFound(error) && spaceStreamsExpected(target.space, target.mode)) return spaceStreamsAbsent(target.space, localStackRoot(target.space));
  return error;
}
