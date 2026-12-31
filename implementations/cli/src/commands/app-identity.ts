import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  acquireLock,
  acquireLockAsync,
  agentFilePath,
  checkConversationSelection,
  DEV_OWNER,
  deprovisionAgent,
  dialerFor,
  eventChannel,
  isConversationBaseline,
  isReachable,
  loadAgentFile,
  mintCreds,
  mintLifecycleUid,
  mkSecretDir,
  newIdentity,
  patternInAllow,
  processStartToken,
  provisionAgent,
  readPluginChannelSpaceState,
  resolveReadAcl,
  standaloneConnectOpts,
  type AgentDef,
  type ConversationGrant,
  type ConversationPending,
  type ConversationSelection,
  type FlagSpec,
  type FlagValues,
  type ParsedArgs,
} from "@cotal-ai/core";
import { activateTerminalSeat, defaultPersonaRef, homeCotalDir, isWorkspaceTargetError, issueTerminalSeat, resolveTargetOrThrow, retireTerminalSeat, type MeshTarget } from "@cotal-ai/workspace";
import { withProvisioner } from "../lib/provisioner.js";
import { CatalogLockRefusal, prepareCatalogCommand } from "./sync.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { displayCmd } from "../lib/self-exec.js";
import { cliVersion } from "../seed/paths.js";
import { defaultPersonaFix } from "../lib/default-persona.js";
import { liveMeshNames } from "../lib/live-names.js";
import { ConversationRefusal, ConversationRequestError, isUserAppDir, provisionUserApp, releaseUserApp, retireDeadUserApps, retireUserApp, retireUserAppSession, savedUserAppApproval } from "../lib/app-user-identity.js";

/** Every conversation identity on an open or static mesh has a fresh `mkdtemp` directory with this
 *  prefix, which retire removes. It is made under {@link recordRoot}, which a reboot keeps, so the
 *  next connection still retires the identity of a host the reboot ended (#7372). Earlier versions
 *  made it under the OS temp dir, so directories there are still read and retired. */
const CRED_DIR_PREFIX = "cotal-app-identity-";
const recordRoot = (): string => join(homeCotalDir(), "app-identities");
/** The file in that directory that says what to retire. It carries no secret. */
const RECORD = "identity.json";
/** A native conversation identity, as the hosts pass it. */
const SESSION = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * `cotal app-identity`: machine-facing plumbing for a personal app conversation. The local server
 * of the Claude or Codex plugin runs it to open one conversation's own identity on the selected
 * mesh, and again to retire it. It prints one JSON line on stdout and nothing else there. The credential is
 * never in that line: it goes to a 0600 file whose path the env names. Every identity belongs to the
 * native conversation the host names. On a signed-in mesh a new one opens only after a person
 * approves it at the mesh's authority. On an open or static mesh this computer runs, it opens with
 * the grant a bare `cotal spawn` gets there, and a static mesh's own signing authority issues it.
 */
export const appIdentityFlags = [
  { name: "name", type: "string", value: "<name>", description: "provision: the agent name to open, exactly" },
  { name: "space", type: "string", value: "<space>", description: "the mesh to use; defaults as `cotal spawn` does" },
  { name: "dir", type: "string", value: "<dir>", description: "retire: the credential directory provision returned" },
  { name: "session", type: "string", value: "<id>", description: "provision, retire-session or saved-approval: the native conversation identity, required" },
  { name: "events", type: "boolean", description: "provision: a real native transcript source is bound" },
  { name: "watch-approval", type: "boolean", description: "provision: check an approval without claiming issued material" },
  { name: "selection", type: "string", value: "<json>", description: "provision: channels, role and capabilities to request within your own grant" },
  { name: "suggest", type: "boolean", description: "provision: on a signed-in mesh whose authority offers suggestions, a new request suggests spawn and run" },
  // Every provision on a signed-in mesh needs a person's approval, with or without this flag. A caller
  // passes it so that an earlier CLI, which opened signed-in identities without approval, refuses
  // the unknown flag first.
  { name: "require-approval", type: "boolean", description: "provision: on a signed-in mesh, the caller accepts only an identity a person approved" },
  { name: "plugin-release", type: "string", value: "<version>", description: "the release of the plugin calling, which must be this CLI's own" },
] as const satisfies readonly FlagSpec[];

/** A plugin a harness keeps loaded across a Cotal update runs the CLI it was set up with, which an
 *  update may have replaced. A plugin that names its release is refused unless it is this CLI's own,
 *  so the two never run as a mismatched pair. */
export function pluginSkew(pluginRelease: string | undefined, cli: string): string | undefined {
  if (pluginRelease === undefined || pluginRelease === cli) return undefined;
  return `This chat's Cotal plugin is ${pluginRelease} and the Cotal CLI is now ${cli}. ` +
    "Finish or pause your chats before restarting the app or gateway to load the updated plugin. If the versions still differ, run Cotal setup again. Nothing was changed.";
}

/** What the record in a credential directory says. `owner` is the process that ran provision and
 *  `session` the native conversation it serves. `alias` reserves its name before presence starts;
 *  on a static mesh it also names the issued terminal seat. Older records may lack these fields. */
interface IdentityRecord {
  space: string;
  id: string;
  lifecycleUid: string;
  owner: number;
  /** The owner's process start token, so a pid reused after a reboot is not read as the owner. */
  ownerStart?: string;
  session?: string;
  alias?: string;
}

/** `pending` names the request a person has not decided yet and the page where they decide it. It
 *  carries no credential, secret or path. Provisioning again replays that same request. `refused`
 *  says the authority recorded a decision that issued nothing and the saved request is gone; any
 *  other error leaves the request saved for the next replay. `retryable: false` stops automatic
 *  polling without asserting that the identity was never issued. */
export type AppIdentityReply =
  | { ok: true; env: Record<string, string>; retire?: { dir: string }; grant?: ConversationGrant; accessChanged?: true }
  | ({ ok: false; pending: true; error?: string; watchOnly?: true } & ConversationPending)
  | { ok: false; taken: true }
  | { ok: false; error: string; refused?: ConversationRefusal["decision"]; retryable?: boolean };

function reply(r: AppIdentityReply | { ok: true; savedApproval?: string }): void {
  process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exitCode = r.ok ? 0 : 1;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function appIdentity(args: ParsedArgs): Promise<void> {
  const values = args.values as FlagValues<typeof appIdentityFlags>;
  const verb = args.positionals[0];
  const skew = pluginSkew(values["plugin-release"], cliVersion());
  if (skew) return reply({ ok: false, error: skew, retryable: false });
  try {
    if (verb === "provision" && args.positionals.length === 1) return reply(await provision(values));
    if (verb === "retire" && args.positionals.length === 1) return reply(await retire(values));
    if (verb === "release" && args.positionals.length === 1 && values.dir) {
      releaseUserApp(values.dir);
      return reply({ ok: true, env: {} });
    }
    if (verb === "retire-session" && args.positionals.length === 1 && values.session) {
      await retireUserAppSession(values.session);
      return reply({ ok: true, env: {} });
    }
    if (verb === "reap" && args.positionals.length === 1) return reply(await reap(values));
    if (verb === "saved-approval" && args.positionals.length === 1) return reply({ ok: true, savedApproval: await savedUserAppApproval(values.session) });
    reply({ ok: false, error: "usage: cotal app-identity provision --name <name> [--space <space>] | retire --dir <dir> | release --dir <dir> | retire-session --session <id> | reap [--space <space>] | saved-approval --session <id>" });
  } catch (e) {
    reply({ ok: false, error: errorText(e), ...(e instanceof ConversationRefusal ? { refused: e.decision } : {}),
      ...(e instanceof ConversationRequestError ? { retryable: e.retryable } : {}) });
  }
}

/** The mesh the conversation joins, resolved as a bare `cotal spawn` resolves it: `--space`, then
 *  the `cotal use` mesh, then the working directory's project, then the only one running. Without
 *  `--space` it first sweeps the registry, so a recorded mesh whose broker is down does not count
 *  as running. A present `--space` that is blank is not a default: it names no mesh. */
function target(space: string | undefined): Promise<MeshTarget> {
  if (space !== undefined && !space.trim()) throw new Error("--space needs a space name; a blank name selects no mesh");
  return resolveTargetOrThrow(space !== undefined ? { space } : {});
}

async function provision(values: FlagValues<typeof appIdentityFlags>): Promise<AppIdentityReply> {
  const name = values.name?.trim();
  if (!name) return { ok: false, error: "provision needs --name <name>" };
  const requested: unknown = values.selection === undefined ? undefined : JSON.parse(values.selection);
  const baseline = isConversationBaseline(requested);
  const selection = requested === undefined || baseline ? undefined : checkConversationSelection(requested);
  if (selection && selection.v !== 1) return { ok: false, error: "--selection must be version 1; version 2 is used only where the mesh takes it, and nothing was requested" };
  let t: MeshTarget;
  try { t = await target(values.space); }
  catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (!isWorkspaceTargetError(cause)) throw error;
    if (values.space !== undefined && cause.code === "unknown-space") {
      // A conversation can name a space created since the computer last synced. Refresh on a
      // registry miss only; do not retry an identity or approval operation.
      // A held catalog lock keeps the lock's own text here, which names the file a person may remove.
      await prepareCatalogCommand({ positionals: [], raw: [], values: { space: values.space } }, false, "app-identity")
        .catch((e: unknown) => { throw e instanceof CatalogLockRefusal ? e.cause : e; });
      t = await target(values.space);
    } else {
      if (values.space !== undefined || cause.code !== "ambiguous-target" || !cause.details.spaces?.length) throw error;
      const choices = cause.details.spaces.map(space => JSON.stringify(space)).join(", ");
      return { ok: false, error: `Choose a mesh for this conversation: ${choices}. If the person named one, use it; otherwise ask which mesh they want. Call cotal_connect with that name in the space argument. No approval was requested.` };
    }
  }
  if (t.mode === "user") {
    const connection = await provisionUserApp(t, name, values.session, values.events === true, selection, values["watch-approval"] === true, values.suggest === true && !baseline, baseline);
    return "pending" in connection ? { ok: false, pending: true, watchOnly: true, ...connection.pending, ...(connection.reason ? { error: connection.reason } : {}) } : { ok: true, ...connection };
  }
  // An empty request opens only where a person approves it; here it would become the default persona's grant.
  if (baseline) return { ok: false, error: `an empty capabilities list asks for neither only on a signed-in mesh; on "${t.space}" leave capabilities out or name what you need. Nothing was opened` };
  // What a host that died without retiring left behind is retired first.
  const retired = await retireOrphans();
  return provisionLocal(t, name, values.session, values.events === true, selection, retired);
}

/** What to run when the persona a bare spawn loads is missing. `up` in the root of a space this
 *  machine started writes the `default` one; another name comes from `COTAL_DEFAULT_PERSONA`. */
function missingPersonaNext(persona: string, t: MeshTarget): string {
  if (persona !== "default") return "Create it, or point COTAL_DEFAULT_PERSONA at a persona that exists.";
  const fix = defaultPersonaFix(t);
  return fix.cwd ? `Run \`${fix.command}\` in ${fix.cwd} to write it.` : `Create it with \`${fix.command}\`.`;
}

/** The grant a conversation gets on an open or static mesh: the channels, role and capabilities of
 *  the persona a bare `cotal spawn` loads there, or the part of them a selection names. A selection
 *  only narrows, and an item the persona does not hold refuses the whole request. */
function localGrant(def: AgentDef, selection?: ConversationSelection, pluginChannelsEnabled = false): { subscribe: string[]; grant: ConversationGrant } {
  const subscribe = def.subscribe ?? [];
  const operatorDefault = def.channelAccess === "starter" ? [">"] : undefined;
  const allowSubscribe = resolveReadAcl(subscribe, def.allowSubscribe ?? operatorDefault, pluginChannelsEnabled);
  const allowPublish = def.allowPublish ?? operatorDefault ?? [];
  const role = def.role ?? null;
  const scope = def.capabilities ?? [];
  if (!selection) return { subscribe, grant: { scope, role, allowSubscribe, allowPublish, subscribe: [] } };
  for (const capability of selection.capabilities.filter((c) => !c.startsWith("role:")))
    if (!scope.includes(capability)) throw new Error(`capability "${capability}" is not within what this mesh's default persona grants; nothing was opened`);
  if (selection.role !== null && selection.role !== role)
    throw new Error(`the role "${selection.role}" is not within what this mesh's default persona grants; nothing was opened`);
  for (const { channel, access } of selection.channels)
    if (!patternInAllow(allowSubscribe, channel, pluginChannelsEnabled) || (access === "read-post" && !patternInAllow(allowPublish, channel, pluginChannelsEnabled)))
      throw new Error(`channel "${channel}" (${access}) is not within what this mesh's default persona grants; nothing was opened`);
  return { subscribe: [], grant: {
    scope: [...selection.capabilities], role: selection.role, subscribe: [], endpoints: [],
    allowSubscribe: selection.channels.map((c) => c.channel),
    allowPublish: selection.channels.filter((c) => c.access === "read-post").map((c) => c.channel),
  } };
}

async function pluginChannelsEnabledForLocalApp(target: MeshTarget): Promise<boolean> {
  if (!target.auth) return false;
  const identity = newIdentity();
  const creds = await mintCreds(target.auth, identity, "provisioner");
  const nc = await dialerFor(target.server)({ servers: target.server, ...standaloneConnectOpts({ creds, tls: target.tlsRequired }), inboxPrefix: `_INBOX_${identity.id}`, reconnect: false });
  try {
    return (await readPluginChannelSpaceState(await jetstreamManager(nc), target.space)).state.enabled;
  } finally {
    await nc.close().catch(() => {});
  }
}

/** Open one native conversation's identity on an open or static mesh this computer runs. A static
 *  mesh's own signing authority issues it as a terminal seat (SPEC 13.15) scoped to its grant, with
 *  the durable footprint of a foreground spawn; the credential stays in this account's private
 *  files. An open mesh takes no credential. Either way a record names the conversation, so the
 *  conversation holds one identity at a time and what its host leaves behind is retired. */
async function provisionLocal(t: MeshTarget, name: string, session: string | undefined, events: boolean, selection?: ConversationSelection, retired: ReadonlySet<string> = new Set()): Promise<AppIdentityReply> {
  if (!session || !SESSION.test(session))
    return { ok: false, error: `a conversation needs its native session identity before connecting, and this app supplies none; nothing was opened on "${t.space}"` };
  const root = recordRoot();
  mkSecretDir(root);
  const lock = acquireLock(join(root, `session-${createHash("sha256").update(session).digest("hex")}.lock`), { waitMs: 0 });
  try {
    // Different native sessions must serialize their name check and reservation too. The record
    // keeps the name taken after this lock is released, including while the host starts presence.
    const nameLock = await acquireLockAsync(join(root, `name-${createHash("sha256").update(JSON.stringify([t.space, name])).digest("hex")}.lock`), { waitMs: 20_000 });
    try { return await provisionLocalLocked(t, name, session, events, selection, retired); }
    finally { nameLock.release(); }
  } finally { lock.release(); }
}

async function provisionLocalLocked(t: MeshTarget, name: string, session: string, events: boolean, selection?: ConversationSelection, retired: ReadonlySet<string> = new Set()): Promise<AppIdentityReply> {
  if (t.mode === "auth" && !t.auth)
    return { ok: false, error: `the mesh "${t.space}" takes static credentials, and this account holds no signing authority for it in ${t.root}, so no identity was opened` };
  if (t.policy?.events === "required" && !events)
    return { ok: false, error: "this mesh requires a real native conversation event source; no identity was opened" };
  const records = localRecords();
  const held = records.find(({ record }) => record.session === session && ownerAlive(record));
  if (held) return { ok: false, error: `this native conversation already has a live identity on "${held.record.space}"; disconnect it before connecting again` };
  const taken = await liveMeshNames({ ...t, tls: t.tlsRequired }, retired);
  // A bare `cotal up` starts this mesh only in its own folder; anywhere else it starts a new space.
  if (!taken) return { ok: false, error: `the mesh "${t.space}" at ${t.server} is not answering. Start it with \`${displayCmd()} up --root ${shellWord(t.root)}\`.` };
  if (taken.has(name) || records.some(({ record }) => record.space === t.space && record.alias === name))
    return { ok: false, taken: true };
  const persona = defaultPersonaRef();
  let def: AgentDef;
  try {
    def = loadAgentFile(agentFilePath(t.root, persona));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { ok: false, error: `no "${persona}" persona in ${t.personaRoot} for the mesh "${t.space}". ${missingPersonaNext(persona, t)}` };
    throw e;
  }
  const legacyGrant = localGrant(def, selection);
  const pluginChannelsEnabled = await pluginChannelsEnabledForLocalApp(t);
  const { subscribe, grant } = pluginChannelsEnabled ? localGrant(def, selection, true) : legacyGrant;
  const identity = newIdentity();
  const lifecycleUid = mintLifecycleUid();
  // The conversation publishes its own activity on its own event channel, as a spawned seat does.
  const allowPublish = events ? [eventChannel({ owner: DEV_OWNER, actor: identity.id }), ...grant.allowPublish] : grant.allowPublish;
  const env: Record<string, string> = {
    COTAL_SPACE: t.space, COTAL_SERVERS: t.server, COTAL_NAME: name, COTAL_TLS: t.tlsRequired ? "1" : "0",
    COTAL_ID: identity.id, COTAL_LIFECYCLE_UID: lifecycleUid, COTAL_CAPABILITIES: grant.scope.join(","),
    COTAL_SUBSCRIBE: subscribe.join(","), COTAL_ALLOW_SUBSCRIBE: grant.allowSubscribe.join(","), COTAL_ALLOW_PUBLISH: allowPublish.join(","),
    ...(grant.role ? { COTAL_ROLE: grant.role } : {}), COTAL_WORKSPACE_ROOT: homeCotalDir(), ...(events ? { COTAL_EVENTS: "1" } : {}),
    ...(t.policy?.events === "required" ? { COTAL_EVENTS_REQUIRED: "1" } : {}),
  };
  const dir = mkdtempSync(join(recordRoot(), CRED_DIR_PREFIX));
  // Written before anything reaches the broker, so a provision killed partway still leaves a record.
  const ownerStart = processStartToken(process.ppid);
  const record: IdentityRecord = { space: t.space, id: identity.id, lifecycleUid, owner: process.ppid, ...(ownerStart === undefined ? {} : { ownerStart }), session, alias: name };
  writeFileSync(join(dir, RECORD), JSON.stringify(record), { mode: 0o600 });
  const reply = { ok: true as const, env, retire: { dir }, grant: { ...grant, allowPublish } };
  if (!t.auth) return reply;
  const auth = t.auth;
  const seatTarget = { server: t.server, space: t.space, tlsRequired: t.tlsRequired, auth };
  const seat = { actor: identity.id, alias: name, lifecycleUid };
  let acceptedToken: string;
  try {
    const creds = await withProvisioner({ space: t.space, servers: t.server, tls: t.tlsRequired, auth }, "app-provisioner", async (prov) => {
      await activateTerminalSeat(seatTarget, seat);
      return issueTerminalSeat(seatTarget, seat, undefined, (issue) => {
        acceptedToken = issue.issued.acceptedToken;
        return provisionAgent(prov, auth, identity, {
          subscribe, allowSubscribe: grant.allowSubscribe, allowPublish, ...(grant.role ? { role: grant.role } : {}), capabilities: grant.scope,
          lifecycleUid, expiresAt: issue.expiresAt, issued: issue.issued, issuance: issue.issuance, pluginChannelsEnabled,
        });
      });
    });
    writeFileSync(join(dir, "agent.creds"), creds, { mode: 0o600 });
  } catch (e) {
    await retireLocalAppIdentity(dir).catch(() => {});
    throw e;
  }
  return { ...reply, env: { ...env, COTAL_CREDS: join(dir, "agent.creds"), COTAL_ACCEPTED_TOKEN: acceptedToken! } };
}

async function retire(values: FlagValues<typeof appIdentityFlags>): Promise<{ ok: true } | AppIdentityReply> {
  if (!values.dir) return { ok: false, error: "retire needs --dir <dir>" };
  if (isUserAppDir(values.dir)) await retireUserApp(values.dir);
  else await retireLocalAppIdentity(values.dir);
  return { ok: true };
}

/** On a signed-in mesh, retire the saved conversations whose server process has exited. The
 *  connector runs this after a connection, so the connection never waits for that cleanup. */
async function reap(values: FlagValues<typeof appIdentityFlags>): Promise<{ ok: true }> {
  const t = await target(values.space);
  if (t.mode === "user") await retireDeadUserApps(t);
  return { ok: true };
}

/** Remove what provision made in `dirArg`: on an auth mesh the identity's issuance gate and broker
 *  footprint first, with credentials pinned to that one identity, then the credential, the record and
 *  the directory. The directory must have provision's shape, and only those two files go, so a wrong
 *  path removes nothing else. When the broker footprint cannot be removed the files stay, so a
 *  later attempt still knows what to retire. */
export async function retireLocalAppIdentity(dirArg: string): Promise<void> {
  const dir = resolve(dirArg);
  if (!recordParents().includes(dirname(dir)) || !basename(dir).startsWith(CRED_DIR_PREFIX) || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`refusing to remove ${dirArg}: not a credential directory provision made`);
  const record = JSON.parse(readFileSync(join(dir, RECORD), "utf8")) as IdentityRecord;
  const t = await target(record.space);
  if (t.auth) {
    if (!(await isReachable(t.server))) throw new Error(`the mesh "${t.space}" at ${t.server} is not answering, so ${record.id} keeps its broker footprint`);
    if (record.alias)
      await retireTerminalSeat({ server: t.server, space: t.space, tlsRequired: t.tlsRequired, auth: t.auth },
        { actor: record.id, alias: record.alias, lifecycleUid: record.lifecycleUid });
    const creds = await mintCreds(t.auth, newIdentity(), "deprovisioner", { deprovisionTarget: { principal: record.id, lifecycleUid: record.lifecycleUid } });
    await deprovisionAgent({ servers: t.server, space: t.space, tls: t.tlsRequired, targetId: record.id, lifecycleUid: record.lifecycleUid, creds });
  }
  rmSync(join(dir, "agent.creds"), { force: true });
  rmSync(join(dir, RECORD), { force: true });
  if (existsSync(dir)) rmdirSync(dir);
}

/** This user's credential directories with a readable record. Unreadable or half-written ones are
 *  left for a later provision. */
function localRecords(): Array<{ dir: string; record: IdentityRecord }> {
  const uid = process.getuid?.();
  return recordParents().flatMap((parent) => (existsSync(parent) ? readdirSync(parent) : []).flatMap((name) => {
    if (!name.startsWith(CRED_DIR_PREFIX)) return [];
    const dir = join(parent, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) return [];
      return [{ dir, record: JSON.parse(readFileSync(join(dir, RECORD), "utf8")) as IdentityRecord }];
    } catch {
      return [];
    }
  }));
}

/** Where credential directories are: {@link recordRoot}, then the OS temp dir earlier versions used. */
function recordParents(): string[] {
  return [...new Set([resolve(recordRoot()), resolve(tmpdir())])];
}

/** Retire every credential directory of this user's whose owning process is gone: a host killed
 *  before it could retire. One that cannot be retired now stays for the next provision. */
async function retireOrphans(): Promise<Set<string>> {
  const retired = new Set<string>();
  for (const { dir, record } of localRecords()) {
    if (ownerAlive(record)) continue;
    try {
      await retireLocalAppIdentity(dir);
      retired.add(record.lifecycleUid);
    } catch {
      // Keep both the recovery record and the name reservation until retirement succeeds.
    }
  }
  return retired;
}

/** Whether the record's owner still runs. A pid that runs with another start token was reused, as
 *  after a reboot, so its owner is gone. Without a token to compare, a running pid reads as alive
 *  and its directory is kept. */
function ownerAlive(record: IdentityRecord): boolean {
  if (!alive(record.owner)) return false;
  const start = record.ownerStart === undefined ? undefined : processStartToken(record.owner);
  return start === undefined || start === record.ownerStart;
}

/** Whether `pid` names a running process. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
