import { existsSync, lstatSync, readlinkSync, realpathSync, unlinkSync, type Stats } from "node:fs";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import {
  DEV_OWNER, accountRevocations, acquireLock, agentFilePath, assertValidRole, credsClaims, ensureDirNoSymlink, identityFromCreds,
  loadAgentFile, mintCreds, mintLifecycleUid, newIdentity, oneLine, principalKey, provisionAgentDurables,
  resolveReadAcl, writeSecretFileAtomic, writeSecretFileCreateOnly,
  type FlagValues, type Identity, type MintOpts, type ParsedArgs, type Profile, type SpaceAuth,
} from "@cotal-ai/core";
import {
  parseCommaList, CommandFailure, assertExternalCredentialExport, agentCredsKey, agentSecretFilePaths, authDir, codeSpan, credentialMintFlags,
  isCommandFailure, preflightTarget, presentationOf,
  protectedCredentialReference, protectedLocalDirectory, readLocalRecordSource,
  validateCredentialMintArguments, workspaceErrorParts,
  writeResult, type MeshTarget, type OutputWarning, type Report,
  recordOperationSpace, recordOperationWarning, agentGrants, grantMintFlags, singleUseKeyKey, type AgentGrants, type AgentGrantSummary,
} from "@cotal-ai/workspace";

import { staticMintAuthority } from "../lib/credential-authority.js";
import { recordCredentialExport } from "../lib/credential-exports.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { withPluginChannelProvisioner, withProvisioner } from "../lib/provisioner.js";
import { retireMintReadAcl } from "../lib/mint-renewal.js";
import { noExpiryRecordPath, noExpiryRecordText } from "../lib/no-expiry-record.js";
import { mintEndpointCaller } from "./mint-endpoint-caller.js";
export { resolveMintTarget } from "../lib/credential-authority.js";

/** A fixed-profile credential's lifetime when no lifetime flag names one: 24 hours. */
const DEFAULT_LIFETIME_SECONDS = 86_400;
// NATS rounds the issue time down to a whole second, so one second can leave almost no usable time.
const MIN_PROVISIONED_LIFETIME_SECONDS = 2;
/** The other step when `--provision` cannot reach a running broker: a file-only mint never dials it. */
const OFFLINE_MINT = "omit --provision to mint only the private credential file, which needs no running broker and creates no inbox";
const expiry = (seconds: number | undefined): string => {
  if (seconds === undefined) return "no expiry claim in the native result";
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : `${seconds} native Unix seconds`;
};

/** What `--replace` found at the label: a standing credential that has expired, one with no expiry
 *  claim, or one whose key the space's account revoked, with the profile it was minted with. Any
 *  other standing credential stays, because something may still use it. */
interface Replaced { state: "expired" | "unbounded" | "revoked"; expiresAt: number | null; publicKey: string; revokedAt: number | null; profile: string | null }

interface ProvisionedMintArgs {
  auth: SpaceAuth;
  identity: Identity;
  profile: Profile;
  options: MintOpts & { lifecycleUid: string };
  target: MeshTarget;
  identitySource?: string;
  name: string;
  allowSubscribe?: string[];
  allowPublish?: string[];
  role?: string;
  subscribe?: string[];
  readsExistingCredential: boolean;
  onRetiring(): void;
  onRetired(): void;
  onProvisioning(): void;
  onProvisioned(): void;
}

type NativePermissionRows = { pub?: { deny?: string[] }; sub?: { deny?: string[] } };
type MintTarget = { space?: string; name: string; profile: string; path?: string; identity?: string; lifecycleUid?: string };

function missingDenyRows(source: NativePermissionRows, minted: NativePermissionRows): { pub: string[]; sub: string[] } {
  const rows = (value: unknown) => Array.isArray(value) ? value.filter((row): row is string => typeof row === "string") : [];
  const absent = (kind: "pub" | "sub") => {
    const target = new Set(rows(minted[kind]?.deny));
    return [...new Set(rows(source[kind]?.deny))].filter((row) => !target.has(row));
  };
  return { pub: absent("pub"), sub: absent("sub") };
}

async function readMintIdentity(args: {
  path: string; profile: Profile; auth: SpaceAuth; space: string; target: MintTarget; singleUse(key: string): Promise<string | undefined>;
}): Promise<{ identity: Identity; identitySource: string; carried?: AgentGrants }> {
  const path = resolve(args.path);
  protectedCredentialReference(path);
  const bytes = readLocalRecordSource(path, 1024 * 1024, true);
  if (!bytes) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the protected identity source disappeared");
  let text: string, identity: Identity;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); identity = identityFromCreds(text); }
  catch { throw new CommandFailure("refused", "SCHEMA_INVALID", "the identity source has no matching native JWT subject and user nkey seed; contents were not printed"); }
  const claims = credsClaims(text);
  const carried = args.profile === "agent" && claims.name === "agent" && (claims.nats?.issuer_account ?? claims.iss) === args.auth.account.pub
    ? agentGrants(claims.nats ?? {}, args.space) : undefined;
  if (carried?.hasPluginRow)
    throw new CommandFailure("refused", "UNSUPPORTED", "--identity holds plugin-channel rows, which this release does not decode for credential carry; no credential was written", {
      target: { ...args.target, identity: identity.id }, remedy: "keep the source credential, or mint a new credential from explicit grants without --identity",
    });
  const revokedAt = accountRevocations(args.auth.account.jwt)[identity.id];
  if (revokedAt !== undefined)
    throw new CommandFailure("refused", "CONFLICT", `the --identity key ${identity.id} was revoked at ${new Date(revokedAt * 1000).toISOString()} with auth revoke-credential, and a revoked key is not signed again; nothing was minted`, { target: { ...args.target, identity: identity.id }, remedy: "mint a fresh key: run auth mint without --identity" });
  if ((await args.singleUse(singleUseKeyKey(args.space, identity.id))) !== undefined)
    throw new CommandFailure("refused", "CONFLICT", `the --identity key ${identity.id} is a serve key that signs exactly one JWT, and it is not signed again; nothing was minted`, { target: { ...args.target, identity: identity.id }, remedy: "mint a fresh key: run auth mint without --identity" });
  return { identity, identitySource: text, ...(carried ? { carried } : {}) };
}

function replaceable(standing: string, name: string, target: object, revocations: Readonly<Record<string, number>>): Replaced {
  let claims: ReturnType<typeof credsClaims> | undefined;
  try { claims = credsClaims(standing); } catch { claims = undefined; }
  if (!claims?.sub) throw new CommandFailure("refused", "CONFLICT", `the standing credential "${name}" is not a native credential this command can read; it was not replaced`, { target });
  const exp = claims.exp, publicKey = claims.sub, profile = typeof claims.name === "string" ? claims.name : null;
  // The broker refuses a revoked key whatever the expiry, and the replacement takes a new key.
  const revokedAt = revocations[publicKey];
  if (revokedAt !== undefined && (claims.iat === undefined || claims.iat <= revokedAt)) return { state: "revoked", expiresAt: exp ?? null, publicKey, revokedAt, profile };
  if (exp === undefined) return { state: "unbounded", expiresAt: null, publicKey, revokedAt: null, profile };
  if (exp * 1000 > Date.now()) throw new CommandFailure("refused", "CONFLICT", `the standing credential "${name}" is valid until ${expiry(exp)}, so --replace left it in place`, { target, remedy: "choose a new label, or run it again with --replace once that credential has expired" });
  return { state: "expired", expiresAt: exp, publicKey, revokedAt: null, profile };
}

/** What `--replace` did that its receipt does not show: a replacement minted with another profile
 *  than the credential it replaced, as `--profile` defaults to agent, or a label with no standing
 *  credential, where it replaced nothing. Doctor auth owns exported files' state-specific guidance. */
function replaceNotes(replaced: Replaced | undefined, standing: boolean, profile: string, space: string, name: string, root: string): OutputWarning[] {
  if (replaced?.profile && replaced.profile !== profile)
    return [{ code: "REPLACED_PROFILE_CHANGED", target: { space, name, profile, replacedProfile: replaced.profile }, message: `the credential this replaced was minted with --profile ${replaced.profile}, and this one with --profile ${profile}, so it holds that profile's grants instead` }];
  if (standing) return [];
  return [{ code: "NOTHING_REPLACED", target: { space, name }, message: `--replace found no standing credential named "${name}", so this is a new standing credential and it replaced nothing; exported files are unchanged; doctor auth reads the root it runs in, so inspect them with \`cotal doctor auth --space ${space}\` run in the space's root: ${root}` }];
}

/** Declared grants of a replaced agent credential whose issuer matches this space's account.
 *  This metadata is used only for a warning, never for authority or grant inheritance. */
function heldGrants(standing: string, space: string, account: string): AgentGrants | undefined {
  const claims = credsClaims(standing);
  if (claims.name !== "agent" || (claims.nats?.issuer_account ?? claims.iss) !== account) return undefined;
  const grants = agentGrants(claims.nats ?? {}, space);
  if (grants.hasPluginRow)
    throw new CommandFailure("refused", "UNSUPPORTED", "the credential being replaced holds plugin-channel rows, which this release does not decode for replacement comparison; no credential was written", {
      target: { space }, remedy: "keep the credential and inspect its native permissions directly",
    });
  return grants;
}

const grantText = (grants: AgentGrantSummary) => `read ${channelList(grants.read)}, post ${channelList(grants.post)} and ${grants.role ? `role ${grants.role}` : "no role"}`;
const sameChannels = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((channel) => b.includes(channel));

/** A replacement holds only the grants its persona file, --identity or grant flags name, not the replaced
 *  credential's, so grants that differ from those are named, with the flags that name the replaced ones.
 *  No flag names a deny row, so each one the replacement does not have is named too. */
function replacedGrantsChanged(held: AgentGrants | undefined, grants: AgentGrantSummary | null, missing: ReturnType<typeof missingDenyRows>, space: string, name: string): OutputWarning[] {
  if (!held || !grants) return [];
  const same = sameChannels(held.read, grants.read) && sameChannels(held.post, grants.post) && held.role === grants.role;
  const rows = [...missing.pub.map((row) => `publish to ${row}`), ...missing.sub.map((row) => `subscribe to ${row}`)];
  if (same && !rows.length) return [];
  const changed = `the credential this replaced held ${grantText(held)}, and this one holds ${grantText(grants)}: a replacement holds only the grants its persona file, --identity or its grant flags name, and \`${grantMintFlags(held).trim()}\` names the replaced ones`;
  const lacks = `the credential this replaced had deny rows this one does not have: ${rows.join(", ")}`;
  return [{ code: "REPLACED_GRANTS_CHANGED", target: { space, name, grants: { read: grants.read, post: grants.post, role: grants.role }, replacedGrants: { read: held.read, post: held.post, role: held.role }, ...(rows.length ? { missingDenyRows: missing } : {}) },
    message: [...(same ? [] : [changed]), ...(rows.length ? [lacks] : [])].join("; ") }];
}

/** A replaced credential with no expiry claim is not revoked by its replacement, so any copy of it
 *  still connects: the warning names its key and the revocation that stops it. */
function replacedStillValid(replaced: Replaced | undefined, identity: string, space: string, name: string): OutputWarning[] {
  if (replaced?.state !== "unbounded") return [];
  const key = replaced.publicKey;
  const message = key === identity
    ? `the credential this replaced has no expiry claim and this credential's key ${key}, so a copy of it stays valid until that key is revoked, which stops this credential too`
    : `the credential this replaced has no expiry claim, so a copy of it stays valid until its key ${key} is revoked; to stop it, run \`cotal down --yes\`, then \`cotal auth revoke-credential ${key} --yes\`, then \`cotal up\``;
  return [{ code: "REPLACED_CREDENTIAL_VALID", target: { space, name, publicKey: key }, message }];
}

/** Why the `--out` folders could not be made, naming the folder: the first one on the path that is a
 *  symbolic link, which a credential is never written through, or that is not a folder, or the
 *  folder this account may not create in. Undefined for any other failure. */
function outFolderRefusal(target: object, out: string, error: unknown): CommandFailure | undefined {
  const parent = dirname(out), volume = parse(parent).root;
  let dir = volume;
  for (const segment of parent.slice(volume.length).split(sep).filter(Boolean)) {
    dir = join(dir, segment);
    let found: Stats | undefined;
    try { found = lstatSync(dir, { throwIfNoEntry: false }); } catch { break; }
    if (found === undefined) break;
    if (found.isSymbolicLink()) {
      let physical: string | undefined;
      try { physical = join(realpathSync(dir), relative(dir, out)); } catch { /* a link that names no folder */ }
      // An escaped display path would send the retry to a different file.
      const suggested = physical !== undefined && oneLine(physical) === physical ? codeSpan(shellWord(physical)) : undefined;
      return new CommandFailure("refused", "PERMISSION_DENIED", `the --out path goes through ${dir}, a symbolic link to ${readlinkSync(dir)}, and a private credential is never written through a link; no credential was written`, {
        target: { ...target, folder: dir },
        remedy: `name the --out file by a path with no symbolic link in it${suggested === undefined ? "" : `, such as ${suggested} if that folder is yours`}`,
      });
    }
    if (!found.isDirectory())
      return new CommandFailure("refused", "USAGE_INVALID", `the --out path goes through ${dir}, which is not a folder; no credential was written`, { target: { ...target, folder: dir }, remedy: "name an --out file in a folder", selfContained: true });
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== "EACCES" && code !== "EPERM") return undefined;
  return new CommandFailure("refused", "PERMISSION_DENIED", `the --out folder ${parent} could not be reached or made by this account (${code}); no credential was written`, { target: { ...target, folder: parent }, remedy: "name an --out file in a folder you own, or make that folder first" });
}

function personaCommand(verb: "show" | "edit", name: string, space: string): string {
  return `cotal persona ${verb} ${shellWord(name)} --space${space.startsWith("-") ? "=" : " "}${shellWord(space)}`;
}

function assertProvisionedExpiry(creds: string, target: object): void {
  const exp = credsClaims(creds).exp;
  if (exp !== undefined && Date.now() >= exp * 1000)
    throw new CommandFailure("refused", "USAGE_INVALID", "the credential expired before provisioning and publication could finish", { target, remedy: "use a longer lifetime or a later expiry" });
}

async function issueProvisionedMint(args: ProvisionedMintArgs): Promise<string> {
  let provisionOptions = args.options;
  const creds = await withPluginChannelProvisioner({ space: args.target.space, servers: args.target.server, tls: args.target.tlsRequired, auth: args.auth }, "mint-routing-provisioner", (_provisioner, pluginChannelsEnabled) => {
    if (args.readsExistingCredential && pluginChannelsEnabled)
      throw new CommandFailure("refused", "UNSUPPORTED", "this space has plugin channels on, so this release does not reissue or compare an existing credential; no credential or broker footprint was minted", {
        target: { space: args.target.space, name: args.name }, remedy: "keep the existing credential, or mint a new credential from explicit grants without --identity or --replace",
      });
    const allowSubscribe = args.profile === "agent" ? resolveReadAcl(args.subscribe ?? [], args.allowSubscribe, pluginChannelsEnabled) : args.allowSubscribe;
    provisionOptions = { ...args.options, allowSubscribe, pluginChannelsEnabled };
    return mintCreds(args.auth, args.identity, args.profile, provisionOptions);
  });
  if (args.identitySource !== undefined) assertIdentityDenyCarry(args.identitySource, creds, { space: args.target.space, name: args.name });
  assertProvisionedExpiry(creds, { space: args.target.space, name: args.name });
  if (args.identitySource !== undefined)
    await retireMintReadAcl(args.target, args.auth, args.identity.id, args.identitySource, args.name,
      { read: args.allowSubscribe ?? [], post: args.allowPublish ?? [], role: args.role ?? null }, { onAttempt: args.onRetiring, onRetired: args.onRetired });
  assertProvisionedExpiry(creds, { space: args.target.space, name: args.name });
  await provisionForMint(args.auth, args.identity, provisionOptions, args.target, args.onProvisioning, args.onProvisioned);
  assertProvisionedExpiry(creds, { space: args.target.space, name: args.name });
  return creds;
}

function assertIdentityDenyCarry(source: string, minted: string, target: object): void {
  const missing = missingDenyRows(credsClaims(source).nats ?? {}, credsClaims(minted).nats ?? {});
  if (!missing.pub.length && !missing.sub.length) return;
  throw new CommandFailure("refused", "UNSUPPORTED", "--identity holds native deny rows that the new credential would not hold; no credential was written", {
    target: { ...target, missingDenyRows: missing }, remedy: "keep the source credential, or have the owner mint a new credential from reviewed explicit grants without --identity",
  });
}

/** Native static profiles only. Labels, files and broker provisioning share one resolved authority. */
export async function mint(args: ParsedArgs): Promise<void> {
  validateCredentialMintArguments(args);
  if (args.values.endpoint !== undefined) return mintEndpointCaller(args);
  const values = args.values as FlagValues<typeof credentialMintFlags>;
  const name = args.positionals[0]!, profile = (values.profile ?? "agent") as Profile;
  if (values.provision && values["expires-in"] !== undefined && Number(values["expires-in"]) < MIN_PROVISIONED_LIFETIME_SECONDS)
    throw new CommandFailure("refused", "USAGE_INVALID", `--provision needs an --expires-in lifetime of at least ${MIN_PROVISIONED_LIFETIME_SECONDS} seconds; no credential or inbox was created`, {
      remedy: `use --expires-in ${MIN_PROVISIONED_LIFETIME_SECONDS} or longer, or omit --provision for a file-only mint`, selfContained: true,
    });
  const changed: Record<string, unknown>[] = [], replacedWarnings: OutputWarning[] = [];
  let mayHaveProvisioned = false, publicationStarted = false;
  let identity: Identity | undefined, lifecycleUid: string | undefined, carried: AgentGrants | undefined;
  let held: ReturnType<typeof acquireLock> | undefined, renewLock: typeof held, identitySource: string | undefined;
  let target: MintTarget = { name, profile };
  try {
    const { target: resolvedTarget, currentRoot, store, auth } = await staticMintAuthority(values, target, !values.provision, values.provision ? OFFLINE_MINT : undefined);
    const { root, space } = resolvedTarget;
    target = { ...target, space };
    recordOperationSpace(space);
    if (values.identity !== undefined) {
      ({ identity, identitySource, carried } = await readMintIdentity({ path: values.identity, profile, auth, space, target, singleUse: (key) => store.get(key) }));
    }
    const requestedIdentity = identity;
    const key = agentCredsKey(space, name, { injected: false, root });
    const out = resolve(values.out ?? agentSecretFilePaths(root, space, name).creds);
    target = { ...target, path: out };
    if (values.out !== undefined) assertExternalCredentialExport(out, [root, currentRoot]);
    let subscribe: string[] | undefined, allowSubscribe: string[] | undefined, allowPublish: string[] | undefined;
    let role: string | undefined;
    if (profile === "agent") {
      const path = agentFilePath(root, name);
      // A persona that cannot be used names its file and the command that says why; its values stay unprinted.
      const unusable = (problem: string, remedy: string) => new CommandFailure("refused", "SCHEMA_INVALID", `the persona file ${path} for this label ${problem}, so no credential was minted; file values and secret material were not printed`, { target: { ...target, persona: path }, remedy });
      let definition;
      try { definition = !values["no-persona"] && existsSync(path) ? loadAgentFile(path, { deferRoleValidation: true }) : undefined; }
      catch { throw unusable("could not be read as a persona", `see what is wrong with it with \`${personaCommand("show", name, space)}\`, then fix it and mint again`); }
      // A flag wins, then the grants of the --identity credential, then the persona.
      const readFlag = parseCommaList(values["allow-subscribe"]);
      subscribe = readFlag === undefined && carried ? undefined : definition?.subscribe;
      const operatorDefault = definition?.channelAccess === "starter" ? [">"] : undefined;
      allowSubscribe = readFlag === undefined && carried ? carried.read : resolveReadAcl(subscribe ?? [], readFlag ?? definition?.allowSubscribe ?? operatorDefault);
      allowPublish = parseCommaList(values["allow-publish"]) ?? carried?.post ?? definition?.allowPublish ?? operatorDefault;
      role = values.role ?? (carried ? carried.role ?? undefined : definition?.role);
      if (values.role === undefined && !carried && role !== undefined) {
        try { assertValidRole(role); }
        catch { throw unusable("sets a role that is not one word of letters, digits, _ or -", `give it such a role with \`${personaCommand("edit", name, space)}\`, then mint again`); }
      }
    }
    const parent = dirname(out), volume = parse(parent).root;
    try {
      let existing = parent;
      while (existing !== volume && !lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
      if (existing !== parent) protectedLocalDirectory(existing);
      ensureDirNoSymlink(volume, ...parent.slice(volume.length).split(sep).filter(Boolean));
    } catch (error) { throw outFolderRefusal(target, out, error) ?? error; }
    protectedLocalDirectory(parent);
    held = acquireLock(`${out}.mint.lock`, { label: "credential output", waitMs: 0, onTimeout: () => new CommandFailure("refused", "CONFLICT", "another credential writer holds this output") });
    let previous: Buffer | undefined, standing: string | undefined, replaced: Replaced | undefined, replacedGrants: AgentGrants | undefined;
    if (values.out !== undefined) {
      const found = lstatSync(out, { throwIfNoEntry: false });
      if (found) {
        protectedCredentialReference(out); previous = readLocalRecordSource(out, 1024 * 1024, true);
        let old: Identity;
        try { old = identityFromCreds(previous!.toString("utf8")); }
        catch { throw new CommandFailure("refused", "CONFLICT", "the output is not an owned native credential; it was not overwritten"); }
        if (!requestedIdentity || old.id !== requestedIdentity.id) throw new CommandFailure("refused", "CONFLICT", "the output already holds another credential; choose a new output or explicitly re-mint its matching --identity", { target });
      }
    } else {
      standing = await store.get(key);
      if (standing !== undefined && !values.replace) throw new CommandFailure("refused", "CONFLICT", "the named standing credential already exists; it was not replaced", { target, remedy: "choose a new label or an explicit separate private --out path, or replace it with --replace once it has expired, if it has no expiry or if its key was revoked" });
      if (standing !== undefined) {
        replaced = replaceable(standing, name, target, accountRevocations(auth.account.jwt));
        replacedGrants = heldGrants(standing, space, auth.account.pub);
      }
    }
    if (profile === "agent") lifecycleUid = mintLifecycleUid();
    identity ??= newIdentity();
    target = { ...target, identity: identity.id, ...(lifecycleUid === undefined ? {} : { lifecycleUid }) };
    // With no lifetime flag the credential gets the default lifetime; only --no-expiry leaves it unbounded.
    const defaultLifetime = values["expires-in"] === undefined && values["expires-at"] === undefined && !values["no-expiry"];
    const options = { allowSubscribe, allowPublish, role, lifecycleUid, expiresInSeconds: values["expires-in"] !== undefined ? Number(values["expires-in"]) : defaultLifetime ? DEFAULT_LIFETIME_SECONDS : undefined, expiresAt: values["expires-at"] === undefined ? undefined : Number(values["expires-at"]) };
    let creds: string;
    if (values.provision) {
      if (!resolvedTarget.auth || resolvedTarget.auth.account.pub !== auth.account.pub) throw new CommandFailure("refused", "CONFLICT", "the broker target and credential signer do not share one account authority", { target });
      const preflight = await preflightTarget(resolvedTarget);
      if (!preflight.ok) {
        // The shared sentence names the broker and its next step, as status does for the same target.
        const { message, remedy } = workspaceErrorParts({ kind: "preflight", failure: preflight.kind, target: resolvedTarget, pruned: false, ...(preflight.pid === undefined ? {} : { pid: preflight.pid }), ...(preflight.heldBy === undefined ? {} : { heldBy: preflight.heldBy }) });
        const offline = preflight.kind === "unreachable" || preflight.kind === "broker-stopped";
        const next = offline ? (remedy === undefined ? OFFLINE_MINT : `${remedy}, or ${OFFLINE_MINT}`) : remedy;
        throw new CommandFailure("refused", preflight.kind.includes("creds") || preflight.kind === "stale-auth" ? "AUTH_REQUIRED" : "TARGET_UNAVAILABLE", `${message}; no stale registration was pruned`, { target, ...(next === undefined ? {} : { remedy: next }) });
      }
      if (identitySource !== undefined) {
        renewLock = acquireLock(join(authDir(root), `${identity.id}.mint.lock`), { label: "credential identity", waitMs: 0, onTimeout: () => new CommandFailure("refused", "CONFLICT", "another mint holds this credential identity", { remedy: "wait for that mint to finish, then inspect its result before retrying" }) });
      }
      const provisionedIdentity = identity;
      try {
        creds = await issueProvisionedMint({ auth, identity, profile, options: { ...options, lifecycleUid: lifecycleUid! }, target: resolvedTarget,
          identitySource, name, allowSubscribe, allowPublish, role, subscribe, readsExistingCredential: identitySource !== undefined || standing !== undefined,
          onRetiring: () => { mayHaveProvisioned = true; },
          onRetired: () => {
            changed.push({ kind: "native-agent-read-acl-retired", identity: provisionedIdentity.id, space, acknowledged: true });
          },
          onProvisioning: () => { mayHaveProvisioned = true; }, onProvisioned: () => {
            changed.push({ kind: "native-agent-footprint", identity: provisionedIdentity.id, lifecycleUid, space, acknowledged: true });
          },
        });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("plugin-channel-state-unavailable:"))
          throw mayHaveProvisioned
            ? new CommandFailure("unknown", "OPERATION_UNKNOWN", `${error.message}; earlier native credential cleanup was acknowledged, and no new credential was published`, {
              target, changed, remedy: "inspect the retired read ACL and original identity before another mint; do not repeat cleanup blindly", cause: error,
            })
            : new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${error.message}; no credential or broker footprint was minted`, { target, remedy: "repair the protected plugin channel state, then retry the mint", cause: error });
        if (error instanceof Error && error.message.startsWith("provisioner-unavailable:"))
          throw mayHaveProvisioned
            ? new CommandFailure("unknown", "OPERATION_UNKNOWN", `${error.message}; earlier native credential cleanup was acknowledged, and no new credential was published`, {
              target, changed, remedy: "inspect the retired read ACL and original identity before another mint; do not repeat cleanup blindly", cause: error,
            })
            : new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${error.message}; no credential or broker footprint was minted`, { target, remedy: "restore the broker connection, then retry the mint", cause: error });
        throw error;
      }
    } else {
      creds = await mintCreds(auth, identity, profile, options);
      if (identitySource !== undefined) assertIdentityDenyCarry(identitySource, creds, target);
    }
    const claims = credsClaims(creds);
    publicationStarted = true;
    if (values.out !== undefined) {
      protectedLocalDirectory(dirname(out));
      if (previous) {
        protectedCredentialReference(out);
        const current = readLocalRecordSource(out, 1024 * 1024, true);
        if (!current?.equals(previous)) throw new CommandFailure("refused", "CONFLICT", "the inspected credential output changed; no replacement was made", { target });
        writeSecretFileAtomic(out, creds);
      } else writeSecretFileCreateOnly(out, creds);
    } else if (standing !== undefined) {
      // The replacement lands only over the bytes --replace inspected.
      if (await store.get(key) !== standing) throw new CommandFailure("refused", "CONFLICT", "the standing credential changed after it was inspected; no replacement was made", { target });
      await store.put(key, creds);
      changed.push({ kind: "credential-store", key, space, replaced: true, acknowledged: true });
    } else {
      if (!await store.create(key, creds)) throw new CommandFailure("refused", "CONFLICT", "another writer created the standing credential; its value was not overwritten", { target });
      changed.push({ kind: "credential-store", key, space, acknowledged: true });
      // The workstation filesystem store's canonical key is already this private file.
      // Do not rewrite it after create-only publication or replace another writer's result.
    }
    changed.push({ kind: "private-credential-file", path: out, acknowledged: true });
    const exported = readLocalRecordSource(out, 1024 * 1024, true);
    if (!exported?.equals(Buffer.from(creds, "utf8"))) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "credential publication was acknowledged but the current private output could not be confirmed as this result; no issuance was retried", { target, changed });
    const fromIdentity = carried ? ([["read", values["allow-subscribe"]], ["post", values["allow-publish"]], ["role", values.role]] as const).filter(([, flag]) => flag === undefined).map(([grant]) => grant) : [];
    const grants = profile === "agent" ? { read: allowSubscribe ?? [], post: allowPublish ?? [], role: role ?? null, fromIdentity } : null;
    // The file holds the replacement now, so a later step that fails reports these too.
    replacedWarnings.push(...replacedStillValid(replaced, identity.id, space, name), ...(values.replace ? replaceNotes(replaced, standing !== undefined, profile, space, name, root) : []),
      ...replacedGrantsChanged(replacedGrants, grants, missingDenyRows(standing === undefined ? {} : credsClaims(standing).nats ?? {}, claims.nats ?? {}), space, name));
    // The request sits beside the file, so doctor auth reports this unbounded credential as one asked for.
    let noExpiryRecord: string | null = null;
    // A replaced credential's no-expiry record names bytes that are gone.
    if (replaced && !values["no-expiry"]) {
      const record = noExpiryRecordPath(out);
      try { unlinkSync(record); changed.push({ kind: "no-expiry-record-removed", path: record, acknowledged: true }); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT")
          throw new CommandFailure("partial", "OPERATION_PARTIAL", `the credential was replaced, but the no-expiry record ${record} of the one it replaced was not removed`, { target, remedy: `remove ${record}; it names a credential that is gone` });
      }
    }
    if (values["no-expiry"]) {
      noExpiryRecord = noExpiryRecordPath(out);
      try { writeSecretFileAtomic(noExpiryRecord, noExpiryRecordText(creds)); }
      catch { throw new CommandFailure("partial", "OPERATION_PARTIAL", `the credential was written, but its no-expiry record ${noExpiryRecord} was not, so doctor auth reports it as an unbounded finding`, { target, remedy: `once nothing uses ${out}, remove it and mint it again with --no-expiry` }); }
      changed.push({ kind: "no-expiry-record", path: noExpiryRecord, acknowledged: true });
    }
    // The record lets doctor auth find this file again; it holds no credential.
    if (values.out !== undefined) {
      try { recordCredentialExport(space, { label: name, profile, path: out, root, identity: identity.id, provisioned: values.provision === true }); }
      catch {
        const quoted = shellWord(out);
        throw new CommandFailure("partial", "OPERATION_PARTIAL", `the credential was written to ${out}, but its export record was not, so doctor auth does not list it`, { target, remedy: `mint it again with the same --identity ${quoted} --out ${quoted}${values.provision ? " --provision" : ""} to record it` });
      }
      changed.push({ kind: "credential-export-record", path: out, acknowledged: true });
    }
    const result = { kind: "credential-minted", name, space, profile, identity: identity.id, principal: principalKey(DEV_OWNER, identity.id).key, lifecycleUid: lifecycleUid ?? null, output: out, provisioned: values.provision === true, identityReused: requestedIdentity !== undefined, grants, lifecycleReused: false, expiresAt: claims.exp ?? null, defaultLifetime, noExpiryRecord, replaced: replaced ?? null, secretOnStdout: false, changed };
    const warnings = [...(result.identityReused && profile === "agent" ? [{ code: "NEW_OUT_OF_BAND_LIFECYCLE", target: { space, name }, message: "The native out-of-band mint reuses the nkey, not the old lifecycle UID. Old inbox/DM footprints were not claimed as reused." }] : []), ...replacedWarnings];
    if (values.provision) assertProvisionedExpiry(creds, target);
    writeResult(presentationOf(values), { command: "auth mint", target: { space, name }, result, warnings }, (data): Report => ({ sections: [
      { title: "Private credential written", blocks: [{ kind: "fields", rows: [["Label", data.name], ["Space", data.space], ["Profile", data.profile], ["Principal", data.principal], ["Lifecycle", data.lifecycleUid ?? "not an agent lifecycle"], ...(data.grants ? grantRows(data.grants) : []), ["Private file", data.output], ...(data.replaced ? [["Replaced", `${data.replaced.state === "expired" ? `a credential that expired at ${expiry(data.replaced.expiresAt ?? undefined)}` : data.replaced.state === "revoked" ? `a credential whose key was revoked at ${expiry(data.replaced.revokedAt ?? undefined)}` : "a credential with no expiry claim"}, key ${data.replaced.publicKey}`]] as [string, string][] : []), ["Expiry", data.noExpiryRecord ? `no expiry claim, as --no-expiry asked; recorded in ${data.noExpiryRecord}` : `${expiry(data.expiresAt ?? undefined)}${data.defaultLifetime ? " (the 24-hour default)" : ""}`], ["Broker footprint", data.provisioned ? "native provisioning acknowledged" : "not provisioned by this command"]] }, { kind: "lines", lines: [{ text: "Credential contents were written privately, not printed. Provisioning is not presence, a joined agent or task completion. Fixed observer/admin profiles do not accept agent ACL overrides.", tone: "hint" }] }] },
    ] }));
  } catch (error) {
    for (const warning of replacedWarnings) recordOperationWarning({ ...warning, message: oneLine(warning.message) }, { echo: values.json !== true });
    if (isCommandFailure(error)) {
      const confirmed = [...changed, ...(error.changed ?? [])];
      if (error.outcome === "unknown") throw new CommandFailure("unknown", "OPERATION_UNKNOWN", error.message, { target, changed: confirmed, remedy: error.remedy });
      if (confirmed.length) throw new CommandFailure("partial", "OPERATION_PARTIAL", error.message, { target, changed: confirmed, remedy: error.outcome === "partial" && error.remedy ? error.remedy : "inspect the named identity, lifecycle and private output before another mint" });
      throw error;
    }
    if (mayHaveProvisioned || publicationStarted) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "provisioning or private publication started, but the final credential outcome is unconfirmed; no mint was retried", { target, changed, remedy: "inspect the original identity/lifecycle and output; do not allocate another identity blindly" });
    throw new CommandFailure("refused", "SCHEMA_INVALID", "native credential preparation failed before provisioning or private publication; file values and secret material were not printed", { target });
  } finally { renewLock?.release(); held?.release(); }
}

const channelList = (channels: readonly string[]) => channels.length ? channels.join(", ") : "no channel";

/** The receipt rows for an agent credential's grants, naming those carried from `--identity`. */
function grantRows(grants: AgentGrantSummary & { fromIdentity: readonly string[] }): [string, string][] {
  const carried = (grant: string) => grants.fromIdentity.includes(grant) ? " (carried from --identity)" : "";
  return [["May read", `${channelList(grants.read)}${carried("read")}`], ["May post", `${channelList(grants.post)}${carried("post")}`], ["Role", `${grants.role ?? "none"}${carried("role")}`]];
}

async function provisionForMint(auth: SpaceAuth, identity: Identity, options: MintOpts & { lifecycleUid: string }, target: MeshTarget,
  onProvisioning: () => void, onProvisioned: () => void): Promise<void> {
  await withProvisioner({ space: target.space, servers: target.server, tls: target.tlsRequired, auth }, "mint-provisioner", async (provisioner) => {
    onProvisioning();
    await provisionAgentDurables(provisioner, { owner: DEV_OWNER, actor: identity.id, lifecycleUid: options.lifecycleUid }, { ...options, subscribe: options.allowSubscribe });
    onProvisioned();
  });
}
