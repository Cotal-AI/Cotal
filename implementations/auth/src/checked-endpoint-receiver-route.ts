import type { IncomingMessage, ServerResponse } from "node:http";
import { assertNonce, checkedEndpointUnavailable, EpEnvelopeError, isContractDigest, parseCheckedEndpointAdvertisement, parseEndpointReply } from "@cotal-ai/core";
import type { checkedEndpointAuthority } from "./checked-endpoint-authority.js";
import type { UserTokenIssuer } from "./issuer.js";
import { send } from "./service-http.js";
import { validateUserToken } from "./token.js";

const noStore = { "cache-control": "no-store" };

export async function handleCheckedReceiver(raw: unknown, req: IncomingMessage, res: ServerResponse,
  authority: ReturnType<typeof checkedEndpointAuthority>, issuer: UserTokenIssuer, space: string, refuse: () => void): Promise<void> {
  const { request, proof } = raw as { request?: Record<string, unknown>; proof?: Record<string, unknown> };
  if (Object.keys(raw as object).sort().join() !== "proof,request" || !request || request.operation !== "checked-receiver" ||
      !proof || Object.keys(proof).sort().join() !== "kind,token" || proof.kind !== "service-access" || typeof proof.token !== "string" ||
      !proof.token || proof.token.length > 64 * 1024) return send(res, 400, { error: "invalid checked receiver envelope" }, noStore);
  const token = await validateUserToken(proof.token, { issuer: issuer.issuer, audience: space, key: issuer.localKeySet() }).catch(() => undefined);
  if (!token) return refuse();
  let receiver;
  try { receiver = await authority.receiver(token); } catch { return refuse(); }
  const { action, handoff, digest, reply } = request, keys = Object.keys(request).sort().join();
  if (action === "poll" && keys === "action,commands,operation") {
    const abort = new AbortController(), closed = () => abort.abort();
    res.once("close", closed);
    try { return send(res, 200, { data: await receiver.poll(parseCheckedEndpointAdvertisement(request.commands), abort.signal) }, noStore); }
    catch { return send(res, 503, { failure: checkedEndpointUnavailable().toEpError() }, noStore); }
    finally { res.off("close", closed); }
  }
  try {
    if (req.aborted || res.destroyed || typeof handoff !== "string") throw new Error("invalid handoff");
    assertNonce(handoff);
    if (action === "dispatch" && keys === "action,digest,handoff,operation" && isContractDigest(digest)) await receiver.dispatch(handoff, digest);
    else if (action === "effect" && keys === "action,handoff,operation") await receiver.effect(handoff);
    else if (action === "reply" && keys === "action,handoff,operation,reply") await receiver.reply(handoff, parseEndpointReply(reply));
    else return send(res, 400, { error: "invalid checked receiver action" }, noStore);
    return send(res, 200, { data: null }, noStore);
  } catch (error) {
    const failure = error instanceof EpEnvelopeError && error.outcome ? error : checkedEndpointUnavailable();
    return send(res, 503, { failure: failure.toEpError() }, noStore);
  }
}
