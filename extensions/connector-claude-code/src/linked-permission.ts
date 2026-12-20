/**
 * A linked conversation's tool permission, held on that session's own control endpoint.
 *
 * A conversation the person started themselves and joined with `cotal_connect` carries no launch
 * material, so the relay would answer nothing and Claude's dialog would be the only reader. While
 * such a conversation holds a connection whose agent endpoint serves a prompt desk, its host writes
 * control material for that one session; this reads it, hands the relay the endpoint to hold the
 * permission on, and builds Claude's hook output here from the reply.
 *
 * The host's reply is a closed shape and is never printed as it stands. A field this module does
 * not know, a prompt or a digest that is not the one this hook sent, an answer it already used, an
 * answer for a tool that asks no questions, or a chosen value the question never offered all leave
 * the decision to Claude's own dialog. Only allow and deny cross; a permission rule, a settings
 * change and an "always allow" have no spelling here at all. An approved plan is an allow that hands
 * `ExitPlanMode` the input this hook holds, unchanged.
 */
import { randomBytes } from "node:crypto";
import type { PersonalRelay } from "@cotal-ai/connector-core/relay";
import { readPromptMaterial, type PromptMaterial } from "./native-binding.js";
import { callDigest, permissionDecision } from "./permission-wire.js";
import { answeredInput, checkedAnswers } from "./question-prompt.js";

/** The longest deny message this hook prints, in code points: the bound the prompt desk puts on an
 *  answer's note, counted the way the desk's schema counts it, so every note the desk accepts reaches
 *  Claude. */
const DENY_MESSAGE_MAX_CODE_POINTS = 2000;

/** How many code points `text` holds, as JSON Schema's `maxLength` counts them. */
const codePoints = (text: string): number => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};
/** The one tool whose input an answer may change, and the only one a reply may carry values for. */
const QUESTION_TOOL = "AskUserQuestion";
/** The tool whose approval hands Claude its own input back as `updatedInput`. */
const PLAN_TOOL = "ExitPlanMode";

/** Claude's hook output for one proven reply, or undefined when the reply is not this hook's answer. */
function decisionFrom(reply: string, sent: { prompt: string; digest: string; tool: string; input: unknown }): Record<string, unknown> | undefined {
  let body: unknown;
  try {
    body = JSON.parse(reply);
  } catch {
    return undefined;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const answer = body as Record<string, unknown>;
  if (answer.prompt !== sent.prompt || answer.digest !== sent.digest) return undefined;
  const spare = new Set(Object.keys(answer));
  for (const field of ["prompt", "digest", "decision"]) if (!spare.delete(field)) return undefined;
  if (answer.decision === "deny") {
    const message = answer.message;
    if (!spare.delete("message") || spare.size > 0) return undefined;
    if (typeof message !== "string" || message === "" || codePoints(message) > DENY_MESSAGE_MAX_CODE_POINTS) return undefined;
    return permissionDecision({ behavior: "deny", message });
  }
  if (answer.decision !== "allow") return undefined;
  if (spare.size === 0) return permissionDecision({ behavior: "allow" });
  if (spare.has("plan")) {
    if (answer.plan !== true || spare.size > 1 || sent.tool !== PLAN_TOOL) return undefined;
    return permissionDecision({ behavior: "allow", updatedInput: sent.input });
  }
  if (!spare.delete("values") || spare.size > 0 || sent.tool !== QUESTION_TOOL) return undefined;
  const values = checkedAnswers(sent.input, answer.values);
  if (!values) return undefined;
  return permissionDecision({ behavior: "allow", updatedInput: answeredInput(sent.input, values) });
}

/**
 * The endpoint a linked conversation's `PermissionRequest` is held on, or undefined for every other
 * event and for a session with no live material. Windows serves no prompts yet, so there this
 * answers nothing and Claude's dialog decides, as before.
 */
export const linkedPermission = (event: unknown): PersonalRelay | undefined => {
  const ev = event as { hook_event_name?: unknown; session_id?: unknown; transcript_path?: unknown; tool_name?: unknown; tool_input?: unknown } | null;
  if (process.platform === "win32" || ev?.hook_event_name !== "PermissionRequest") return undefined;
  const { session_id: session, transcript_path: transcript, tool_name: tool } = ev;
  if (typeof session !== "string" || typeof transcript !== "string" || typeof tool !== "string" || !tool) return undefined;
  let material: PromptMaterial;
  try {
    material = readPromptMaterial(session, transcript);
  } catch {
    return undefined; // no binding, no material, or material for another session: the dialog decides
  }
  const sent = { prompt: randomBytes(16).toString("hex"), digest: callDigest(tool, ev.tool_input), tool, input: ev.tool_input };
  let used = false;
  return {
    endpoint: { path: material.socket, token: material.key, version: material.version },
    request: { prompt: sent.prompt, digest: sent.digest },
    output: (reply) => {
      if (used) return "";
      used = true;
      const decision = decisionFrom(reply, sent);
      return decision ? JSON.stringify(decision) : "";
    },
  };
};
