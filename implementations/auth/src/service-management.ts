/** Private loopback only. No credential or service lifecycle operation is issued here. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { assertDerivedOwnerToken, parseServiceAuthorityRequest } from "@cotal-ai/core";
import { deriveOwnerForIdpSubject } from "./derive.js";
import { verifyIdpToken } from "./idp.js";
import { currentServiceAppointment, recordServiceAppointment } from "./service-appointment.js";
import { answerServiceAuthority } from "./service-endpoint-authority.js";
import { parseServiceHostRequest } from "./service-host-contract.js";
import { readJsonBody, refuseCapability, send, sendRequestError } from "./service-http.js";
import type { HandlerCtx } from "./service.js";

export async function handleServiceManagement(req: IncomingMessage, res: ServerResponse, ctx: HandlerCtx): Promise<void> {
  const headers = { "cache-control": "no-store" };
  const deny = () => send(res, 403, { error: "service management refused" }, headers);
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });
  if (req.headers.origin !== undefined) return deny();
  if (!ctx.cap || req.headers.authorization !== `Bearer ${ctx.cap}`) return refuseCapability(res, ctx, "service management requires the local exchange capability");
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return send(res, 415, { error: "application/json required" });
  let raw: unknown;
  try { raw = await readJsonBody(req, 64 * 1024); } catch (e) { return sendRequestError(res, e); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return deny();
  const body = raw as Record<string, unknown>;
  const { space, accountPublicKey, owner, delegate, appointment, idpToken, operation, request, allowSelf } = body;
  const decision = operation === "appoint" || operation === "withdraw";
  const keys = ["accountPublicKey", "appointment", "delegate", "idpToken", "operation", "owner", "space"];
  if (operation === "appoint") keys.push("allowSelf");
  if (!decision) keys.push("request");
  if (Object.keys(body).length !== keys.length || !keys.every(key => Object.hasOwn(body, key)) ||
      space !== ctx.space || accountPublicKey !== ctx.accountPublicKey || typeof owner !== "string" || typeof delegate !== "string" || owner === delegate ||
      typeof appointment !== "string" || !/^[a-f0-9]{32}$/.test(appointment) || typeof idpToken !== "string" || !idpToken) return deny();
  try {
    assertDerivedOwnerToken(owner);
    assertDerivedOwnerToken(delegate);
    const proof = await verifyIdpToken(idpToken, ctx.bridgeIdp);
    const person = deriveOwnerForIdpSubject(ctx.ownerSecret, ctx.bridgeIdp.issuer, proof.sub);
    if (person !== (decision ? owner : delegate)) return deny();
  } catch { return deny(); }
  const binding = { owner, delegate, appointment };
  if (decision) {
    if (operation === "appoint" && (typeof allowSelf !== "boolean" || !ctx.serviceHost || !ctx.serviceAuthority)) return deny();
    try { recordServiceAppointment(ctx, binding, operation === "withdraw" ? "revoke" : { allowSelf: allowSelf === true }); }
    catch { return send(res, 409, { error: "appointment unavailable" }, headers); }
    return send(res, 200, { operation, space, accountPublicKey, ...binding, ...(operation === "appoint" ? { allowSelf } : {}) }, headers);
  }
  if (!ctx.serviceHost || !ctx.serviceAuthority || !request || typeof request !== "object" || Array.isArray(request) ||
      Object.hasOwn(request, "granter") || !currentServiceAppointment(ctx, binding)) return deny();
  if (operation === "status") {
    let status;
    try { status = parseServiceAuthorityRequest(request); } catch { return deny(); }
    if (status.operation !== "status" || status.target.kind !== "instance" || status.space !== space || status.accountPublicKey !== accountPublicKey) return deny();
    const answer = await answerServiceAuthority(ctx.serviceAuthority, status, { kind: "idp", owner });
    if (!currentServiceAppointment(ctx, binding)) return deny();
    return send(res, answer.status, answer.body, headers);
  }
  if (operation !== "manage") return deny();
  let parsed;
  try { parsed = parseServiceHostRequest({ ...request, granter: { kind: "owner", ...binding } }); }
  catch { return deny(); }
  const result = await ctx.serviceHost(parsed);
  if (parsed.operation !== "caller-grant" && parsed.operation !== "caller-revoke" && !currentServiceAppointment(ctx, binding)) return deny();
  return send(res, 200, result, headers);
}
