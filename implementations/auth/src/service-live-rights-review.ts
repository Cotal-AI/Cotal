import type { IncomingMessage, ServerResponse } from "node:http";
import { EpEnvelopeError } from "@cotal-ai/core";
import { deriveOwnerForIdpSubject } from "./derive.js";
import { verifyIdpToken } from "./idp.js";
import { findInteractiveActor } from "./ledger.js";
import { assertLiveRightsTarget, type LiveRightsTarget } from "./live-rights-records.js";
import type { LiveRightsEdit } from "./live-rights.js";
import { readJsonBody, REFUSAL_STATUS, refuseCapability, RequestBodyError, send } from "./service-http.js";
import type { HandlerCtx } from "./service.js";

const noStore = { "cache-control": "no-store" };
type Context = Pick<HandlerCtx, "badCaps" | "bridgeIdp" | "cap" | "dir" | "liveRights" | "ownerSecret" | "space">;

function parseReviewBody(raw: unknown, space: string, operation: "review" | "edit") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RequestBodyError(400, "Invalid live rights request.");
  const body = raw as { idpToken?: unknown; target?: unknown; edit?: unknown };
  if (Object.keys(body).sort().join(",") !== (operation === "edit" ? "edit,idpToken,target" : "idpToken,target") ||
      typeof body.idpToken !== "string" || !body.idpToken || !body.target || typeof body.target !== "object" || Array.isArray(body.target) ||
      Object.keys(body.target).sort().join(",") !== "actor,lifecycleUid,owner" ||
      (operation === "edit" && (!body.edit || typeof body.edit !== "object" || Array.isArray(body.edit))))
    throw new RequestBodyError(400, "Invalid live rights request.");
  const target = { ...body.target, space } as LiveRightsTarget;
  try { assertLiveRightsTarget(target); }
  catch { throw new RequestBodyError(400, "Invalid live rights lifecycle."); }
  return { target, idpToken: body.idpToken, edit: body.edit as LiveRightsEdit };
}

export async function handleLiveRightsReview(req: IncomingMessage, res: ServerResponse, ctx: Context, operation: "review" | "edit"): Promise<void> {
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });
  if (req.headers.origin !== undefined) return send(res, 403, { error: "browser-origin requests are not served here" });
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return send(res, 415, { error: "content-type must be application/json" });
  if (req.headers.authorization !== `Bearer ${ctx.cap}`) return refuseCapability(res, ctx, "missing/invalid exchange capability");
  if (!ctx.liveRights) return send(res, 503, { code: "unavailable", error: "Live rights is unavailable.", outcome: "not-executed" }, noStore);
  let body: ReturnType<typeof parseReviewBody>;
  try { body = parseReviewBody(await readJsonBody(req), ctx.space, operation); }
  catch (error) {
    if (error instanceof RequestBodyError) return send(res, error.status, { code: "bad-request", error: error.message, outcome: "not-executed" }, noStore);
    return send(res, 400, { code: "bad-request", error: "Invalid live rights request.", outcome: "not-executed" }, noStore);
  }
  let owner: string;
  try {
    const signedIn = await verifyIdpToken(body.idpToken, ctx.bridgeIdp);
    if (signedIn.exp * 1_000 <= Date.now()) throw new Error("The sign-in proof expired.");
    owner = deriveOwnerForIdpSubject(ctx.ownerSecret, ctx.bridgeIdp.issuer, signedIn.sub);
  } catch {
    return send(res, 403, { code: "permission-denied", error: "A signed-in person is required.", outcome: "not-executed" }, noStore);
  }
  try {
    const actor = "cli";
    const row = findInteractiveActor(ctx.dir, owner, actor);
    if (!row?.lifecycleUid) return send(res, 403, { code: "permission-denied", error: "The person has no current interactive grant.", outcome: "not-executed" }, noStore);
    const person = { kind: "person" as const, owner, actor, lifecycleUid: row.lifecycleUid };
    const result = operation === "review" ? await ctx.liveRights.review(body.target, person) : await ctx.liveRights.edit(body.target, person, body.edit);
    return send(res, 200, result, noStore);
  } catch (error) {
    if (error instanceof EpEnvelopeError) return send(res, REFUSAL_STATUS[error.code] ?? 503,
      { code: error.code, error: error.message, outcome: error.outcome ?? "not-executed" }, noStore);
    return send(res, 503, { code: "unavailable", error: "Live rights could not be verified.", outcome: "unknown" }, noStore);
  }
}
