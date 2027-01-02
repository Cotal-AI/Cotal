import { isConcreteChannel } from "@cotal-ai/core";
import { z } from "zod";
import { logicPortOf } from "./agent-port-held.js";
import { ASK_RIGHT_UNAVAILABLE, type LiveRightsAskStatus } from "./live-rights-client.js";
import { canSessionAsk, LIVE_RIGHT_ASK_TOOL } from "./session-capabilities.js";
import { err, type CotalToolSpecDecl, type ToolResult } from "./tool-specs-shared.js";

const capability = z.enum(["artifacts", "artifacts-read", "spawn", "run"]);
const right = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("capability"), capability }),
  z.strictObject({ kind: z.literal("channel"), action: z.enum(["read", "post"]), channel: z.string().refine(isConcreteChannel, "Name one concrete channel.") }),
]);

function renderAsk(ask: LiveRightsAskStatus, checkedRevision: number | undefined): ToolResult {
  if (ask.state === "approved" && (checkedRevision === undefined || checkedRevision < ask.revision))
    return { text: `Access request ${ask.id} is waiting for the current rights view.`, structured: { id: ask.id, state: "checking" } };
  return { text: `Access request ${ask.id}: ${ask.state}.`, structured: { ...ask } };
}

export const liveRightAskSpec: CotalToolSpecDecl = {
  name: LIVE_RIGHT_ASK_TOOL,
  title: "Cotal: request access",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description: "Ask for one specific right with a short reason, or check the state of your own request by its ID. A request changes no access until it is approved.",
  schema: {
    right: right.optional().describe("One capability or one read or post action on a concrete channel."),
    reason: z.string().trim().min(1).max(240).optional().describe("A short reason for the person deciding the request."),
    askId: z.string().min(1).max(128).optional().describe("An ID returned for your own request."),
  },
  async run(agent, _config, args: { right?: z.infer<typeof right>; reason?: string; askId?: string }, call) {
    if (!canSessionAsk(agent)) return err(ASK_RIGHT_UNAVAILABLE);
    const port = logicPortOf(agent).call;
    if (args.askId !== undefined && args.right === undefined && args.reason === undefined) {
      const current = port.ownLiveRights();
      if (!current || current === "unavailable") return err("This session's access requests could not be verified.");
      const ask = current.ownAsks.find(entry => entry.id === args.askId);
      return ask ? renderAsk(ask, current.revision) : err("This session has no access request with that ID.");
    }
    if (args.askId !== undefined || !args.right || !args.reason)
      return err("Give one right and a short reason, or give the ID of your own request.");
    try {
      const ask = await port.askLiveRight(args.right, args.reason, call?.signal);
      const current = port.ownLiveRights();
      return renderAsk(ask, current && current !== "unavailable" ? current.revision : undefined);
    }
    catch { return err("This session could not submit the access request."); }
  },
};
