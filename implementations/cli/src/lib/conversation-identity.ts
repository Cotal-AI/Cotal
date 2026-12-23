import {
  assertLifecycleToken, canonicalJson, checkConversationApprovalDecision, conversationGrant, principalKey,
  type ConversationApprovalDecision, type ConversationGrant, type ConversationSelection, type SignedInSpace,
} from "@cotal-ai/core";
import { checkUserBundle, discoveryDocumentUrl, pinnedFetch, type MeshTarget, type UserBundle } from "@cotal-ai/workspace";

export interface ConversationAuthority {
  url: string;
  bundle: UserBundle;
  /** The authority advertises selection v1, so a request may carry a {@link ConversationSelection}. */
  selection: boolean;
  /** The authority also takes and answers selection v2, so a new request may carry `selectionVersions`. */
  selectionV2: boolean;
  /** The authority advertises connection approval v1: a person decides every new request. */
  approval: boolean;
  /** The authority advertises conversation suggestions v1, so a creation request may carry `suggested`. */
  suggestions: boolean;
  resume?: boolean;
}

/** Discover without human proof, then bind every returned trust pin to the selected registration. */
export async function discoverConversationAuthority(target: Pick<MeshTarget, "space" | "server" | "tlsRequired" | "userAuth">, signal?: AbortSignal): Promise<ConversationAuthority> {
  const pinned = target.userAuth;
  if (!pinned?.endpoints?.url) throw new Error("the selected mesh has no pinned user-auth exchange");
  const url = discoveryDocumentUrl(new URL(pinned.endpoints.url));
  secureUrl(url.href);
  const timeout = AbortSignal.timeout(5_000);
  const response = await fetch(url, { redirect: "manual", credentials: "omit", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) throw new Error(`conversation identity discovery answered HTTP ${response.status}; no identity was requested`);
  const raw = await response.text();
  const checked = checkUserBundle(raw);
  if (!checked.ok) throw new Error("conversation identity discovery returned an invalid registration");
  const bundle = checked.value;
  if (bundle.space !== target.space || bundle.server !== target.server || bundle.tlsRequired !== target.tlsRequired ||
      bundle.userAuth.provider !== pinned.provider || bundle.userAuth.idp.url !== pinned.idp.url || bundle.userAuth.idp.issuer !== pinned.idp.issuer ||
      bundle.userAuth.idp.audience !== pinned.idp.audience || bundle.userAuth.endpoints.url !== pinned.endpoints.url)
    throw new Error("conversation identity discovery changed the selected registration's trust pins");
  const capabilities = JSON.parse(raw)?.cloudCapabilities;
  const capability = capabilities?.conversationIdentity;
  if (capability?.version !== 1 || typeof capability.url !== "string")
    throw new Error("the selected mesh does not advertise conversation identity v1; no identity was requested");
  const authority = secureUrl(capability.url);
  if (authority.origin !== url.origin || authority.pathname !== `/api/spaces/${encodeURIComponent(target.space)}/conversation-identities` || authority.search)
    throw new Error("conversation identity authority does not name the selected origin and space");
  return { url: authority.href, bundle, selection: capabilities?.conversationIdentitySelection?.version === 1,
    selectionV2: capabilities?.conversationIdentitySelection?.version === 1 && capabilities?.conversationIdentitySelectionV2?.version === 2,
    approval: capabilities?.connectionApproval?.version === 1, suggestions: capabilities?.conversationIdentitySuggestions?.version === 1, resume: capabilities?.conversationResume?.version === 1 };
}

/** A signed-in space with the hosted connector its discovery document advertises, read the way
 *  `meshes add --from` reads that document. Only version 1 with an HTTPS URL is a hosted connector. */
export async function signedInSpace(target: Pick<MeshTarget, "space" | "userAuth">): Promise<SignedInSpace> {
  const { space } = target;
  try {
    const exchange = target.userAuth?.endpoints?.url;
    if (!exchange) throw new Error("its registration pins no exchange");
    const response = await pinnedFetch(discoveryDocumentUrl(new URL(exchange)).href, "its discovery document");
    if (!response.ok) throw new Error(`its discovery document answered HTTP ${response.status}`);
    let doc: { space?: unknown; cloudCapabilities?: { hostedConnector?: { version?: unknown; url?: unknown } } } | null;
    try { doc = JSON.parse(await response.text()); }
    catch { throw new Error("its discovery document is not JSON"); }
    if (doc?.space !== space) throw new Error("its discovery document names another space");
    const hosted = doc.cloudCapabilities?.hostedConnector;
    if (hosted === undefined) return { space };
    let url: URL | undefined;
    try { url = hosted?.version === 1 && typeof hosted.url === "string" ? secureUrl(hosted.url) : undefined; }
    catch { url = undefined; }
    if (!url) throw new Error("its hosted connector is not version 1 with a canonical HTTPS URL");
    return { space, hostedConnector: url.href };
  } catch (error) {
    return { space, unread: (error as Error).message };
  }
}

export interface ConversationMaterial {
  v: 1;
  requestId: string;
  space: string;
  owner: string;
  actor: string;
  lifecycleUid: string;
  grant: ConversationGrant;
  policy?: { events?: "required"; eventPayloads?: "withheld" };
  sentinelCreds: string;
  exchangeUrl: string;
  retire: { url: string };
  /** The person's recorded decision. `null` or absent only for an identity issued before approval. */
  approval?: ConversationApprovalDecision | null;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid conversation identity response");
  return value as Record<string, unknown>;
}

function secureUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.href !== value)
    throw new Error("conversation identity URL must be canonical HTTPS without userinfo or a fragment");
  return url;
}

/** A successful HTTP status is not authority: require the exact pins and exactly the grant the
 *  person approved. When `approval` is not required, for an identity requested before approval, an
 *  answer may carry no decision; its grant is then the one the request implies: the selection's, or
 *  the own-event-only grant without one. `approval.id` binds a decision to the pending approval the
 *  client saw. An approval in selection version 2 is taken only when the request said that it reads one. */
export function checkConversationMaterial(
  value: unknown, authority: ConversationAuthority, requestId: string, selection?: ConversationSelection,
  approval?: { required: true; id?: string; selectionV2?: boolean }, use: "connect" | "retire" = "connect",
): ConversationMaterial {
  const body = object(value);
  const known = ["v", "requestId", "space", "owner", "actor", "lifecycleUid", "grant", "policy", "sentinelCreds", "exchangeUrl", "retire", "approval"];
  if (Object.keys(body).some((key) => !known.includes(key)) || body.v !== 1 || body.requestId !== requestId ||
      body.space !== authority.bundle.space || typeof body.owner !== "string" || typeof body.actor !== "string" ||
      !/^pa_[a-z2-7]{26}$/.test(body.actor) || typeof body.lifecycleUid !== "string")
    throw new Error("conversation identity response does not match the saved request");
  principalKey(body.owner, body.actor);
  assertLifecycleToken(body.lifecycleUid);
  const principal = { owner: body.owner, actor: body.actor };
  if (body.approval === undefined || body.approval === null) {
    if (approval) throw new Error("conversation identity was issued without a recorded approval");
    if (canonicalJson(object(body.grant)) !== canonicalJson(conversationGrant(principal, selection)))
      throw new Error(selection ? "conversation identity grant is not the exact grant its selection asked for"
        : "conversation identity grant is not the exact own-event-only grant");
  } else {
    const decision = checkConversationApprovalDecision(body.approval);
    if (approval?.id !== undefined && decision.id !== approval.id) throw new Error("conversation identity names another approval than the one requested");
    if (decision.approved.v === 2 && !approval?.selectionV2) throw new Error("conversation identity was approved in selection version 2, which this request did not ask for");
    if (canonicalJson(object(body.grant)) !== canonicalJson(conversationGrant(principal, decision.approved)))
      throw new Error("conversation identity grant is not the exact grant the person approved");
  }
  // Ending an exact lifecycle does not adopt its event policy. Every grant and trust pin still binds it.
  if (use === "connect" && canonicalJson(body.policy ?? null) !== canonicalJson(authority.bundle.policy ?? null))
    throw new Error("conversation identity response changed the selected event policy");
  if (body.sentinelCreds !== authority.bundle.sentinelCreds || body.exchangeUrl !== authority.bundle.userAuth.endpoints.url)
    throw new Error("conversation identity response changed the sentinel or exchange pin");
  const retire = object(body.retire);
  if (Object.keys(retire).length !== 1 || typeof retire.url !== "string") throw new Error("conversation identity has no exact retirement URL");
  const expected = new URL(`${authority.url}/${body.actor}`);
  expected.searchParams.set("lifecycleUid", body.lifecycleUid);
  if (secureUrl(retire.url).href !== expected.href) throw new Error("conversation identity retirement names another lifecycle");
  return body as unknown as ConversationMaterial;
}

/** How many refused items one refusal line names. */
const REFUSED_SHOWN = 8;

/** The items a 409 says exceed the caller's own access, as one bounded line, or undefined when the
 *  answer is not that refusal. The authority wrote nothing for such a request. */
export function selectionRefusal(status: number, value: unknown): string | undefined {
  if (status !== 409 || !value || typeof value !== "object") return undefined;
  const body = value as Record<string, unknown>;
  if (body.error !== "selection exceeds your own access" || !Array.isArray(body.refused) || !body.refused.length) return undefined;
  const text = (value: unknown) => JSON.stringify(typeof value === "string" ? value.slice(0, 160) : "");
  const items = body.refused.slice(0, REFUSED_SHOWN).map((entry) => {
    const { kind, item } = (entry ?? {}) as { kind?: unknown; item?: unknown };
    if (kind === "channel" && item && typeof item === "object") {
      const { channel, access } = item as { channel?: unknown; access?: unknown };
      return `channel ${text(channel)} (${access === "read-post" ? "read-post" : "read"})`;
    }
    return `${kind === "role" ? "role" : "capability"} ${text(item)}`;
  });
  const more = body.refused.length - items.length;
  return `the selection exceeds your own access: ${items.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Only a request-bound, terminal name refusal proves that this unissued request can be dropped. */
export function nameTakenRefusal(status: number, value: unknown, requestId: string): boolean {
  if (status !== 409 || !value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  const keys = ["v", "requestId", "status", "error"];
  if (Object.keys(body).length !== keys.length || keys.some((key) => !Object.hasOwn(body, key)) ||
      body.v !== 1 || body.requestId !== requestId || body.status !== "refused" || body.error !== "name-taken") return false;
  return true;
}

/** An older name conflict explains the refusal but does not prove that the saved request is terminal. */
export function legacyNameTakenRefusal(status: number, value: unknown): boolean {
  if (status !== 409 || !value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  return body.error === "name-taken" && Object.keys(body).every((key) => ["error", "reason", "agentsUrl"].includes(key));
}

/** A request-bound, terminal agent-cap refusal. Only this versioned answer proves that a replay
 *  cannot issue later. Display our explanation and pinned action URLs, never server prose. */
export function agentCapRefusal(status: number, value: unknown, authority: ConversationAuthority, requestId: string): string | undefined {
  if (status !== 409 || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  const known = ["v", "requestId", "status", "error", "message", "cap", "tier", "limit", "current", "upgradeUrl", "agentsUrl"];
  if (Object.keys(body).some((key) => !known.includes(key)) || body.v !== 1 || body.requestId !== requestId ||
      body.status !== "refused" || body.error !== "agent-cap" || body.cap !== "agents" ||
      !Number.isSafeInteger(body.limit) || (body.limit as number) < 1 ||
      !Number.isSafeInteger(body.current) || (body.current as number) < (body.limit as number)) return undefined;
  const action = (value: unknown): string | undefined => {
    if (typeof value !== "string" || value.length > 2048 || /[\s\x00-\x1f\x7f]/.test(value)) return undefined;
    try {
      const url = secureUrl(value);
      return url.origin === new URL(authority.url).origin ? url.href : undefined;
    } catch { return undefined; }
  };
  const agents = action(body.agentsUrl);
  const upgrade = body.upgradeUrl === null ? null : action(body.upgradeUrl);
  if (!agents || upgrade === undefined) return undefined;
  return `You have ${body.current} agents counted in this space; the per-person limit is ${body.limit}. No identity was issued. ` +
    `Manage or revoke agents you no longer need: ${agents}. Offline agents may still be resumable; do not revoke them just because they are offline.` +
    (upgrade ? ` Compare plans or upgrade for a higher limit: ${upgrade}.` : "") +
    " After changing capacity, connect again to start a new approval request.";
}

/** Older authorities supplied only this fixed cap sentence. Explain it without printing arbitrary
 *  error text, but do not treat it as proof of a terminal request or discard recovery state. */
export function legacyAgentCapRefusal(status: number, value: unknown): string | undefined {
  if (status !== 409 || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).length !== 1 || typeof body.error !== "string") return undefined;
  const match = /^you already have ([1-9][0-9]{0,8}) agents enrolled, which is the per-person limit in this space\. Revoke one you are not using and try again\.$/.exec(body.error);
  return match ? `This space's per-person limit of ${match[1]} enrolled agents has been reached. Manage unused agents or compare plans at this space's website; the original request was retained because this authority did not confirm a terminal refusal` : undefined;
}

/** The phase a retirement reached, `terminal` once it is complete. Pending, malformed and unconfirmed
 *  retirement all keep the saved identity for an exact retry. */
export function conversationRetirementPhase(status: number, value: unknown, material: ConversationMaterial): string {
  const body = object(value);
  if (body.v !== 1 || body.actor !== material.actor || body.lifecycleUid !== material.lifecycleUid)
    throw new Error("conversation retirement response does not match the saved lifecycle");
  if (status === 200 && body.complete === true && body.phase === "terminal") return "terminal";
  if (status === 202 && body.complete === false && typeof body.phase === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(body.phase) && body.phase !== "terminal")
    return body.phase;
  throw new Error("conversation retirement is unconfirmed; its saved identity was retained");
}
