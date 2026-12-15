import { assertUserAuthInfo, findMesh, recordMesh, type MeshEntry, type UserAuthInfo } from "./mesh-registry.js";
import { isCredentialTransportUrl } from "@cotal-ai/core/loopback";
import type { RefusalCode } from "./output.js";

/** A rule's verdict: the value it produced, or the operator-facing sentence explaining the refusal
 *  and, where the rule knows them, the stable code a structured refusal carries and what to run next. */
export type Check<T> = { ok: true; value: T } | { ok: false; message: string; code?: RefusalCode; remedy?: string };
/** A bundle that fails a rule here is invalid input, unless the rule says otherwise. */
const bad = (message: string, code: RefusalCode = "SCHEMA_INVALID"): Check<never> => ({ ok: false, message, code });
const good = <T>(value: T): Check<T> => ({ ok: true, value });

export interface UserBundle {
  space: string;
  server: string;
  tlsRequired: boolean;
  /** The user-auth arm with its exchange endpoint pinned: {@link checkBundleDocument} refuses a
   *  bundle without `endpoints.url`, so the type carries what the check proved. */
  userAuth: UserAuthInfo & { endpoints: NonNullable<UserAuthInfo["endpoints"]> & { url: string } };
  /** Closed registration policy. No other key or value is accepted. */
  policy?: { events?: "required"; eventPayloads?: "withheld" };
  /** The sentinel creds blob. IN THE BUNDLE ONLY — registration lands it in a 0600 file under
   *  the entry's root and records the PATH; the registry document never carries the blob. */
  sentinelCreds: string;
}

/** Validate a user-auth bundle, fail-loud on every missing pin. The `userAuth` arm goes through
 *  {@link assertUserAuthInfo} — the same boundary every provider blob crosses — and additionally
 *  requires the pinned exchange URL: for a remote entry the endpoints are a trust position, not a
 *  convenience, because no local `up` exists to re-derive them. */
export function checkUserBundle(raw: string): Check<UserBundle> {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return bad("✗ the user-auth bundle is not JSON - export it where the mesh runs and pass the file unmodified");
  }
  return checkBundleDocument(doc);
}

/** A fetched discovery document, checked as a user bundle. A body that does not parse is refused
 *  with the URL and content type that answered: the operator holds no file to re-export, and a
 *  catch-all route answering the well-known path with an HTML page is the usual cause. Parsing
 *  decides rather than the content type, because static hosts serve that extensionless path as
 *  `application/octet-stream` or `text/plain`. */
export async function checkDiscoveryDocument(res: Response): Promise<Check<UserBundle>> {
  const raw = await res.text();
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return bad(`✗ ${res.url} answered ${res.status} with ${res.headers.get("content-type") ?? "no content type"}, not the JSON discovery document`, "TARGET_UNAVAILABLE");
  }
  return checkBundleDocument(doc);
}

/** The object checks {@link checkUserBundle} runs after it parses. Callers that already hold the
 *  value use this directly: serialising it first turns an absent value into the not-JSON refusal,
 *  which belongs only to text the caller asked this package to parse. */
export function checkBundleDocument(parsed: unknown): Check<UserBundle> {
  const doc = parsed as Partial<UserBundle> & { userAuth?: unknown };
  if (doc === null || typeof doc !== "object") return bad("✗ the user-auth bundle must be a JSON object");
  if (typeof doc.space !== "string" || !doc.space) return bad("✗ the user-auth bundle names no space");
  if (typeof doc.server !== "string" || !doc.server) return bad("✗ the user-auth bundle names no broker server");
  if (typeof doc.tlsRequired !== "boolean") return bad("✗ the user-auth bundle must state tlsRequired explicitly (true or false) - transport strictness is part of what the export pins");
  let policy: UserBundle["policy"];
  if ((doc as { policy?: unknown }).policy !== undefined) {
    const value = (doc as { policy?: unknown }).policy;
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return bad("✗ the user-auth bundle policy must be an object with exactly policy.events = \"required\"");
    const fields = Object.keys(value as Record<string, unknown>);
    const extra = fields.find((key) => key !== "events" && key !== "eventPayloads");
    if (extra) return bad(`✗ the user-auth bundle policy has unsupported field \"policy.${extra}\"`);
    const p = value as { events?: unknown; eventPayloads?: unknown };
    if (p.events !== undefined && p.events !== "required")
      return bad('✗ the user-auth bundle policy.events must be "required"');
    if (p.eventPayloads !== undefined && p.eventPayloads !== "withheld")
      return bad('✗ the user-auth bundle policy.eventPayloads must be "withheld"');
    if (fields.length === 0) return bad("✗ the user-auth bundle policy is empty");
    policy = { ...(p.events === "required" ? { events: "required" as const } : {}), ...(p.eventPayloads === "withheld" ? { eventPayloads: "withheld" as const } : {}) };
  }
  let userAuth: UserAuthInfo;
  try {
    userAuth = assertUserAuthInfo(doc.userAuth);
  } catch (e) {
    return bad(`✗ user-auth bundle: ${(e as Error).message}`);
  }
  if (!userAuth.endpoints?.url)
    return bad("✗ the user-auth bundle pins no exchange endpoint (userAuth.endpoints.url) - for a remote registration that URL is trust, and it must come from the export, never be guessed");
  const pinned: UserBundle["userAuth"] = { ...userAuth, endpoints: { ...userAuth.endpoints, url: userAuth.endpoints.url } };
  if (userAuth.endpoints.agentProvisioningUrl !== undefined) {
    // The provisioning endpoint receives the login bearer, so it rides the same pinned-fetch
    // scheme rule as every other trust URL in this bundle: https, or a loopback http LITERAL.
    let pu: URL;
    try {
      pu = new URL(userAuth.endpoints.agentProvisioningUrl);
    } catch {
      return bad("✗ the user-auth bundle's agent-provisioning endpoint (userAuth.endpoints.agentProvisioningUrl) is not a URL");
    }
    const refusal = assertPinnedFetchUrl(pu, "the bundle's agent-provisioning endpoint (userAuth.endpoints.agentProvisioningUrl)");
    // The sentence is unmarked, because a pinned-fetch caller classifies the error rather than its
    // text. A bundle check is the other way around: its message is what the front end prints, and
    // every other refusal from this function already carries the glyph.
    if (refusal) return bad(`✗ ${refusal}`, "UNSUPPORTED");
  }
  if (typeof doc.sentinelCreds !== "string" || !doc.sentinelCreds)
    return bad("✗ the user-auth bundle carries no sentinelCreds - the sentinel identity is part of the export");
  return good({ space: doc.space, server: doc.server, tlsRequired: doc.tlsRequired, userAuth: pinned, ...(policy ? { policy } : {}), sentinelCreds: doc.sentinelCreds });
}

const PINNED_FETCH_TIMEOUT_MS = 5_000;
// One-time registration can span a rolling restart. Policy refreshes still use the short deadline.
const REGISTRATION_FETCH_TIMEOUT_MS = 20_000;

/** A pinned fetch that the policy itself refused: a target that is not https (and not a loopback
 *  http literal), or an answer that is a redirect. A transport failure is not one of these: it
 *  escapes as whatever `fetch` threw, so a caller tells a refusal from a failure with `instanceof`
 *  rather than by a character in the message. The message is unmarked; the front end that prints
 *  it adds its own glyph. */
export class PinnedFetchRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PinnedFetchRefused";
  }
}

export function assertPinnedFetchUrl(u: URL, what: string): string | undefined {
  if (isCredentialTransportUrl(u)) return undefined;
  // Name the ACTUAL rule. "must be https://" alone misleads the developer whose local flow used
  // http://localhost: it blames the scheme, when the same scheme on 127.0.0.1 would have passed.
  // A name that does not parse as an IP is a NAME and gets no exception, however it starts —
  // `localhost` included, since a hosts entry or a poisoned lookup can point it anywhere.
  return (
    `${what} must be https:// (got ${u.protocol}//) - the pins this registration adopts cannot be fetched over a channel the network can rewrite` +
    (u.protocol === "http:"
      ? `. Plain http is accepted only for a loopback LITERAL (127.0.0.1, ::1), where nothing leaves this machine - "${u.hostname}" is a name, and a hosts entry or a poisoned lookup could point it anywhere, so use the literal`
      : "")
  );
}

/** The pinned-fetch policy's verdict for ONE url, as data — so a suite can assert WHY a fetch was
 *  refused rather than only that something failed. A cert error, a timeout and a refused redirect
 *  are all "it did not work"; only this distinguishes them. Test seam, no production caller. */
export async function pinnedFetchProbe(target: string): Promise<{ refused: boolean; message: string }> {
  try {
    await pinnedFetch(target, "the pinned exchange");
    return { refused: false, message: "" };
  } catch (e) {
    return { refused: true, message: (e as Error).message };
  }
}

/**
 * One hop, no downgrade, no redirect-following: a fetch that CANNOT be walked off HTTPS.
 *
 * `fetch` follows redirects by default and will happily follow `https://` → `http://`, so a
 * 302 from anyone on the path turns a pinned, encrypted fetch into a plaintext one — and the
 * document being fetched IS the trust being adopted. `redirect: "manual"` stops the hop here;
 * a redirect is then reported as the refusal it is, rather than silently followed.
 *
 * Loopback `http://` stays usable for tests and for an exchange on this machine (nothing leaves
 * the box), which is also what keeps the suites honest without a TLS fixture. Everything else
 * must be `https:`.
 */
export function pinnedFetch(target: string, what: string, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(PINNED_FETCH_TIMEOUT_MS);
  return fetchPinned(target, what, signal ? AbortSignal.any([signal, timeout]) : timeout);
}

/** A single read during registration, never a retry or a policy refresh. */
export function pinnedRegistrationFetch(target: string, what: string): Promise<Response> {
  return fetchPinned(target, what, AbortSignal.timeout(REGISTRATION_FETCH_TIMEOUT_MS));
}

async function fetchPinned(target: string, what: string, signal: AbortSignal): Promise<Response> {
  const u = new URL(target);
  const bad = assertPinnedFetchUrl(u, what);
  if (bad) throw new PinnedFetchRefused(bad);
  const res = await fetch(u, { redirect: "manual", signal });
  if (res.status >= 300 && res.status < 400)
    throw new PinnedFetchRefused(
      `${what} answered ${res.status} (a redirect to ${JSON.stringify(res.headers.get("location") ?? "")}) - a redirect can move a pinned fetch onto plaintext or onto another host, so it is refused rather than followed; publish the document at the pinned URL itself`,
    );
  return res;
}

/** The discovery document under an exchange base. The public exchange face serves
 *  `/.well-known/cotal-mesh` beneath its own base path, so `meshes add --from` and the policy
 *  refresh resolve the same URL from the same base. A base path may itself end in that suffix,
 *  so it is always appended. */
export function discoveryDocumentUrl(base: URL): URL {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/.well-known/cotal-mesh`;
  url.search = "";
  url.hash = "";
  return url;
}

/** How long a trusted policy refresh stays warm. Pinned to the catalog freshness window by the
 *  user-bundle smoke, so the two cannot drift. */
export const POLICY_FRESH_MS = 5_000;

function sameRegistrationTrust(entry: MeshEntry, bundle: UserBundle): boolean {
  const ua = entry.userAuth;
  return entry.mode === "user" && ua !== undefined &&
    entry.space === bundle.space && entry.server === bundle.server && (entry.tlsRequired === true) === bundle.tlsRequired &&
    ua.idp.url === bundle.userAuth.idp.url && ua.idp.issuer === bundle.userAuth.idp.issuer &&
    ua.idp.audience === bundle.userAuth.idp.audience && ua.endpoints?.url === bundle.userAuth.endpoints.url;
}

/**
 * The registration policy in force for a launch, a join, or a manager start on `target`.
 *
 * A manual user-auth registration made before policies existed learns its policy from its own
 * pinned exchange: the same discovery document `meshes add --from` adopts, fetched with the same
 * pinned rules, accepted only when every trust pin matches the recorded entry, and only `policy`
 * is written. This runs where the policy is CONSUMED, after the command's own local refusals,
 * never as a preparation step every command pays: a read-only `status` or `meshes` must not fail
 * on an exchange that is down, and `supervise` must name a `--server` mismatch or a missing login
 * before it dials anything. A refresh that fails once the warm window has expired refuses the
 * operation, because the entry cannot say whether the space requires events.
 */
export async function refreshRegistrationPolicy(target: { space: string; policy?: MeshEntry["policy"] }): Promise<MeshEntry["policy"]> {
  const entry = findMesh(target.space);
  if (!entry || entry.origin !== "manual" || entry.mode !== "user") return target.policy;
  if (entry.policy || !entry.userAuth?.endpoints?.url) return entry.policy ?? target.policy;
  const checkedAt = entry.policyCheckedAt ? Date.parse(entry.policyCheckedAt) : Number.NaN;
  if (Number.isFinite(checkedAt) && Date.now() - checkedAt < POLICY_FRESH_MS) return target.policy;
  let base: URL;
  try {
    base = discoveryDocumentUrl(new URL(entry.userAuth.endpoints.url));
  } catch {
    throw new Error(`manual registration for "${entry.space}" has an invalid pinned exchange URL`);
  }
  const response = await pinnedFetch(base.toString(), `manual registration "${entry.space}" policy refresh at ${entry.userAuth.endpoints.url}`);
  if (!response.ok)
    throw new Error(`manual registration "${entry.space}" policy refresh at ${entry.userAuth.endpoints.url} answered HTTP ${response.status}`);
  const checked = await checkDiscoveryDocument(response);
  if (!checked.ok) throw new Error(`manual registration "${entry.space}" policy refresh: ${checked.message.replace(/^✗ /, "")}`);
  if (!sameRegistrationTrust(entry, checked.value))
    throw new Error(`manual registration "${entry.space}" policy refresh returned different space, broker, transport, or user-auth trust pins`);
  recordMesh({ ...entry, ...(checked.value.policy ? { policy: checked.value.policy } : {}), policyCheckedAt: new Date().toISOString() });
  return checked.value.policy;
}
