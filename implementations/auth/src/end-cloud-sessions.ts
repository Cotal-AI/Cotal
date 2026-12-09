import { isCotalCloudIdp } from "@cotal-ai/workspace";
import { normalizeIdpUrl } from "./login.js";

/** How long a sign-out waits for Cloud, reply included. Fixed on purpose: the person is waiting, and no setting may stretch it. */
const END_SESSIONS_WAIT_MS = 5_000;

export type EndCloudSessionsOutcome =
  | { readonly kind: "ended"; readonly count?: number }
  | { readonly kind: "refused"; readonly status: number }
  | { readonly kind: "not-reached" }
  | { readonly kind: "not-applicable" };

/** The saved address when it is a Cotal Cloud one. Anything else gets no call, so it is not a failed call. */
function cloudBase(idp: string): string | undefined {
  try {
    const base = normalizeIdpUrl(idp);
    return isCotalCloudIdp(base) ? base : undefined;
  } catch { return undefined; }
}

/** The one place that says how this sign-in proves itself to the route. */
function signInHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function endedCount(res: Response): Promise<number | undefined> {
  try {
    const body = await res.json() as { ended?: unknown };
    return typeof body.ended === "number" && Number.isSafeInteger(body.ended) && body.ended >= 0 ? body.ended : undefined;
  } catch { return undefined; }
}

/** Ask Cotal Cloud to end the app sessions of this sign-in, which stays valid. Called before the computer
 *  forgets the sign-in. One attempt, no body sent, no redirect followed. The route answers 200, 401 or
 *  503; any other status, a redirect included, counts as not reached. An address that is not Cotal Cloud
 *  makes no call and is not applicable, which is not a failure. It never throws, prints or
 *  writes anything: a sign-out finishes the same whatever Cloud, or the network, does. */
export async function endCloudSessions(idp: string, token: string): Promise<EndCloudSessionsOutcome> {
  const base = cloudBase(idp);
  if (base === undefined) return { kind: "not-applicable" };
  try {
    const res = await fetch(`${base}/handoff/sessions/end`, {
      method: "POST",
      redirect: "manual",
      headers: signInHeaders(token),
      signal: AbortSignal.timeout(END_SESSIONS_WAIT_MS),
    });
    if (res.status === 401 || res.status === 503) {
      await res.body?.cancel().catch(() => {});
      return { kind: "refused", status: res.status };
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return { kind: "not-reached" };
    }
    const count = await endedCount(res);
    return count === undefined ? { kind: "ended" } : { kind: "ended", count };
  } catch { return { kind: "not-reached" }; }
}
