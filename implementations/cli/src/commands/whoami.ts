import { resolve } from "node:path";
import { PLUGIN_CHANNEL_ROOT, chatSubjectPrefix, credsClaims, dlvStream, dmStream, importNativeSubjectPermissions, issuedPermitsPattern, parseSubject, principalKey, resolveAuthProvider, type FlagSpec, type FlagValues, type ParsedArgs, type UserAuthStatus } from "@cotal-ai/core";
import { authDir, brokerAddressForDisplay, brokerUrlKey, codeSpan, recordOperationSpace, CLI_USER_ACTOR, CommandFailure, findMesh, hasUserAuthState, isMeshRegistryError, isWorkspaceTargetError, jsonFlag, loadSpaceAuth, MeshTargetError, plainFlag, presentationOf, readCredsFile, recordedRevocation, resolveMeshTarget, serverFlag, spaceFlag, spaceInCreds, userAuthStateDir, workspaceErrorParts, workspaceSecretStore, writeResult, type Cell, type OutputWarning, type Presentation, type Report, type Section } from "@cotal-ai/workspace";
import { registryFailure } from "../lib/registry-errors.js";
import { targetWords } from "../lib/confirmation-required.js";
import { displayCmd, displayRemedy } from "../lib/self-exec.js";
import { showSpaceCommand } from "../lib/space-show-command.js";
import { recordTelemetryError } from "../telemetry.js";

const credsFlag = { name: "creds", type: "string", value: "<file>", description: "report what this credential file may do, from its own claims; no broker is contacted" } as const satisfies FlagSpec;

export const whoamiFlags = [spaceFlag, serverFlag, credsFlag, jsonFlag, plainFlag] as const satisfies readonly FlagSpec[];

/** Every channel, or every capability: what an identity holds when nothing narrows it. */
type Grant = readonly string[] | "all";

/** What `cotal whoami` reports for the selected space: the identity this CLI acts under and what it
 *  may read, post and do. `null` is a grant this machine cannot read; the warnings say why. */
export interface WhoamiResult {
  readonly kind: "identity";
  readonly space: string;
  /** `null` for a prepared space no `up` has started: it has no broker yet. */
  readonly server: string | null;
  /** `null` when no registration here names the server, so its auth mode is not known, and for a
   *  prepared space, which no `up` has given a mode yet. */
  readonly mode: "open" | "auth" | "user" | null;
  /** `false` when `space add --force` registered the space unchecked, so its broker was never seen
   *  to enforce `mode`; `null` when `mode` is. */
  readonly modeChecked: boolean | null;
  readonly identity: {
    /** `open`: the broker authenticates nothing. `space-signer`: this machine holds the space's
     *  signing key and each command mints its own short-lived credential. `no-credential`: it holds
     *  none. `user`: the signed-in user's `cli` actor. `unknown`: a `--server` no registration here
     *  names, with no trust for it in this folder; whoami does not contact the broker. */
    readonly kind: "open" | "space-signer" | "no-credential" | "user" | "unknown";
    readonly principal: string | null;
    readonly owner: string | null;
    readonly actor: string | null;
    readonly subject: string | null;
    readonly loginExpiresAt: string | null;
    /** A signed-in user's grant: `granted`, `not-granted`, or `not-local` when neither a local row
     *  nor an authoritative issuer response is available. `null` otherwise and before sign-in. */
    readonly grant: "granted" | "not-granted" | "not-local" | null;
  };
  readonly read: Grant | null;
  readonly post: Grant | null;
  readonly dms: boolean | null;
  readonly capabilities: Grant | null;
}

/** What `cotal whoami --creds <file>` reports: what a credential file's own claims permit, in the
 *  one space they name. The claims are decoded, not verified, and no broker is contacted; the broker
 *  enforces them. */
export interface WhoamiCredentialResult {
  readonly kind: "credential";
  readonly file: string;
  /** `null` when its permissions name no single space, so read, post and DMs are `null` too. */
  readonly space: string | null;
  /** The profile it was minted with: the user JWT's `name` claim. */
  readonly profile: string | null;
  readonly principal: string | null;
  /** The agent lifecycle its delivery and history grants are keyed to; `null` for a credential
   *  that holds none, such as the observer and admin profiles. */
  readonly lifecycleUid: string | null;
  readonly issuedAt: string | null;
  /** `null` when it carries no expiry. */
  readonly expiresAt: string | null;
  readonly expired: boolean;
  /** When the space's account on this machine revokes the file's key, the revocation time, from
   *  `auth revoke-credential`; `null` when no revocation of it is recorded here. */
  readonly revokedAt: string | null;
  readonly read: Grant | null;
  readonly post: Grant | null;
  /** Direct-message history: every DM in the space, only its own, or none. */
  readonly dms: "all" | "own" | "none" | null;
}

const none = { principal: null, owner: null, actor: null, subject: null, loginExpiresAt: null, grant: null };

/** `cotal whoami`: what this CLI's one-shot identity holds in the selected space. It reads the
 *  registry, login cache and local grant ledger. For a signed-in remote user-auth space it asks the
 *  pinned issuer for the current grant but opens no broker session. With `--creds`, it reports what
 *  that credential file permits instead (see {@link WhoamiCredentialResult}). */
export async function whoami(args: ParsedArgs): Promise<void> {
  const v = args.values as FlagValues<typeof whoamiFlags>;
  const presentation = presentationOf(v);
  if (v.creds !== undefined) {
    if (v.space !== undefined || v.server !== undefined)
      throw new CommandFailure("refused", "USAGE_INVALID", "--creds reports what the credential file permits in the space it names, and contacts no broker, so it takes no --space or --server", { remedy: "run `cotal whoami --creds <file>` on its own" });
    return await whoamiCredential(v.creds, presentation);
  }
  let t: ReturnType<typeof resolveMeshTarget>;
  try { t = resolveMeshTarget(process.cwd(), { server: v.server, space: v.space, reportUnverifiedFolderPrecedence: true }); }
  catch (error) {
    if (isMeshRegistryError(error)) throw registryFailure(error);
    if (!isWorkspaceTargetError(error) || error.code !== "not-started" || v.server !== undefined) throw error;
    const { space, root, rootMissing, stopped, unsettled } = error.details;
    if (space === undefined || root === undefined || rootMissing || hasUserAuthState(root, space, { readOnly: true })) throw error;
    const hint = stopped || unsettled ? workspaceErrorParts({ kind: "target", error }) : undefined;
    return writePrepared(presentation, space, root, hint?.remedy ? `${hint.message} - ${hint.remedy}` : hint?.message,
      stopped !== undefined && unsettled === undefined);
  }
  // A folder whose records name no space is refused by the resolver, so it is never reported as the
  // held default.
  const target = { space: t.space };
  recordOperationSpace(t.space);
  const warnings: OutputWarning[] = [];
  const server = brokerAddressForDisplay(t.server);
  if (server === undefined) throw new CommandFailure("refused", v.server === undefined ? "SCHEMA_INVALID" : "USAGE_INVALID", "the server address cannot be parsed safely; the raw value was not printed", { target });
  const entry = findMesh(t.space);
  const base = { kind: "identity" as const, space: t.space, server, mode: t.mode, modeChecked: !(entry?.unchecked === true && brokerUrlKey(entry.server) === brokerUrlKey(t.server)) };
  let result: WhoamiResult;
  // A `--server` this space is not registered at says nothing about the broker there, and whoami does
  // not contact it. The folder's trust for the space does not reach an address nothing records.
  const registered = v.server === undefined ? undefined : findMesh(t.space);
  if (v.server !== undefined && (registered === undefined || brokerUrlKey(registered.server) !== brokerUrlKey(t.server))) {
    const message = t.mode === "open" && !t.auth
      ? `${server} is not registered here and this folder holds no trust for it; whoami does not contact the broker, so whether it authenticates, and what this identity may do there, is unknown`
      : `${server} is not where ${t.space} is registered here; whoami does not contact the broker, so whether it serves ${t.space}, and what this identity may do there, is unknown`;
    recordTelemetryError("the selected space is not registered at the requested broker address");
    warnings.push({ code: "BROKER_NOT_PROBED", target: { ...target, server }, message });
    result = { ...base, mode: null, modeChecked: null, identity: { kind: "unknown", ...none }, read: null, post: null, dms: null, capabilities: null };
  } else if (t.mode === "open") {
    result = { ...base, identity: { kind: "open", ...none }, read: "all", post: "all", dms: true, capabilities: "all" };
  } else if (t.mode === "auth") {
    result = t.auth
      ? { ...base, identity: { kind: "space-signer", ...none }, read: "all", post: "all", dms: true, capabilities: "all" }
      : { ...base, identity: { kind: "no-credential", ...none }, read: [], post: [], dms: false, capabilities: [] };
  } else {
    let st: UserAuthStatus;
    try {
      st = await resolveAuthProvider().userStatus({ store: workspaceSecretStore(t.root), dir: userAuthStateDir(t.root, t.space), space: t.space, actor: CLI_USER_ACTOR });
    } catch (e) {
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the login for ${t.space} could not be read: ${(e as Error).message}`, { target });
    }
    const signedIn = st.login !== undefined;
    let issuerAuthority: Awaited<ReturnType<ReturnType<typeof resolveAuthProvider>["userCredentials"]>>["authority"];
    let authorityWarning: OutputWarning | undefined;
    if (signedIn && st.grant === undefined) {
      try {
        issuerAuthority = (await resolveAuthProvider().userCredentials({ store: workspaceSecretStore(t.root), dir: userAuthStateDir(t.root, t.space), space: t.space, actor: CLI_USER_ACTOR })).authority;
        if (!issuerAuthority) authorityWarning = { code: "GRANT_NOT_LOCAL", target, message: `the issuer for ${t.space} returned no authoritative grant, so what this identity may read, post and do is unknown here` };
      } catch (error) {
        const code = (error as { code?: unknown } | undefined)?.code;
        authorityWarning = {
          code: code === "refused" ? "GRANT_REFUSED" : "GRANT_UNAVAILABLE",
          target,
          message: code === "refused"
            ? `the issuer for ${t.space} refused to report this identity's grant, so what it may read, post and do is unknown here`
            : `the issuer for ${t.space} could not report this identity's grant, so what it may read, post and do is unknown here`,
        };
      }
    }
    const owner = signedIn ? issuerAuthority?.owner ?? st.owner ?? null : null;
    const currentGrant = issuerAuthority?.grant ?? (st.grant && st.grant !== "not-granted" ? st.grant : undefined);
    const grant = !signedIn ? null : st.grant === "not-granted" ? "not-granted" : currentGrant ? "granted" : "not-local";
    const identity = {
      kind: "user" as const,
      principal: owner === null ? null : `${owner}.${CLI_USER_ACTOR}`,
      owner,
      actor: signedIn ? CLI_USER_ACTOR : null,
      subject: st.login?.sub ?? null,
      loginExpiresAt: st.login ? new Date(st.login.expiresAt * 1000).toISOString() : null,
      grant,
    } as const;
    if (grant === null || grant === "not-granted") result = { ...base, identity, read: [], post: [], dms: false, capabilities: [] };
    else if (currentGrant) result = { ...base, identity, read: [...currentGrant.allowSubscribe], post: [...currentGrant.allowPublish], dms: issuerAuthority?.grant.dmHistory === "own", capabilities: [...currentGrant.scope] };
    else {
      warnings.push(authorityWarning ?? { code: "GRANT_NOT_LOCAL", target, message: `the grant ledger for ${t.space} is not on this machine, so what this identity may read, post and do is unknown here` });
      result = { ...base, identity, read: null, post: null, dms: null, capabilities: null };
    }
  }
  // A mode `space add --force` recorded is what the operator gave, so what it implies is not stated as fact.
  if (result.modeChecked === false) {
    recordTelemetryError("the registered identity mode was not checked against the broker");
    warnings.push({ code: "MODE_NOT_CHECKED", target, message: `${t.space} was added with --force, so its ${t.mode} mode was not checked against the broker; whoami does not contact the broker, so whether it enforces that mode, and what this identity may do there, is unknown` });
  }
  const registeredRead = codeSpan(`cotal whoami${targetWords({ space: t.space })}${presentation === "rich" ? "" : ` --${presentation}`}`);
  writeResult(
    presentation,
    {
      command: "whoami",
      target,
      result,
      completeness: warnings.length ? "partial" : "complete",
      warnings,
      ...(warnings.length ? { partial: result.identity.kind === "unknown"
        ? { message: "whoami could not tell what this identity may do at that address; the warning names why", remedy: registered ? `run ${registeredRead} without --server to read it at the address it is registered at` : "add the space with `cotal space add <name> --server <url> --root <dir>`, which checks the broker, then run `cotal whoami --space <name>`" }
        : result.modeChecked === false
          ? { message: "whoami could not tell whether the broker enforces the registered mode; the warning names why", remedy: `run ${showSpaceCommand(t.space, presentation, displayCmd({ fromAnyFolder: true }))} to check the broker without removing its registration` }
          : { message: "whoami could not read this identity's grant; the warning names why", remedy: "run `cotal whoami` on the machine that hosts the space's auth service" } } : {}),
    },
    (r) => whoamiView(r),
  );
}

/** The channels a credential's allowed subjects reach on the space's chat plane: `all` for the whole
 *  plane, else the channel of each `chat.<owner>.<actor>.<channel>` row. */
function chatChannels(rows: readonly string[], space: string): Grant {
  const chat = chatSubjectPrefix(space);
  const channels: string[] = [];
  for (const row of rows) {
    if (!row.startsWith(chat)) continue;
    const parts = row.slice(chat.length).split(".");
    const channel = parts.slice(2).join(".");
    if (parts.slice(0, 2).includes(">") || channel === ">") return "all";
    if (channel) channels.push(channel);
  }
  return [...new Set(channels)];
}

/** {@link WhoamiCredentialResult} for one credential file, read as every `--creds` file is read. */
async function whoamiCredential(path: string, presentation: Presentation): Promise<void> {
  const file = resolve(path);
  const creds = readCredsFile(file);
  const claims = credsClaims(creds);
  const nats = (claims.nats ?? {}) as NonNullable<typeof claims.nats> & { tags?: unknown };
  const tags = Array.isArray(nats.tags) ? nats.tags.filter((tag): tag is string => typeof tag === "string") : [];
  const tag = (name: string) => tags.find((t) => t.startsWith(`${name}:`))?.slice(name.length + 1);
  const owner = tag("owner"), actor = tag("actor");
  const pub = nats.pub?.allow ?? [], sub = nats.sub?.allow ?? [];
  const space = spaceInCreds(creds) ?? null;
  // Offline claims describe physical subjects, not the current space route. A CHAT wildcard
  // must not swallow a separate plugin grant, or imply one without an explicit row.
  const channels = (direction: "sub" | "pub"): Grant | null => {
    if (space === null) return null;
    const rows = direction === "sub" ? sub : pub;
    const chat = chatChannels(rows, space);
    const plugins: string[] = [];
    for (const row of rows) {
      const parsed = parseSubject(row);
      if (parsed?.kind !== PLUGIN_CHANNEL_ROOT) continue;
      if (direction === "sub") {
        if (parsed.owner !== "*" || parsed.actor !== "*") continue;
      } else if (parsed.owner !== owner || parsed.actor !== actor) continue;
      // Limit native validation to this claim and its exclusions. Other rows may be queue subscriptions.
      const grant = { allow: [row], deny: nats[direction]?.deny ?? [] };
      const permissions = importNativeSubjectPermissions({ [direction]: grant });
      if (issuedPermitsPattern(direction === "sub" ? permissions.subscribe : permissions.publish, row)) plugins.push(parsed.rest);
    }
    return plugins.length ? [...new Set([...(chat === "all" ? [">"] : chat), ...plugins])] : chat;
  };
  let lifecycleUid: string | null = null;
  if (space !== null && owner !== undefined && actor !== undefined) {
    let name: string | undefined;
    try { name = principalKey(owner, actor).name; } catch { name = undefined; }
    const prefix = `$JS.API.CONSUMER.MSG.NEXT.${dlvStream(space)}.dlv_${name}-`;
    const uid = name === undefined ? undefined : pub.find((row) => row.startsWith(prefix))?.slice(prefix.length);
    lifecycleUid = uid !== undefined && /^[a-z0-9]+$/.test(uid) ? uid : null;
  }
  const dm = space === null ? "" : dmStream(space);
  const dms = space === null ? null
    : pub.some((row) => row === `$JS.API.CONSUMER.CREATE.${dm}` || row === `$JS.API.CONSUMER.CREATE.${dm}.>`) ? "all"
    : pub.some((row) => row.startsWith(`$JS.API.CONSUMER.MSG.NEXT.${dm}.dm_`)) ? "own"
    : "none";
  const iso = (seconds: unknown) => typeof seconds === "number" && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null;
  const revokedAt = space === null ? undefined : await recordedRevocation(space, creds);
  const result: WhoamiCredentialResult = {
    kind: "credential",
    file,
    space,
    profile: typeof claims.name === "string" ? claims.name : null,
    principal: tag("principal") ?? null,
    lifecycleUid,
    issuedAt: iso(claims.iat),
    expiresAt: iso(claims.exp),
    expired: typeof claims.exp === "number" && claims.exp * 1000 <= Date.now(),
    revokedAt: iso(revokedAt),
    read: channels("sub"),
    post: channels("pub"),
    dms,
  };
  if (space !== null) recordOperationSpace(space);
  const warnings: OutputWarning[] = space === null
    ? [{ code: "CREDENTIAL_SPACE_UNKNOWN", target: { path: file }, message: `the permissions in ${file} name no single space, so what it may read and post is not known` }]
    : [];
  writeResult(
    presentation,
    {
      command: "whoami",
      target: space === null ? { path: file } : { space, path: file },
      result,
      completeness: warnings.length ? "partial" : "complete",
      warnings,
      ...(warnings.length ? { partial: { message: "whoami could not tell what this credential may read and post; the warning names why", remedy: "pass the credential file as it was issued; `cotal auth mint <label> --out <file>` writes a new one" } } : {}),
    },
    credentialView,
  );
}

const DMS_TEXT: Record<NonNullable<WhoamiCredentialResult["dms"]>, string> = { all: "yes, every DM in the space", own: "its own", none: "no" };

function credentialView(r: WhoamiCredentialResult): Report {
  const unknown: Cell = { text: "unknown", tone: "waiting" };
  const rows: (readonly [string, Cell])[] = [
    ["file", r.file],
    ["space", r.space === null ? unknown : { text: r.space, tone: "selected" }],
    ["profile", r.profile ?? unknown],
    ["principal", r.principal ?? unknown],
    ["lifecycle", r.lifecycleUid ?? { text: "none: no agent lifecycle", tone: "hint" }],
    ["issued", r.issuedAt ?? unknown],
    ["expires", r.expiresAt === null ? "never: it has no expiry" : r.expired ? { text: `${r.expiresAt} (expired)`, tone: "waiting" } : r.expiresAt],
    ...(r.revokedAt === null ? [] : [["revoked", { text: `${r.revokedAt} with auth revoke-credential; the broker refuses this key once the stack starts after that`, tone: "waiting" }] as const]),
    ["read", grantText(r.read, "no channels", "all chat")],
    ["post", grantText(r.post, "no channels", "all chat")],
    ["dm history", r.dms === null ? unknown : DMS_TEXT[r.dms]],
  ];
  const hint: Cell = { text: "Read from the file's own claims: its signature is not checked and no broker is contacted. The broker enforces these permissions.", tone: "hint" };
  return { sections: [{ title: "Credential", blocks: [{ kind: "fields", rows }, { kind: "lines", lines: [hint] }] }] };
}

/** Without a running registration, report the identity this folder's trust gives it: the space
 *  signer when the root holds it, else none. */
function writePrepared(presentation: Presentation, space: string, root: string, hint = `this space is prepared and not started; start it with \`cotal up\` in ${root}`, stopped = false): void {
  recordOperationSpace(space);
  let signer: boolean;
  try { signer = loadSpaceAuth(authDir(root), space) !== undefined; }
  catch (e) { throw new MeshTargetError("unreadable-auth", (e as Error).message, { space, root }); }
  const base = { kind: "identity" as const, space, server: null, mode: null, modeChecked: null };
  const result: WhoamiResult = signer
    ? { ...base, identity: { kind: "space-signer", ...none }, read: "all", post: "all", dms: true, capabilities: "all" }
    : { ...base, identity: { kind: "no-credential", ...none }, read: [], post: [], dms: false, capabilities: [] };
  writeResult(presentation, { command: "whoami", target: { space, root }, result }, (r) => whoamiView(r, hint, stopped));
}

const grantText = (g: Grant | null, empty: string, wildcard = "all"): Cell =>
  g === null ? { text: "unknown", tone: "waiting" } : g === "all" ? wildcard : g.length ? g.map((x) => (x === ">" ? wildcard : x)).join(", ") : { text: empty, tone: "hint" };

const KIND_TEXT: Record<WhoamiResult["identity"]["kind"], string> = {
  open: "none: the broker authenticates nothing",
  "space-signer": "this machine's space signer; each command mints its own short-lived credential",
  "no-credential": "none: this machine holds no signer for the space",
  user: "cached user login",
  unknown: "unknown: this address is not registered here, and whoami does not contact the broker",
};

function whoamiView(r: WhoamiResult, startupHint?: string, stopped = false): Report {
  const id = r.identity;
  const rows: (readonly [string, Cell])[] = [
    ["space", { text: r.space, tone: "selected" }],
    ["server", r.server ?? { text: stopped ? "stopped" : "not started", tone: "waiting" }],
    ["identity", id.kind === "user" && !id.subject ? "not signed in" : r.modeChecked === false ? { text: `${KIND_TEXT[id.kind]}, if the broker is ${r.mode} as registered; that was not checked`, tone: "waiting" } : KIND_TEXT[id.kind]],
  ];
  if (id.kind === "user") {
    rows.push(["principal", id.principal ?? { text: id.subject ? "not known on this machine" : "not signed in", tone: "waiting" }]);
    if (id.subject) rows.push(["login", `${id.subject}, cached expiry ${id.loginExpiresAt}`]);
  }
  rows.push(["read", grantText(r.read, "no channels")], ["post", grantText(r.post, "no channels")], ["dm history", r.dms === null ? { text: "unknown", tone: "waiting" } : r.dms ? "yes" : "no"], ["capabilities", grantText(r.capabilities, "none")]);
  const hints: Cell[] = [];
  if (id.kind === "user" && !id.subject) hints.push({ text: "sign in with `cotal login`", tone: "hint" });
  else if (id.grant === "not-granted") hints.push({ text: "the space's operator grants this identity with `cotal actor grant cli`", tone: "hint" });
  if (startupHint !== undefined) hints.push({ text: displayRemedy(startupHint), tone: "hint" });
  else if (id.kind === "no-credential") hints.push({ text: "commands against this space need `--creds <file>`", tone: "hint" });
  const identity: Section = { title: "Identity and access", blocks: [{ kind: "fields", rows }, ...(hints.length ? [{ kind: "lines" as const, lines: hints }] : [])] };
  return { sections: [identity] };
}
