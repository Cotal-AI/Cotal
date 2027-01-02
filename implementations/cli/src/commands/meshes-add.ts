import { statSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { join, resolve } from "node:path";
import { mkSecretDir, probeConnect, slowConnectWithin, token, writeSecretFileAtomic, type SpaceAuth } from "@cotal-ai/core";
import {
  assertPinnedFetchUrl,
  authDir,
  canonicalRoot,
  classifyJoinTarget,
  codeSpan,
  findCotalRoot,
  findMesh,
  findPreparedSpace,
  getCurrent,
  homeCotalDir,
  listSpaceAccounts,
  loadSpaceAuth,
  openSpaceNames,
  personaDir,
  pinnedFetch,
  pinnedRegistrationFetch,
  PinnedFetchRefused,
  JoinRefusal,
  preflightCode,
  preflightTarget,
  readNatsInfoGreeting,
  PREFLIGHT_CONFIRM_TIMEOUT_MS,
  recordMesh,
  setAdoptedCurrent,
  SPACE_NAME_MAX,
  spaceNameTooLong,
  userAuthStateDir,
  type Check,
  type DialPolicy,
  type JoinTarget,
  type MeshEntry,
  type MeshTarget,
  type PreflightFailure,
  type RefusalCode,
  type UserBundle,
} from "@cotal-ai/workspace";
// The bundle validator and the pinned fetch live in the workspace package so a manager start can
// run the same policy refresh a launch does. Re-exported here because registration is where the
// CLI's callers and the consumer-contract smokes look for them.
export { assertPinnedFetchUrl, checkBundleDocument, checkServer, checkUserBundle, pinnedFetch, pinnedFetchProbe, tlsIntent, type Check, type UserBundle } from "@cotal-ai/workspace";

/**
 * The rules behind `cotal meshes add`, as decisions rather than side effects.
 *
 * There are two front ends — the flag form (`--server …`, what scripts and agents drive) and the
 * guided form (a bare `cotal meshes add` on a terminal) — and they must agree on every question:
 * what a usable broker URL is, what a usable root is, which mode the broker actually enforces,
 * whether the trust composes. A second copy of any of those inside the wizard is precisely the
 * drift this file exists to prevent, so each rule lives here once, returns a {@link Check}, and the
 * front ends decide only how to *present* a failure: exit with the sentence, or offer a way out.
 */

const bad = (message: string, code: RefusalCode): Check<never> => ({ ok: false, message, code });

/** The cost of the copy every "copy the mesh's auth here" recovery asks the operator to make.
 *
 *  It is one shared constant because there are five such instructions and the review found four of
 *  them saying only "credentials". A directory that composes for an auth mesh carries the account
 *  SIGNING SEED, so the machine holding it can mint any identity in the space: the honest word is
 *  authority, not credentials, and the operator hears it at the moment they are told to copy
 *  rather than only in a guide they may never open. */
const CA_COST =
  ". Note: that directory carries the space's account signing seed, so any machine holding it can mint" +
  " any identity in the space until the signing key is rotated and every credential re-minted. Copy it" +
  " only to machines you would trust with the whole mesh.";
/** What a static-auth space needs from a machine that should not hold its signing seed. Registering
 *  the space here needs that seed, so the refusals name this instead of a mode the broker refuses. */
const SEEDLESS =
  " To use the space from here without its signing seed, ask its owner for a credential minted with" +
  " `cotal auth mint` where the space runs, and pass it with `--creds <file> --server <url>`.";
const good = <T>(value: T): Check<T> => ({ ok: true, value });

/** Is this path a directory? `existsSync` is not the question: a regular FILE named `.cotal` would
 *  pass it and record a root whose `.cotal/auth` and `.cotal/agents` can never exist. `statSync`
 *  follows symlinks, so a symlinked project dir keeps working. */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A space name that starts with `-` reads as an option, so `--space <name>`, `use <name>` and the
 *  child processes a stack starts cannot pass it. */
export function checkSpaceFlagValue(space: string): Check<string> {
  return space.startsWith("-")
    ? { ok: false, message: `✗ the space name "${space}" starts with "-", so it cannot be passed as a flag value`, code: "USAGE_INVALID", remedy: "choose a name that starts with a letter, digit or underscore" }
    : good(space);
}

/** A name `space create` refuses cannot be registered either: a space starts only under one native
 *  routing token, and {@link checkSpaceFlagValue} applies too. */
export function checkSpaceName(space: string): Check<string> {
  const flag = checkSpaceFlagValue(space);
  if (!flag.ok) return flag;
  if (token(space) !== space)
    return { ok: false, message: `✗ a space name is 1 to ${SPACE_NAME_MAX} letters, digits, underscores or hyphens, which \`cotal up\` needs to start it`, code: "USAGE_INVALID", remedy: "choose a name of only letters, digits, underscores and hyphens" };
  return good(space);
}

/**
 * May this machine send its credentials to that address?
 *
 * Registering a mesh is how a machine joins a broker it does not run, and every later command then
 * dials that address with an agent credential in the CONNECT line. NATS sends the initial INFO in
 * plaintext and unauthenticated, so an on-path attacker forges one that does not set
 * `tls_required` and reads the credential; the client side is the only fence. The address class
 * and the RECORDED TLS INTENT together are the gate: see {@link classifyJoinTarget} for the
 * ranges, why hostnames need required TLS, and why RFC1918 is refused in both modes.
 *
 * `policy.tlsRequired` is the strictness this registration will record — sourced from `--tls` or
 * a `tls://` scheme ({@link tlsIntent}) — and it is what the dial will ENFORCE, because the
 * candidate target and the written record carry the same value and preflight requires the
 * handshake off it.
 *
 * This is a SAFETY rule, not a liveness check, which is why it sits with {@link checkServer} above
 * the `--force` branch rather than inside it. `--force` exists to register a mesh that is *down*
 * right now; it must not double as permission to ship credentials across an untrusted network,
 * where there is nothing to verify later and no error to come back and fix.
 */
export function checkDialPolicy(server: string, policy: DialPolicy): Check<JoinTarget> {
  try {
    return good(classifyJoinTarget(server, policy));
  } catch (e) {
    // An address that is not a broker URL is invalid input; one this policy will not dial is a refusal.
    const malformed = e instanceof JoinRefusal && (e.code === "not-a-url" || e.code === "bad-scheme" || e.code === "no-host");
    const remedy = e instanceof JoinRefusal ? e.remedy : undefined;
    return { ok: false, message: `✗ ${(e as Error).message}`, code: malformed ? "USAGE_INVALID" : "UNSUPPORTED", ...(remedy ? { remedy } : {}) };
  }
}

/** Where this mesh's local trust + personas live. An explicit path must be an existing directory
 *  (the record's whole job is to point at `.cotal/auth` and `.cotal/agents` under it). With no
 *  flag, the nearest genuine project up-tree — and `findCotalRoot` returns its STARTING directory
 *  when it finds none, so the inferred case must prove the `.cotal` is really there. */
export function checkRoot(flag: string | undefined, cwd: string): Check<string> {
  if (flag) {
    const dir = resolve(flag);
    try {
      if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return good(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return { ok: false, code: code === "EACCES" || code === "EPERM" ? "PERMISSION_DENIED" : "TARGET_UNAVAILABLE",
        message: "✗ this account could not inspect the registration root", remedy: `check access to ${codeSpan(dir)} and its parent directories, then retry` };
    }
    return { ok: false, code: "USAGE_INVALID", message: "✗ --root must name an existing directory", remedy: `pass an existing folder instead of ${codeSpan(dir)}; for an open space it may be empty` };
  }
  const root = findCotalRoot(cwd);
  if (!isDir(join(root, ".cotal")) || canonicalRoot(join(root, ".cotal")) === canonicalRoot(homeCotalDir()))
    return bad("✗ --root <dir> is required outside a mesh project - it is the folder whose .cotal/agents holds the space's personas, and for an auth space whose .cotal/auth holds its trust", "USAGE_INVALID");
  return good(root);
}

/** The modes `space add --mode` takes. */
export const SPACE_MODES = ["auth", "open", "user"] as const;
const isSpaceMode = (value: string): value is (typeof SPACE_MODES)[number] => (SPACE_MODES as readonly string[]).includes(value);

/** The recorded auth mode: what the operator said, or what `--root` proves. A root holding this
 *  space's account record means auth; anything else is an open broker. `--mode user` is permitted
 *  IFF the pinned trust was SUPPLIED (`userTrustSupplied`) — the old blanket refusal reasoned
 *  that IdP pins must be established, never guessed, and supplying them (a bundle exported where
 *  the mesh runs, or a confirmed HTTPS discovery document) satisfies exactly that reasoning. Every
 *  add path asks it first, so a space name too long for the local files that carry it is refused here. */
export function checkMode(space: string, root: string, accounts: string[], flag: string | undefined, userTrustSupplied = false): Check<MeshEntry["mode"]> {
  const tooLong = spaceNameTooLong(space);
  if (tooLong) return bad(`✗ ${tooLong}; nothing was written`, "USAGE_INVALID");
  if (flag !== undefined && !isSpaceMode(flag))
    return bad(`✗ --mode must be auth, open or user (got "${flag}")`, "USAGE_INVALID");
  if (flag === "user" && !userTrustSupplied)
    return bad(`✗ --mode user needs its pinned trust SUPPLIED, never guessed - a user-auth space carries IdP pins (issuer, audience, login URL) established where the mesh runs. Pass --user-auth-file <bundle.json> exported there, or --from <https://…/.well-known/cotal-mesh> to fetch, review and confirm them`, "USAGE_INVALID");
  if (flag === "user") return good("user");
  const mode = flag ?? (accounts.includes(space) ? "auth" : "open");
  if (mode === "auth" && !accounts.includes(space))
    return bad(`✗ --mode auth needs "${space}"'s trust material under ${authDir(root)}${accounts.length ? ` (it holds "${accounts.join('", "')}")` : " (it holds none)"} - copy the mesh's account + creds there, or point --root at where they already are` + CA_COST + SEEDLESS, "DEPENDENCY_UNAVAILABLE");
  return good(mode);
}

/** For an AUTH registration the root must yield trust that actually COMPOSES. An account record on
 *  disk only proves the space was known here: `loadSpaceAuth` still returns undefined when the
 *  broker record or the signing material is missing, and recording that as `auth` produces a record
 *  whose probe ran credlessly and whose every later use fails at resolution. */
export function checkTrust(mode: MeshEntry["mode"], root: string, space: string): Check<SpaceAuth | undefined> {
  if (mode !== "auth") return good(undefined);
  const auth = loadSpaceAuth(authDir(root), space);
  return auth
    ? good(auth)
    : bad(`✗ "${space}" has an account record under ${authDir(root)} but its trust does not compose (the broker record or signing material is missing) - copy the mesh's full .cotal/auth from where it runs` + CA_COST + SEEDLESS, "DEPENDENCY_UNAVAILABLE");
}

/** Budget for the credless mode probe. Generous on purpose: a slow answer must not be read as "the
 *  broker is open" (it is only ever read as `ok` vs a reason), and this runs once, at registration,
 *  where a second of patience is cheaper than a wrong record. */
const MODE_PROBE_TIMEOUT_MS = 5_000;

/** What the broker ENFORCES, asked with no credential at all.
 *
 *  A NATS broker with no auth configured accepts a CONNECT that carries credentials and ignores
 *  them — so "my creds were accepted" says nothing about enforcement, and recording `auth` off that
 *  promises JWT/ACL protection that is not there. An auth broker refuses a bare connect; an open
 *  one lets us straight in. */
export async function probeEnforcement(server: string): Promise<"auth" | "open" | "unreachable"> {
  const bare = await probeConnect(server, { timeoutMs: MODE_PROBE_TIMEOUT_MS });
  if (bare.ok) return "open";
  // An inferred auth-required read only the greeting, not a refusal, so it does not verify a
  // registration.
  return bare.reason === "auth-required" && !bare.inferred ? "auth" : "unreachable";
}

/** The claimed mode must match what the broker actually enforces, in both directions. The USER
 *  arm reads the refusal as the evidence: a user-mode target has no probe credential by design,
 *  so a credless probe against a user-auth broker reporting auth-required IS the pass — the one
 *  fact a bare connect can prove about a broker whose admission runs through the callout. */
export function checkEnforcement(mode: MeshEntry["mode"], enforces: "auth" | "open" | "unreachable", server: string, space: string, root: string, { recheck }: RegistrationCheckOptions = { recheck: false }): Check<void> {
  if (mode === "auth" && enforces === "open")
    return bad(`✗ the broker at ${server} accepts unauthenticated connections, so it cannot be registered as an auth mesh - it enforces no credentials; register it \`--mode open\`, or point --server at the authenticated broker for "${space}"`, "CONFLICT");
  if (mode === "open" && enforces === "auth") {
    const held = spacesAtRoot(root);
    const others = held.ok ? held.value.filter((s) => s !== space) : [];
    if (recheck) return {
      ok: false,
      code: others.length ? "DEPENDENCY_UNAVAILABLE" : "CONFLICT",
      message: `the broker at ${server} requires auth, but "${space}" is registered in open mode`,
      remedy: `restore the broker at ${server} to its recorded open mode, then rerun the check unchanged`,
    };
    if (others.length) return {
      ok: false, code: "DEPENDENCY_UNAVAILABLE", message: "✗ the broker requires auth, but this folder holds trust for a different space",
      remedy: `${authDir(root)} holds the trust for "${others.join('", "')}", not "${space}"; register the intended space at ${server} under its own name with the root that holds its trust`,
    };
    return bad(`✗ the broker at ${server} requires auth, so it cannot be registered as an open mesh - copy that mesh's account + creds under ${authDir(root)} and re-run with --mode auth` + CA_COST + SEEDLESS, "CONFLICT");
  }
  if (mode === "user" && enforces === "open")
    return bad(`✗ the broker at ${server} accepts unauthenticated connections, so it cannot be registered as a user-auth mesh - user auth means the broker REFUSES a bare connect and admits only exchanged bearers; check that the bundle's server points at the user-auth broker for "${space}"`, "CONFLICT");
  if (mode === "user" && enforces === "unreachable")
    return bad(`✗ no broker answered at ${server} - a user-auth registration is verified by the broker's own auth-required refusal, so it cannot be recorded while the broker is unreachable`, "TARGET_UNAVAILABLE");
  return good(undefined);
}

/** {@link checkEnforcement} against what {@link probeEnforcement} finds at `server`. A refusal because
 *  no broker answered says why, as {@link verifyTarget} does; `what` names the input that gave the
 *  address. */
export async function checkEnforcementAt(mode: MeshEntry["mode"], server: string, space: string, root: string, what: string): Promise<Check<void>> {
  const enforces = await probeEnforcement(server);
  const check = checkEnforcement(mode, enforces, server, space, root);
  return !check.ok && enforces === "unreachable" ? (await unreachableAt(server, what)) ?? check : check;
}

// ---- the user arm: supplied pinned trust ----------------------------------------------------

/** The issuer a space's exchange answers /health with — the auth daemon's own token issuer, a
 *  stable URN derived from the space (auth's `spaceIssuer`), deliberately NOT the IdP issuer:
 *  the IdP names who vouches for humans, this names the exchange minting for the space. The cli
 *  package carries no runtime dependency on @cotal-ai/auth, so the derivation is restated here
 *  and the user-bundle smoke pins the two against each other across the package boundary. */
export function userExchangeIssuer(space: string): string {
  return `urn:cotal:auth:${space}`;
}

/** The user arm of trust composition: the pinned exchange must ANSWER, and answer as itself.
 *  `/health` must report the pinned issuer (a base that answers with a foreign issuer is a
 *  different authority, however reachable) and `/jwks` must serve a non-empty key set (the
 *  verification material the pins promise). Nothing here trusts the response beyond consistency
 *  with the pins the operator supplied. */
export async function verifyUserExchange(base: string, issuer: string, purpose: "registration" | "spawn-enrollment"): Promise<Check<void>> {
  const read = purpose === "registration" ? pinnedRegistrationFetch : pinnedFetch;
  const url = (p: string) => new URL(p, base.endsWith("/") ? base : `${base}/`).toString();
  // The exchange base is a PIN. It must be an https URL (or loopback), and neither probe below
  // may be redirected off it — otherwise the "pinned" exchange is whatever a 302 chooses.
  try {
    const badBase = assertPinnedFetchUrl(new URL(base), `the pinned exchange at ${base}`);
    if (badBase) return bad(`✗ ${badBase}`, "UNSUPPORTED");
  } catch {
    return bad(`✗ the bundle's pinned exchange endpoint ${JSON.stringify(base)} is not a URL`, "SCHEMA_INVALID");
  }
  let health: { ok?: boolean; issuer?: string };
  try {
    const res = await read(url("health"), `the pinned exchange at ${base}`);
    if (!res.ok) return bad(`✗ the pinned exchange at ${base} answered /health with ${res.status} - it is not serving as the bundle promises`, "TARGET_UNAVAILABLE");
    health = (await res.json()) as never;
  } catch (e) {
    if (e instanceof PinnedFetchRefused) return bad(`✗ ${e.message}`, "UNSUPPORTED");
    return bad(`✗ the pinned exchange at ${base} did not answer /health (${(e as Error).message}) - the bundle's endpoint must be reachable to register against it`, "TARGET_UNAVAILABLE");
  }
  if (health.issuer !== issuer)
    return bad(`✗ the exchange at ${base} answers for issuer ${JSON.stringify(health.issuer)} but the bundle pins ${JSON.stringify(issuer)} - a different issuer is a different authority; nothing was registered`, "CONFLICT");
  try {
    const res = await read(url("jwks"), `the pinned exchange at ${base}`);
    if (!res.ok) return bad(`✗ the pinned exchange at ${base} answered /jwks with ${res.status}`, "TARGET_UNAVAILABLE");
    const jwks = (await res.json()) as { keys?: unknown[] };
    if (!Array.isArray(jwks.keys) || jwks.keys.length === 0)
      return bad(`✗ the pinned exchange at ${base} serves an empty /jwks - it holds no verification keys for the trust the bundle pins`, "CONFLICT");
  } catch (e) {
    if (e instanceof PinnedFetchRefused) return bad(`✗ ${e.message}`, "UNSUPPORTED");
    return bad(`✗ the pinned exchange at ${base} did not answer /jwks (${(e as Error).message})`, "TARGET_UNAVAILABLE");
  }
  return good(undefined);
}

/** Land the sentinel and write the remote user entry — ONE writer for both front ends, so the
 *  wizard cannot drift from the flag form on what a remote record looks like. The sentinel blob
 *  goes into a 0600 file under the entry's own root (its space-scoped user-auth state dir) and
 *  the record carries the PATH: the registry document is echoed by `cotal meshes` and `status`,
 *  and secret material must never ride a file that gets printed. */
export function persistRemoteUserEntry(
  space: string,
  server: string,
  root: string,
  bundle: UserBundle,
  tlsRequired: boolean,
  overlayConsent: boolean,
): ReturnType<typeof writeRecord> {
  return writeRecord(remoteUserEntry(space, server, root, bundle, tlsRequired, overlayConsent));
}

/** {@link persistRemoteUserEntry} without the selection: lands the sentinel and returns the entry
 *  to record. */
export function remoteUserEntry(space: string, server: string, root: string, bundle: UserBundle, tlsRequired: boolean, overlayConsent: boolean): MeshEntry {
  const dir = userAuthStateDir(root, space);
  mkSecretDir(dir);
  const sentinelCredsPath = join(dir, "sentinel.creds");
  writeSecretFileAtomic(sentinelCredsPath, bundle.sentinelCreds);
  return {
    space,
    server,
    root,
    mode: "user",
    origin: "manual",
    ...(tlsRequired ? { tlsRequired: true } : {}),
    ...(overlayConsent ? { unencryptedOverlay: true } : {}),
    ...(bundle.policy ? { policy: bundle.policy } : {}),
    userAuth: { ...bundle.userAuth, remote: true, sentinelCredsPath },
    ts: new Date().toISOString(),
  };
}

/** The target this registration would resolve to. `flag-server` is the source that can never
 *  classify as a prune — nothing is recorded yet, so no entry may be blamed for a failure. */
export function candidateTarget(space: string, server: string, root: string, mode: MeshEntry["mode"], auth: SpaceAuth | undefined, tlsRequired: boolean): MeshTarget {
  return {
    root,
    server,
    space,
    mode,
    // The SAME source the dial policy read ({@link tlsIntent}) — the decision the old comment here
    // reserved for the dial-policy work, now taken. A candidate that probed non-strict while the
    // record it vouched for said strict would verify a connection the record's own dials refuse;
    // carrying the real intent means `meshes add tls://…` against a plaintext broker is a REFUSAL
    // at registration, not a surprise at the first spawn.
    tlsRequired,
    ...(auth ? { auth } : {}),
    personaRoot: personaDir(root),
    source: "flag-server",
  };
}

/** The registration-time wording for a failed probe. Deliberately NOT the shared preflight copy:
 *  that speaks to a mesh already in the registry ("stale entry", "re-run `cotal up`"), and here
 *  nothing is recorded yet — the operator is being told what to fix in the command they just ran. */
export function verifyFailureMessage(kind: PreflightFailure, space: string, server: string, root: string, pid?: number): string {
  switch (kind) {
    case "auth-unsupported":
      return `✗ the NATS server at ${server} does not enforce the recorded authentication - enable Cotal authentication or check the broker address`;
    case "jetstream-unsupported":
      return `✗ the NATS server at ${server} does not have JetStream enabled - enable JetStream or check the broker address`;
    case "non-nats-listener":
      return pid === undefined ? `✗ a non-NATS listener holds ${server} - stop it or choose another broker address`
        : `✗ the broker address ${server} is held by stopped process ${pid}, which is not a NATS server. Free that address or choose another broker address.`;
    case "unreachable":
      return `✗ no broker answered at ${server} - check the address and that the mesh is up on that machine`;
    case "creds-rejected":
    case "registry-creds-rejected":
      return `✗ the broker at ${server} rejected the credentials for "${space}" under ${authDir(root)} - re-mint them where the mesh runs, or check that --server points at that mesh`;
    case "open-wants-auth":
    case "registry-open-now-auth":
      return `✗ the broker at ${server} requires auth, but nothing under ${authDir(root)} covers "${space}" - copy the mesh's account + creds there and re-run with --mode auth` + CA_COST + SEEDLESS;
    case "stale-auth":
      return `✗ the credentials for "${space}" under ${authDir(root)} have EXPIRED - re-mint them where the mesh runs (the broker itself is up)`;
    case "tls-unsupported":
      return `✗ the listener at ${server} does not offer the required TLS - check the address and configure TLS on the broker`;
    case "tls-trust":
      return `✗ the broker at ${server} requires TLS but this client could not complete the handshake (untrusted or missing CA?) - set \`NODE_EXTRA_CA_CERTS\` to the issuing CA for a private CA, then re-run`;
    case "slow-link":
      return `✗ the broker at ${server} accepted the connection but is not answering: the connect did not complete within ${PREFLIGHT_CONFIRM_TIMEOUT_MS / 1000}s - nothing was registered; retry, and if it keeps happening, check that the broker process is not stopped or overloaded`;
    case "broker-stopped":
      return `✗ the broker at ${server} is served by process ${pid}, which is stopped, so it accepts the connection and never answers - nothing was registered; resume it with kill -CONT ${pid} and run this again`;
    case "address-held":
      return `✗ the broker at ${server} refused the connection for "${space}" under ${authDir(root)}, and another registered space names that address - nothing was registered; run \`cotal space\` to see which space holds it, then register "${space}" at the address its own broker serves`;
  }
}

interface RegistrationCheckOptions { recheck: boolean }

/** Probe the candidate for real (liveness + credentials), after {@link checkEnforcement} has
 *  settled what the broker is. */
export async function verifyTarget(target: MeshTarget, options?: RegistrationCheckOptions): Promise<Check<void>> {
  const r = await preflightTarget(target);
  if (r.ok) return good(undefined);
  return (r.kind === "unreachable" && (await unreachableAt(target.server, "--server", options))) || bad(verifyFailureMessage(r.kind, target.space, target.server, target.root, r.pid), preflightCode(r.kind));
}

export { openSpaceNames };

/** A bare connection alone cannot establish that an open broker serves this space. */
export async function checkOpenSpace(server: string, name: string, tlsRequired: boolean, options?: RegistrationCheckOptions): Promise<Check<void>> {
  let served: string[];
  try { served = await openSpaceNames(server, tlsRequired); }
  catch {
    return {
      ok: false, code: "TARGET_UNAVAILABLE", message: `the broker at ${server} answered, but the spaces it serves could not be read`,
      remedy: options?.recheck ? "check that JetStream is available on that broker, then retry" : `retry, or pass --force to add "${name}" unchecked`,
    };
  }
  if (served.includes(token(name))) return good(undefined);
  return {
    ok: false, code: "TARGET_NOT_FOUND",
    message: served.length ? `the broker at ${server} serves no space named "${name}"; it serves ${served.map((space) => `"${space}"`).join(", ")}` : `the broker at ${server} serves no space yet, so "${name}" is not running there`,
    remedy: options?.recheck ? `start or restore "${name}" on that broker, then retry`
      : served.length ? `add one of those names, or pass --force to add "${name}" before it starts there` : `pass --force to add "${name}" unchecked, or start the space on that broker first`,
  };
}

/** The {@link verifyTarget} sentence for a TLS broker at `server` whose certificate this machine
 *  cannot verify, or `undefined` when that is not why it gave no answer. The guided form asks this
 *  before it knows the space or root, so the check carries no credentials and names neither. The
 *  greeting is read first, so an address where no TLS broker greets costs one short read rather
 *  than the confirm budget. */
export async function tlsTrustFailure(server: string): Promise<string | undefined> {
  if ((await readNatsInfoGreeting(server))?.tls_required !== true) return undefined;
  const r = await preflightTarget(candidateTarget("", server, "", "open", undefined, true));
  return !r.ok && r.kind === "tls-trust" ? verifyFailureMessage(r.kind, "", server, "") : undefined;
}

/** Budget for each probe of an address that answered no broker under the scheme it was given. */
const SCHEME_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_PORTS: Readonly<Record<string, number>> = { nats: 4222, tls: 4222, ws: 80, wss: 443 };

/** Why no broker answered at a single `server` address: nothing took a connection at its port, or a
 *  broker answers there under another scheme, which the remedy names. `undefined` for an address
 *  this cannot take apart, such as a list, so the general sentence stands. */
async function unreachableAt(server: string, what: string, { recheck }: RegistrationCheckOptions = { recheck: false }): Promise<Check<never> | undefined> {
  if (server.includes(",")) return undefined;
  let url: URL;
  try { url = new URL(server.includes("://") ? server : `nats://${server}`); } catch { return undefined; }
  const scheme = url.protocol.slice(0, -1);
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[scheme];
  if (port === undefined || !url.hostname) return undefined;
  const at = `${url.hostname}:${port}`;
  const refused = (message: string, remedy: string): Check<never> => ({ ok: false, message: `✗ ${message}`, code: "TARGET_UNAVAILABLE", remedy });
  const answer = await portAnswer(url.hostname.replace(/^\[|\]$/g, ""), port);
  if (answer === "unresolved")
    return refused(`no broker answered at ${server}: the host name ${url.hostname} does not resolve`, recheck ? `restore DNS resolution for ${url.hostname}, then retry` : `check the host name in ${what}`);
  if (answer === "silent")
    return refused(`no broker answered at ${server}: nothing accepted a connection at ${at}`, `check that the mesh is up and listening on port ${port} of ${url.hostname}${recheck ? ", then retry" : ", or pass --server with the port it listens on"}`);
  const restore = `restore the broker listener at ${server} with its recorded transport, then rerun the check unchanged`;
  // A websocket route keeps its path, which a TCP address cannot have.
  const route = url.pathname === "/" ? "" : url.pathname;
  const schemes = ["nats", "tls", "ws", "wss"].filter((other) => !route || other.startsWith("ws"));
  for (const other of schemes) {
    if (other === scheme) continue;
    const candidate = `${other}://${at}${other.startsWith("ws") ? route : ""}`;
    const probe = await probeConnect(candidate, { timeoutMs: SCHEME_PROBE_TIMEOUT_MS });
    if (!probe.ok && probe.reason !== "auth-required") continue;
    const plain = (scheme === "tls" || scheme === "wss") && (other === "nats" || other === "ws") ? ", without TLS" : "";
    return refused(`no broker answered at ${server}, but one answers at ${candidate}${plain}`, recheck ? restore : `run it again with --server ${candidate}`);
  }
  return refused(`no broker answered at ${server}: something accepted the connection at ${at}, but no broker answered there as ${schemes.slice(0, -1).join(", ")} or ${schemes.at(-1)}`, recheck ? restore : `check that ${what} names the broker's own address and port`);
}

/** Whether anything accepts a TCP connection at `host:port`: `silent` when the port refuses or does
 *  not answer in time, `unresolved` when the host name does not resolve. */
function portAnswer(host: string, port: number): Promise<"accepted" | "silent" | "unresolved"> {
  return new Promise((done) => {
    const socket = netConnect({ host, port, ...slowConnectWithin(SCHEME_PROBE_TIMEOUT_MS) });
    const finish = (answer: "accepted" | "silent" | "unresolved") => { socket.destroy(); done(answer); };
    socket.setTimeout(SCHEME_PROBE_TIMEOUT_MS, () => finish("silent"));
    socket.once("connect", () => finish("accepted"));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOTFOUND" || error.code === "EAI_AGAIN" ? "unresolved" : "silent"));
  });
}

/** Write the record. Returns whether it became the default — same policy as `cotal up`: adopt only
 *  when there is no usable one, and never silently redirect a default that still resolves. */
export function writeRecord(entry: MeshEntry): { adoptedCurrent: boolean; keptCurrent?: string } {
  const cur = getCurrent();
  const usableCurrent = cur && (findMesh(cur) || findPreparedSpace(cur)) ? cur : undefined; // compute before recording
  recordMesh(entry);
  if (!usableCurrent) {
    setAdoptedCurrent(entry.space);
    return { adoptedCurrent: true };
  }
  return { adoptedCurrent: false, ...(usableCurrent !== entry.space ? { keptCurrent: usableCurrent } : {}) };
}

/**
 * The spaces this root holds account records for — the candidates a guided registration offers,
 * and the evidence the mode is inferred from.
 *
 * An enumeration failure is REPORTED, never flattened to "none". `listSpaceAccounts` throws when
 * the auth dir cannot be read (EACCES, a corrupt record), and treating that as an empty inventory
 * would infer `open` for a root whose trust merely could not be read — recording a credless connect
 * against a mesh whose credentials are sitting right there, unreadable. The pre-refactor call let
 * that throw reach the operator; so does this.
 */
export function spacesAtRoot(root: string): Check<string[]> {
  try {
    return good(listSpaceAccounts(authDir(root)));
  } catch (e) {
    return bad(`✗ ${authDir(root)} cannot be read (${(e as Error).message}) - repair or remove the unreadable account record before registering against this folder`, "DEPENDENCY_UNAVAILABLE");
  }
}
