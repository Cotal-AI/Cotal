/**
 * The callout's `permissionsFor` supplier — the thin `@cotal-ai/auth` adapter that turns a validated
 * user token into a call to core's IdP-agnostic, principal-shaped `permissionsFor` builder. This is the
 * boundary the flip's Q4 review pinned: core asserts only the generic owner+actor grammar; this adapter
 * enforces the token-specific invariants (derived owner, `act.scope` as the single capability authority)
 * and resolves the agent's channel ACL server-side, then hands core a `MintPrincipal`.
 */
import { capabilityRole, isSessionTransferGrant, sessionTransferActor, permissionsFor as corePermissionsFor, mintPermissionsFor, assertDerivedOwnerToken, DISPLAY_LABEL_PURGE_SCOPE, TAGS_CAPABILITY, type IssuedBinding, type ListingBinding, type MintPrincipal, type MintOpts, type PluginChannelSpaceSnapshot, type SeeActivation, type SessionTransferSide } from "@cotal-ai/core";
import { VIEW_REQUIRED_SCOPE, assertViewServesScope } from "./token.js";
import type { UserTokenSession, ValidatedUserToken } from "./token.js";
import type { ParentAdmissionEvidence } from "./managed-parent-admission.js";

/** #2312: the identity plane's session decision (see `session-redemption.ts`). */
export type SessionVerifier = (
  principal: { owner: string; actor: string; lifecycleUid?: string },
  claim: { endpoint: string; sessionId: string; epoch: number; instanceId?: string },
) => Promise<UserTokenSession>;

/** Out-of-band key on a session-caller permission set: the grant expiry (unix seconds) the callout
 *  binds the minted JWT to, instead of the bearer's. Stripped before the JWT is encoded. */
export const SESSION_EXP = "__cotalSessionExp";
/** Internal expiry bound for ordinary endpoint callers, stripped before JWT encoding. */
export const ENDPOINT_CALLER_EXP = "__cotalEndpointCallerExp";
export const ENDPOINT_CALLER_RECHECK = "__cotalEndpointCallerRecheck";
export const PLUGIN_CHANNEL_RECHECK = "__cotalPluginChannelRecheck";
export const PERMISSION_FINALIZE = "__cotalPermissionFinalize";
export const MEDIATED_CHANNEL_ADMISSION = "__cotalMediatedChannels";
export const NATIVE_GRANTED_GENERATION = "__cotalNativeGeneration";
export const MEDIATED_CHANNEL_RECHECK = "__cotalMediatedChannelRecheck";
export const MEDIATED_MANAGER_ADMISSION = "__cotalMediatedManagerIngress";
export const MEDIATED_ARTIFACT_ADMISSION = "__cotalMediatedArtifactIngress";
export const CHECKED_ENDPOINT_ADMISSION = "__cotalCheckedEndpointIngress";
export type EndpointCallerResolver = (t: ValidatedUserToken) => Promise<{ capabilities: NonNullable<MintOpts["endpointCapabilities"]>; expiresAt?: number; recheck?: () => Promise<void> }>;
type PluginChannelState = PluginChannelSpaceSnapshot["state"];

function pluginChannelRecheck(resolve: (space: string) => Promise<PluginChannelState>, space: string,
  observed: PluginChannelState): () => Promise<void> {
  return async () => {
    let current: PluginChannelState;
    try { current = await resolve(space); }
    catch (cause) { throw new Error("could not re-read the space's plugin channel state before release; connect again", { cause }); }
    if (current.enabled !== observed.enabled || current.epoch !== observed.epoch)
      throw new Error("the space's plugin channel state changed while this connection was being admitted; connect again");
  };
}

/** The callout's issuing seam for an eligible user's `manager-caller` view (SPEC 13.15). `mint`
 *  builds the view's permission set for the given `issued` pair, so the evidence is the set that is signed.
 *  Issues a fresh generation, or renews the generation the connection's accepted row already names. */
export type DeferredPermissions = { permissions: Record<string, unknown>; finalize(release: boolean, beforeCommit?: () => Promise<void>): Promise<void> };
export type UserCallerIssuer = (args: {
  t: ValidatedUserToken;
  connId: string;
  grantOccurrence?: ParentAdmissionEvidence;
  checkedEndpointDirectGrants?: true;
  defer?: boolean;
  /** `displayLabels` adds the display label rows for a bearer that holds `tags`. */
  mint: (issued: IssuedBinding, displayLabels?: true) => Record<string, unknown>;
}) => Promise<Record<string, unknown> | DeferredPermissions>;

/** The callout's listing seam (SPEC 13.15, "Listing issuance").
 *  `mint` builds the view's set with or without the binding, so
 *  the evidence is the set that is signed. */
export type ListingIssuer = (args: {
  t: ValidatedUserToken;
  connId: string;
  seeActivation: SeeActivation;
  defer?: boolean;
  mint: (listing?: ListingBinding) => Record<string, unknown>;
  mintEndpointCalls?: ((listing: ListingBinding) => Record<string, unknown>) | undefined;
}) => Promise<Record<string, unknown> | DeferredPermissions>;

function deferred(answer: Record<string, unknown> | DeferredPermissions): DeferredPermissions {
  return "permissions" in answer && "finalize" in answer
    ? answer as DeferredPermissions
    : { permissions: answer, finalize: async () => {} };
}

async function deferredRows(answer: Promise<Record<string, unknown> | DeferredPermissions>): Promise<Record<string, unknown>> {
  const prepared = deferred(await answer);
  return { ...prepared.permissions, [PERMISSION_FINALIZE]: prepared.finalize };
}

async function routedPermissions(resolvePluginChannelState: (space: string) => Promise<PluginChannelState>,
  project: (enabled: boolean) => Record<string, unknown> | Promise<Record<string, unknown>>, space: string): Promise<Record<string, unknown>> {
  const observed = await resolvePluginChannelState(space);
  return { ...(await project(observed.enabled)), [PLUGIN_CHANNEL_RECHECK]: pluginChannelRecheck(resolvePluginChannelState, space, observed) };
}

/** The per-agent channel/role ACL a user-mode grant needs — resolved SERVER-SIDE (the spawn ledger /
 *  persona registry, keyed by the authenticated principal), because the user token carries the identity
 *  and capabilities but NOT the channel read/post ACL. Injected by the composition root that launches the
 *  callout (`cotal up`), so this package stays free of any ledger/persona storage concern. */
export type AclResolver = (
  t: ValidatedUserToken,
  pluginChannelsEnabled?: boolean,
) => ResolvedAcl | Promise<ResolvedAcl>;

/** What an {@link AclResolver} answers for one bearer. */
export type ResolvedAcl = Pick<MintOpts, "allowSubscribe" | "literalSubscribe" | "allowPublish" | "role" | "lifecycleUid" | "eventPayloads" | "mediatedChannelFollow"> & {
  /** The actor's CURRENT capability grant (the row's scope), so the mint can re-contain the
   *  bearer's capabilities against the row AS OF THE MINT, not only as of the connect gate. */
  scope: string[];
  /** The row space the actor was found in. */
  kind?: "interactive" | "managed-agent";
  channelProfile?: "service-checked";
  /** The side of a session's transfer that the row records (SPEC 13.22). */
  sessionTransfer?: { transfer: string; side: SessionTransferSide };
  /** Fresh direct-parent grant, independently of the child's persona-derived scope. An admin
   *  parent's containment bypass does not imply this grant (SPEC 13.15). */
  parentHasRun?: boolean;
  grantOccurrence?: ParentAdmissionEvidence;
  /** Issuer-selected alternative profile; the callout records the minted connection's mode. */
  mediatedChannels?: true;
  mediatedChannelPost?: true;
  mediatedManagerIngress?: true;
  mediatedArtifactIngress?: true;
  checkedEndpointIngress?: true;
  recheckMediatedChannels?: () => Promise<void>;
};

/** What the actor's row grants now, after a check that it still holds all that the bearer claims. */
function currentCapabilities(acl: ResolvedAcl, caps: string[]): Set<string> {
  const current = new Set(acl.scope);
  for (const s of caps) if (!current.has(s))
    throw new Error(`callout permissions: bearer capability "${s}" is no longer in the actor's CURRENT grant - re-exchange for a fresh bearer`);
  return current;
}

/** One side of a saved session's transfer (SPEC 13.22) runs no agent, so it gets its side's rows and never an agent's.
 *  The row says that it is one, and the name alone does not. */
function transferPermissions(t: ValidatedUserToken, acl: ResolvedAcl, transfer: NonNullable<ResolvedAcl["sessionTransfer"]>, principal: MintPrincipal): Record<string, unknown> {
  const { scope = [], allowSubscribe = [], allowPublish = [], role, kind } = acl;
  if (t.act.view !== undefined || kind !== "managed-agent" || sessionTransferActor(transfer.transfer, transfer.side) !== t.act.actor || !isSessionTransferGrant(transfer.side, { scope, allowSubscribe, allowPublish, role }))
    throw new Error("callout permissions: a session transfer's name signs in only as its own side of that transfer");
  return corePermissionsFor("session-transfer", t.space, { ...principal, lifecycleUid: acl.lifecycleUid }, {});
}

/**
 * Build the callout's `permissionsFor` hook. Maps `ValidatedUserToken` → `MintPrincipal` → core's
 * `permissionsFor("agent", …)`. `connId` here is the connection `name` the callout reads from
 * `req.connect_opts.name` (NOT `req.user_nkey`, which the client cannot know pre-connect). The callout
 * accepts a legacy nonce or `<owner>-<actor>-<nonce>` for this bearer's own principal. It scopes
 * the reply inbox `_INBOX_<connId>.>`. `readerId` is the
 * connection's server-assigned history-reader id
 * (core's `calloutReaderId`), which keys the admin view's reader deletes.
 *
 * Invariants enforced HERE (not in core):
 *  - the owner is a DERIVED owner (`u_…`) — user mode never accepts the reserved dev `local` owner;
 *  - `act.scope` is the SINGLE capability authority: a token that ALSO carries a top-level `scope` must
 *    have them agree, else it is rejected (the confused-authority guard the Q4 review required closed the
 *    moment `permissionsFor(validated)` became production).
 */
export function calloutPermissions(resolveAcl: (t: ValidatedUserToken, pluginChannelsEnabled?: boolean) => ResolvedAcl): (t: ValidatedUserToken, connId: string, readerId: string) => Record<string, unknown>;
export function calloutPermissions(resolveAcl: AclResolver): (t: ValidatedUserToken, connId: string, readerId: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
export function calloutPermissions(
  resolveAcl: AclResolver,
  authorizeManagerCaller: (owner: string, instanceId: string) => Promise<void>,
): (t: ValidatedUserToken, connId: string, readerId: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
export function calloutPermissions(
  resolveAcl: AclResolver,
  authorizeManagerCaller: (owner: string, instanceId: string) => Promise<void>,
  verifySession: SessionVerifier,
): (t: ValidatedUserToken, connId: string, readerId: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
export function calloutPermissions(
  resolveAcl: AclResolver,
  authorizeManagerCaller: (owner: string, instanceId: string) => Promise<void>,
  verifySession: SessionVerifier,
  issueUserCaller: UserCallerIssuer,
): (t: ValidatedUserToken, connId: string, readerId: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
export function calloutPermissions(
  resolveAcl: AclResolver,
  authorizeManagerCaller: (owner: string, instanceId: string) => Promise<void>,
  verifySession: SessionVerifier,
  issueUserCaller: UserCallerIssuer,
  resolveEndpointCaller: EndpointCallerResolver,
): (t: ValidatedUserToken, connId: string, readerId: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
export function calloutPermissions(
  resolveAcl: AclResolver,
  authorizeManagerCaller: ((owner: string, instanceId: string) => Promise<void>) | undefined,
  verifySession: SessionVerifier | undefined,
  issueUserCaller: UserCallerIssuer | undefined,
  resolveEndpointCaller: EndpointCallerResolver | undefined,
  issueListing: ListingIssuer | undefined,
  resolvePluginChannelState?: (space: string) => Promise<PluginChannelState>,
): (t: ValidatedUserToken, connId: string, readerId: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
export function calloutPermissions(
  resolveAcl: AclResolver,
  authorizeManagerCaller?: (owner: string, instanceId: string) => Promise<void>,
  verifySession?: SessionVerifier,
  issueUserCaller?: UserCallerIssuer,
  resolveEndpointCaller?: EndpointCallerResolver,
  issueListing?: ListingIssuer,
  resolvePluginChannelState?: (space: string) => Promise<PluginChannelState>,
): (t: ValidatedUserToken, connId: string, readerId: string) => Record<string, unknown> | Promise<Record<string, unknown>> {
  return makeCalloutPermissions(resolveAcl, { authorizeManagerCaller, verifySession, issueUserCaller,
    resolveEndpointCaller, issueListing, resolvePluginChannelState });
}

type AgentPermissionHooks = {
  issueUserCaller?: UserCallerIssuer;
  resolveEndpointCaller?: EndpointCallerResolver;
  issueListing?: ListingIssuer;
  resolvePluginChannelState?: (space: string) => Promise<PluginChannelState>;
};

function makeCalloutPermissions(resolveAcl: AclResolver, hooks: AgentPermissionHooks & {
  authorizeManagerCaller?: (owner: string, instanceId: string) => Promise<void>;
  verifySession?: SessionVerifier;
}) {
  const { authorizeManagerCaller, verifySession, issueUserCaller, issueListing, resolvePluginChannelState } = hooks;
  const project = (t: ValidatedUserToken, connId: string, readerId: string, pluginChannelsEnabled = false, resolved?: ResolvedAcl): Record<string, unknown> | Promise<Record<string, unknown>> => {
    const seeActivation: SeeActivation = "not-activated", permissionsFor: typeof corePermissionsFor = (profile, space, principal, opts) =>
      corePermissionsFor(profile, space, principal, pluginChannelsEnabled ? { ...opts, pluginChannelsEnabled } : opts);
    if (t.act.view === "service-endpoint")
      throw new Error("callout permissions: service-endpoint requires native service authorization; ordinary actor profiles refuse it");
    assertDerivedOwnerToken(t.owner); // user-mode owners are derived — never `local`, never an nkey
    const caps = t.act.scope ?? [];
    // Single capability authority: if a top-level `scope` is present it must equal `act.scope` exactly —
    // two independent capability lists is a confused-authority footgun (which one gates the spawn grant?).
    const norm = (xs: string[]) => JSON.stringify([...xs].sort());
    if (t.scope.length && norm(t.scope) !== norm(caps))
      throw new Error(
        "callout permissions: top-level scope != act.scope - act.scope is the single capability authority",
      );
    const principal: MintPrincipal = { owner: t.owner, actor: t.act.actor, connId, readerId };
    // A claimless bearer of EITHER shape mints nothing, even in a composition that skipped the
    // connect gate (the equality against the row's uid follows below; this refusal is the
    // claim-side half).
    if (t.act.lifecycleUid === undefined)
      throw new Error("callout permissions: bearer carries no lifecycle claim - re-exchange for a fresh bearer (lifecycle-bound from v0.4)");
    // FRESH-ROW re-read AT THE MINT, both arms: the connect boundary's ledger read
    // (`ledgerAuthorizeConnect`) is not the final read before authority is minted - a
    // revoke/re-grant landing between the two reads would mint from stale claims (for a view
    // bearer, the full elevated profile; for an agent bearer, capabilities the current grant no
    // longer carries). The resolver re-reads the CURRENT row and enforces lifecycle equality
    // itself; here the bearer's capabilities are re-contained against the CURRENT grant, so a
    // narrowed or moved row refuses at the mint. Two sequential reads narrow the window rather
    // than linearize it (strict revocation linearization is a gate/CAS write, the 13.1 fence
    // pattern); the mint trusts the SECOND read.
    const answer = resolved ?? (pluginChannelsEnabled ? resolveAcl(t, true) : resolveAcl(t));
    // A resolver that reads a link answers later; the mint resumes from its answer, checks included.
    if (answer instanceof Promise) return answer.then((acl) => project(t, connId, readerId, pluginChannelsEnabled, acl));
    const acl = answer;
    if (acl.lifecycleUid !== t.act.lifecycleUid)
      throw new Error("callout permissions: the current row's lifecycle is not the bearer's - the alias was re-granted during connect; re-exchange for a fresh bearer");
    const current = currentCapabilities(acl, caps);
    assertViewServesScope(t.act.view, acl.scope, caps);
    if (acl.sessionTransfer !== undefined) return transferPermissions(t, acl, acl.sessionTransfer, principal);
    if (t.act.view !== undefined) {
      // ELEVATED VIEW: the exchange already ledger-authorized it, the connect gate fresh-read
      // the row, and the containment above re-checked the CURRENT row at the mint. The LAST
      // defense-in-depth re-assert: the bearer's own capability list must carry the view's
      // required scope, or nothing is minted. View names ARE profile names (a closed enum,
      // never a client-chosen profile passthrough); channel ACLs don't apply to these profiles.
      const need = VIEW_REQUIRED_SCOPE[t.act.view];
      if (need !== undefined && !caps.includes(need))
        throw new Error(`callout permissions: view "${t.act.view}" without capability "${need}" in act.scope - refusing to mint`);
      if (t.act.view === "manager-service")
        throw new Error('callout permissions: "manager-service" is a typed material exchange, not a connect profile; raw view bearers are refused');
      if (t.act.view === "session-caller") {
        // #2312: the SAME `session-caller` rows the static arm mints, for the ONE session the
        // identity plane re-verifies here against the live session row (the exchange already did
        // once; a session ended or a manager restarted since then refuses at this mint).
        const claim = t.act.session!;
        if (!verifySession)
          throw new Error("callout permissions: session-caller needs the server-side session verifier");
        return verifySession(
          { owner: t.owner, actor: t.act.actor, lifecycleUid: t.act.lifecycleUid },
          { endpoint: claim.endpoint, sessionId: claim.sessionId, epoch: claim.epoch, ...(claim.instanceId !== undefined ? { instanceId: claim.instanceId } : {}) },
        ).then((s) => {
          if (s.exp !== claim.exp) throw new Error("callout permissions: the session row's expiry is not the bearer's session claim");
          return {
            ...permissionsFor("session-caller", t.space, principal, { sessionCaller: { endpoint: s.endpoint, sessionId: s.sessionId, epoch: s.epoch } }),
            [SESSION_EXP]: s.exp,
          };
        });
      }
      if (t.act.view === "transfer-writer")
        return permissionsFor("transfer-writer", t.space, principal, { transferWriter: t.act.transferWriter! });
      if (t.act.view === "channel-purger" && issueListing) {
        const answer = issueListing({ t, connId, seeActivation: "not-activated", defer: resolvePluginChannelState !== undefined,
          mint: listing => permissionsFor("channel-purger", t.space, { ...principal, lifecycleUid: t.act.lifecycleUid }, listing ? { listing } : {}) });
        return resolvePluginChannelState ? deferredRows(answer) : answer;
      }
      // #4189: the own-DM reader. Its rows name the lifecycle-keyed `dm_` durable of the CURRENT
      // row, which the equality check above already proved is the bearer's lifecycle.
      if (t.act.view === "dm-reader")
        return permissionsFor("dm-reader", t.space, { ...principal, lifecycleUid: t.act.lifecycleUid }, {});
      if (t.act.view === "manager-caller") {
        const instanceId = t.act.managerInstanceId!;
        if (!authorizeManagerCaller)
          throw new Error("callout permissions: manager-caller needs the server-side manager gate authorizer");
        const mint = (binding?: { issued?: IssuedBinding; listing?: ListingBinding }) => permissionsFor(
          "manager-caller",
          t.space,
          { ...principal, lifecycleUid: t.act.lifecycleUid },
          // The row's kind, never a scope token, decides a person's control of their own agents
          // (SPEC 13.21).
          { capabilities: caps, lifecycleUid: t.act.lifecycleUid, managerInstanceId: instanceId, ...binding, ...(acl.kind !== undefined ? { ledgerKind: acl.kind } : {}) },
        );
        // Interactive issuance is unchanged. A managed seat needs both its current persona scope
        // and the fresh direct-parent grant. The mint still uses only signed act.scope.
        return authorizeManagerCaller(t.owner, instanceId).then(() =>
          (acl.kind === "interactive" || (acl.kind === "managed-agent" && current.has("run") && acl.parentHasRun === true))
            && issueUserCaller ? (resolvePluginChannelState ? deferredRows(issueUserCaller({ t, connId, defer: true,
                ...(acl.grantOccurrence ? { grantOccurrence: acl.grantOccurrence } : {}), mint: (issued) => mint({ issued }) }))
                : issueUserCaller({ t, connId, ...(acl.grantOccurrence ? { grantOccurrence: acl.grantOccurrence } : {}), mint: (issued) => mint({ issued }) }))
            : issueListing ? (resolvePluginChannelState ? deferredRows(issueListing({ t, connId, seeActivation: "not-activated", defer: true,
              mint: (listing) => mint(listing ? { listing } : {}) }))
              : issueListing({ t, connId, seeActivation: "not-activated", mint: (listing) => mint(listing ? { listing } : {}) })) : mint());
      }
      const viewPrincipal = { ...principal, lifecycleUid: t.act.lifecycleUid };
      if (t.act.view === "deployer")
        return mintPermissionsFor("deployer", t.space, viewPrincipal, { controlTier: "privileged", pluginChannelsEnabled, seeActivation });
      return permissionsFor(t.act.view, t.space, viewPrincipal, {});
    }
    return projectAgent(t, principal, acl, caps, pluginChannelsEnabled, hooks);
  };
  return resolvePluginChannelState
    ? (t: ValidatedUserToken, connId: string, readerId: string) => routedPermissions(resolvePluginChannelState,
      enabled => project(t, connId, readerId, enabled), t.space)
    : (t: ValidatedUserToken, connId: string, readerId: string) => project(t, connId, readerId);
}

function projectAgent(t: ValidatedUserToken, principal: MintPrincipal, acl: ResolvedAcl, caps: string[], pluginChannelsEnabled: boolean,
  { issueUserCaller, resolveEndpointCaller, issueListing, resolvePluginChannelState }: AgentPermissionHooks) {
  const { connId } = principal;
  const seeActivation: SeeActivation = "not-activated";
  const { scope: _rowScope, kind, parentHasRun: _parentHasRun, grantOccurrence, mediatedChannels, mediatedChannelPost,
    mediatedManagerIngress, mediatedArtifactIngress, checkedEndpointIngress, recheckMediatedChannels, channelProfile: _channelProfile, ...aclOpts } = acl;
  // `role:<r>` is delegable scope. This agent binds only its own role queue.
  const minted = caps.filter((token) => capabilityRole(token) === undefined);
  const mint = (endpointCapabilities: NonNullable<MintOpts["endpointCapabilities"]> = [], binding?: { listing?: ListingBinding; issued?: IssuedBinding },
    listingEndpointCalls?: true, issuedLabels?: true) => mintPermissionsFor(
    "agent", t.space, { ...principal, lifecycleUid: acl.lifecycleUid },
    { ...aclOpts, capabilities: minted, endpointCapabilities, ...binding, ...(kind !== undefined ? { ledgerKind: kind } : {}),
      ...(mediatedChannels === true ? { mediatedChannels, ...(acl.channelProfile === "service-checked" ? { mediatedOwnEvents: true } : {}),
        ...(mediatedChannelPost === true ? { mediatedChannelPost } : {}) } : {}),
      ...(mediatedManagerIngress === true ? { mediatedManagerIngress } : {}),
      ...(mediatedArtifactIngress === true ? { mediatedArtifactIngress } : {}),
      ...(checkedEndpointIngress === true ? { checkedEndpointIngress } : {}),
      ...((binding?.listing || issuedLabels) && kind && t.act.credentialId && minted.includes(TAGS_CAPABILITY) ? { displayLabels: true } : {}),
      ...(binding?.listing && kind === "interactive" && minted.includes(DISPLAY_LABEL_PURGE_SCOPE) ? { displayLabelPurge: true } : {}),
      ...(listingEndpointCalls === true ? { listingEndpointCalls } : {}),
      ...(pluginChannelsEnabled ? { pluginChannelsEnabled } : {}), seeActivation },
  );
  // The listing generation describes the complete set of rows, including endpoint caller rights.
  function issue(endpointCapabilities?: NonNullable<MintOpts["endpointCapabilities"]>): Record<string, unknown> | Promise<Record<string, unknown>> {
    if (mediatedManagerIngress === true || mediatedArtifactIngress === true || checkedEndpointIngress === true) {
      if (kind !== "managed-agent" || mediatedChannels !== true || !issueUserCaller || !grantOccurrence)
        throw new Error("Dedicated ingress requires an issued managed-agent grant occurrence.");
      const answer = issueUserCaller({ t, connId, grantOccurrence, defer: resolvePluginChannelState !== undefined,
        ...(checkedEndpointIngress && endpointCapabilities?.length ? { checkedEndpointDirectGrants: true } : {}),
        mint: (issued, displayLabels) => mint(endpointCapabilities, { issued }, undefined, displayLabels) });
      return resolvePluginChannelState ? deferredRows(answer) : answer;
    }
    if (!issueListing) return mint(endpointCapabilities);
    const answer = issueListing({ t, connId, seeActivation, defer: resolvePluginChannelState !== undefined,
      mint: listing => mint(endpointCapabilities, listing ? { listing } : undefined),
      mintEndpointCalls: kind && endpointCapabilities?.length ? listing => mint(endpointCapabilities, { listing }, true) : undefined });
    return resolvePluginChannelState ? deferredRows(answer) : answer;
  }
  const result = !resolveEndpointCaller ? issue() : resolveEndpointCaller(t).then(async ({ capabilities, expiresAt, recheck }) => ({
    ...(await issue(capabilities)), ...(expiresAt === undefined ? {} : { [ENDPOINT_CALLER_EXP]: expiresAt }),
    ...(recheck === undefined ? {} : { [ENDPOINT_CALLER_RECHECK]: recheck }),
  }));
  return mediatedChannels === true ? Promise.resolve(result).then(rows => ({ ...rows, [MEDIATED_CHANNEL_ADMISSION]: true,
    [MEDIATED_CHANNEL_RECHECK]: recheckMediatedChannels,
    ...(mediatedManagerIngress === true ? { [MEDIATED_MANAGER_ADMISSION]: true } : {}),
    ...(mediatedArtifactIngress === true ? { [MEDIATED_ARTIFACT_ADMISSION]: true } : {}),
    ...(checkedEndpointIngress === true ? { [CHECKED_ENDPOINT_ADMISSION]: true } : {}) })) : result;
}
