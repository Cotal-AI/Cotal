import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  acquireLock, assertLifecycleToken, canonicalJson, checkConversationApprovalDecision, checkConversationApprovalPending, checkConversationPendingAnswer,
  CONVERSATION_SELECTION_VERSIONS, CONVERSATION_SUGGESTED, checkConversationSelection, checkConversationSuggested, conversationApprovalRefusal, conversationGrant, deprovisionAgent, isReachable, mintCreds, mkSecretDir, newIdentity,
  principalKey, provisionAgentDurables, processStartToken, registry, resolveAuthProvider, writeSecretFileAtomic, type AuthProvider,
  type ConversationApprovalPending, type ConversationApprovalRefusal, type ConversationGrant, type ConversationPending, type ConversationSelection, type ConversationSuggested,
} from "@cotal-ai/core";
import { authDir, checkDiscoveryDocument, checkIdpUrl, codeSpan, discoveryDocumentUrl, pinnedFetch, getSpaceAuth, homeCotalDir, loginRecoveryCommand, oneLine, resolveTargetOrThrow, spaceSegment, userAuthStateDir, windowsShellWord, workspaceSecretStore, type ConversationAccount, type ConversationSignOut, type MeshTarget, type UnconfirmedConversation } from "@cotal-ai/workspace";
import { CONVERSATION_RESUME_PREFIX, type ConversationResumeProof } from "@cotal-ai/workspace/conversation-resume";
import {
  agentCapRefusal, checkConversationMaterial, conversationRetirementPhase, discoverConversationAuthority, legacyAgentCapRefusal, legacyNameTakenRefusal, nameTakenRefusal, selectionRefusal, signedInSpace,
  type ConversationAuthority, type ConversationMaterial,
} from "./conversation-identity.js";
import { withProvisioner } from "./provisioner.js";
import { shellWord } from "./endpoint-errors.js";
import { confirmConversationResume, ConversationRequestError, createResumeProof, matchesResumeBinding, resumeToken } from "./conversation-resume.js";

type RetirementTarget = Pick<MeshTarget, "space" | "root" | "server" | "tlsRequired" | "userAuth">;

interface SavedIdentity {
  v: 1;
  space: string;
  root: string;
  trust: string;
  /** Original registration pins, used only to retire at the authority that issued this request. */
  retirementTarget?: RetirementTarget;
  signOutCleanup?: true;
  session: string;
  requestId: string;
  replaces?: string;
  label: string;
  token: string;
  /** When present, token is the exchange secret's hash, not the secret itself. */
  proof?: ConversationResumeProof;
  /** Issued proofless approval whose exchange secret has been discarded. */
  tokenHashOnly?: true;
  /** Opaque key for the approving IdP account. An unbound saved proof cannot resume. */
  accountKey?: string;
  state: "creating" | "ready" | "retiring";
  consumer: { pid: number; start?: string };
  /** What the identity was requested with beyond its own event channel. Fixed at creation. */
  selection?: ConversationSelection;
  /** Advisory capabilities the creation request carried beside `selection`. Fixed at creation and
   *  bound into the resume commitment only when present. */
  suggested?: ConversationSuggested;
  /** Set where the authority takes version 2 and the request has a selection or may suggest one: it says that it
   *  also reads an approval in that version. A request that asks for nothing does not say so, and refuses such an
   *  approval. Fixed at creation, so a replay says the same as the request it repeats. */
  selectionVersions?: readonly [1, 2];
  /** `approval` marks a request under connection approval: always one made by this version, and one
   *  saved before with no issued identity from before it is sent again. Its issued answer must
   *  carry the person's decision. */
  remote?: { url: string; idpUrl: string; material?: ConversationMaterial; approval?: { pending?: ConversationApprovalPending } };
  /** Issued before connection approval. A new local identity is refused: no human approval exists here. */
  local?: { owner: string; actor: string; lifecycleUid: string; sentinelCreds?: string };
}

const RECORD = "identity.json";
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const identityRoot = (): string => join(homeCotalDir(), "app-identities");
const trust = (t: RetirementTarget): string => hash(JSON.stringify({ space: t.space, root: t.root, server: t.server, tlsRequired: t.tlsRequired, userAuth: t.userAuth }));

function syncFile(path: string, flags: "r" | "r+" = "r"): void {
  const fd = openSync(path, flags);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function save(dir: string, record: SavedIdentity): void {
  const file = join(dir, RECORD);
  writeSecretFileAtomic(file, JSON.stringify(record));
  // Windows requires write access to flush a file. Directory handles stay read-only on POSIX.
  syncFile(file, "r+");
  if (process.platform !== "win32") syncFile(dir);
  if (record.signOutCleanup) rmSync(signedOutMark(dir, record), { force: true });
}

/** What a sign-out leaves beside a record that a connecting chat holds. It names the request, so it never counts for a later approval. */
const signedOutMark = (dir: string, record: Pick<SavedIdentity, "requestId">): string => `${dir}.${record.requestId}.signed-out`;

/** One that can't be looked for is an error, never "not signed out". */
const markedSignedOut = (dir: string, record: SavedIdentity): boolean => lstatSync(signedOutMark(dir, record), { throwIfNoEntry: false }) !== undefined;

function privateDir(dir: string): void {
  const st = lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)))
    throw new Error("conversation identity state is not an owner-private directory");
}

function read(dir: string): SavedIdentity {
  privateDir(dir);
  const file = join(dir, RECORD);
  const st = lstatSync(file);
  if (!st.isFile() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)))
    throw new Error("conversation identity record is not an owner-private regular file");
  const record = JSON.parse(readFileSync(file, "utf8")) as SavedIdentity;
  if (record.v !== 1 || typeof record.space !== "string" || typeof record.root !== "string" ||
      typeof record.session !== "string" || !/^[A-Za-z0-9_-]{22,64}$/.test(record.requestId) ||
      (record.replaces !== undefined && (typeof record.replaces !== "string" || record.replaces === record.requestId || !/^[A-Za-z0-9_-]{22,64}$/.test(record.replaces))) ||
      (record.tokenHashOnly !== undefined && (record.tokenHashOnly !== true || record.proof || !record.remote?.material)) ||
      !(record.proof || record.tokenHashOnly ? /^[a-f0-9]{64}$/ : /^[A-Za-z0-9_-]{43}$/).test(record.token) || !["creating", "ready", "retiring"].includes(record.state) ||
      !record.consumer || !Number.isInteger(record.consumer.pid) || record.consumer.pid <= 0 ||
      Boolean(record.remote) === Boolean(record.local))
    throw new Error("conversation identity recovery record is invalid; it was retained");
  if (record.retirementTarget && Object.keys(record.retirementTarget).some((key) =>
      !["space", "root", "server", "tlsRequired", "userAuth"].includes(key)))
    throw new Error("conversation retirement pins contain unexpected fields; recovery state was retained");
  if (record.proof && !record.remote) throw new Error("conversation resume proof does not name a signed-in identity");
  if (record.accountKey !== undefined && (typeof record.accountKey !== "string" || !/^[a-f0-9]{64}$/.test(record.accountKey)))
    throw new Error("conversation approval account is invalid; the saved record was retained");
  if (record.selection !== undefined && checkConversationSelection(record.selection).v !== 1)
    throw new Error("the saved selection is not in version 1; the saved record was retained");
  if (record.suggested !== undefined) checkConversationSuggested(record.suggested);
  if (record.selectionVersions !== undefined && canonicalJson(record.selectionVersions) !== canonicalJson(CONVERSATION_SELECTION_VERSIONS))
    throw new Error("conversation selection versions are invalid; the saved record was retained");
  const pending = record.remote?.approval?.pending;
  if (pending !== undefined) checkConversationApprovalPending(pending, new URL(record.remote!.url).origin);
  if (markedSignedOut(dir, record)) record.signOutCleanup = true;
  return record;
}

/** Only the kernel's "no such process" proves a consumer gone, before its identity is reissued or
 *  retired. A live pid whose start token reads differently is not proof: macOS reads that token
 *  through `ps` in the reader's locale and time zone. */
function consumerGone(consumer: SavedIdentity["consumer"]): boolean {
  try { process.kill(consumer.pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** A plain connect that said it reads version 2 is not the request of a caller that asks for nothing (`bare`), so
 *  that caller never replays it. The other way round nothing differs: a request made without the versions, before
 *  the mesh took them, is replayed as it was. */
const saidMore = (record: SavedIdentity, bare: boolean): boolean => bare && record.selection === undefined && record.selectionVersions !== undefined;

/** Whether a saved request, pending or approved and not claimed yet, is not the one this caller makes, for what it
 *  suggests or says it reads. A replacement never carries a suggestion, so only an original can differ in that. */
const suggestionDiffers = (record: SavedIdentity, expected: { suggested?: ConversationSuggested; bare: boolean }): boolean => saidMore(record, expected.bare) ||
  (record.replaces === undefined && canonicalJson(record.suggested ?? null) !== canonicalJson(expected.suggested ?? null));

/** The creation body. A replay sends the same one, so its digest names the same request. */
function creationBody(record: SavedIdentity) {
  return { v: 1 as const, requestId: record.requestId, tokenHash: record.proof || record.tokenHashOnly ? record.token : hash(record.token), label: record.label,
    ...(record.selection ? { selection: record.selection } : {}), ...(record.suggested ? { suggested: record.suggested } : {}),
    ...(record.selectionVersions ? { selectionVersions: record.selectionVersions } : {}) };
}

/** Only a creation request the host asked to suggest for, at an authority that advertises
 *  suggestions v1, carries `suggested`. A resume or an exact replay never builds one. */
const suggestedFor = (authority: ConversationAuthority, suggest: boolean): boolean => suggest && authority.suggestions;

/** An issued answer must carry the person's decision on the approval the request saw. Only the exact
 *  replay of an identity saved as issued before connection approval may carry none. */
function approvalExpectation(record: SavedIdentity): { required: true; id?: string; selectionV2?: boolean } | undefined {
  const remote = record.remote!;
  if (remote.material && !remote.approval) return undefined;
  return { required: true, ...(remote.approval?.pending ? { id: remote.approval.pending.id } : {}), ...(record.selectionVersions ? { selectionV2: true } : {}) };
}

/** Mark a request with no issued identity as under approval before it is sent, so every answer to it
 *  from then on, including one replayed after a crash, needs the person's decision. */
function markUnderApproval(dir: string, record: SavedIdentity): void {
  if (record.remote!.material || record.remote!.approval) return;
  record.remote!.approval = {};
  save(dir, record);
}

/** The authority recorded that nothing was issued for this request, and the saved request is gone.
 *  `decision` says why in a form a host can act on: the person's denial, the approval's expiry, or
 *  a refusal of the proposed selection. */
export class ConversationRefusal extends Error {
  constructor(readonly decision: ConversationApprovalRefusal | "refused", message: string) {
    super(message);
    this.name = "ConversationRefusal";
  }
}

export { ConversationRequestError } from "./conversation-resume.js";

const HELD_APPROVAL_NAME = "The name is in use, and the earlier conversation still holds it.";
const HELD_PROOFLESS_NAME = "This conversation's earlier approval still holds the name and has no resume proof. Connect with another name to request new approval. To end the earlier grant, run `cotal logout` or ask the space operator to revoke the identity.";

function accountRefusalExplanation(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { reason, code, error } = value as Record<string, unknown>;
  switch (reason ?? code ?? error) {
    case "not signed in": return "This computer is not signed in.";
    case "machine-forgotten": return "This computer was forgotten by the account service.";
    case "computer-removed": return "This computer was removed from your account.";
    default: return undefined;
  }
}

/** Use the saved provider pin, not any value from the refusal. */
function accountSignInHint(idpUrl: string): string {
  const checked = checkIdpUrl(idpUrl);
  if (!checked.ok) return " Sign in to the space's provider on this computer again.";
  const url = checked.url.href;
  const word = process.platform === "win32" ? windowsShellWord(url) : shellWord(url);
  if (!word) return ` Sign in on this computer again. Pass the space's provider address ${codeSpan(url)} to \`cotal login --idp\`.`;
  return ` Sign in on this computer again with ${codeSpan(loginRecoveryCommand(url) === "cotal login" ? "cotal login" : `cotal login --idp ${word}`)}.`;
}

/** What the person can change in a request its authority did not accept. It describes the request, since
 *  the authority's own text is never shown. */
function unacceptedRequest(record: SavedIdentity): string {
  const { channels = [], capabilities = [] } = record.selection ?? {};
  const asked = [`a name of ${record.label.length} characters`,
    ...(channels.length ? [`${channels.length} channel${channels.length === 1 ? "" : "s"}`] : []),
    ...(capabilities.length ? [`the permissions ${capabilities.join(", ")}`] : [])];
  return `the space answered HTTP 400. The request asked for ${new Intl.ListFormat("en-GB").format(asked)}. ` +
    `Connect again with a shorter name${asked.length > 1 ? " or fewer permissions" : ""}`;
}

/** What one creation answer proves. A selection refusal, a recorded denial, expiry or cap refusal,
 *  and a pending approval each prove that nothing was issued. A JSON HTTP 400 answer to the `only` send
 *  this client made of the request also ends it. After a replay it does not, since the outcome of the
 *  earlier send is unknown. Any other answer than an exact issued identity leaves the outcome unknown,
 *  so it throws and the request stays saved. */
function creationOutcome(
  record: SavedIdentity, authority: ConversationAuthority, response: { status: number; body: unknown }, what: "creation" | "recovery",
  heldName = HELD_APPROVAL_NAME, only = false,
): { refused: string; decision: ConversationRefusal["decision"] } | { pending: ConversationPending } | { material: ConversationMaterial } {
  const remote = record.remote!;
  if (!remote.material) {
    if (only && response.status === 400) return { refused: unacceptedRequest(record), decision: "refused" };
    const nameTaken = nameTakenRefusal(response.status, response.body, record.requestId);
    if (nameTaken) return { refused: heldName, decision: "refused" };
    const cap = agentCapRefusal(response.status, response.body, authority, record.requestId);
    if (cap) return { refused: cap, decision: "refused" };
    const refusal = selectionRefusal(response.status, response.body);
    if (refusal) return { refused: `${refusal}; no identity was issued`, decision: "refused" };
    const decided = conversationApprovalRefusal(response.status, response.body);
    if (decided === "denied") return { refused: "the person denied this connection; no identity was issued", decision: "denied" };
    if (decided === "expired") return { refused: "the approval expired before this connection was issued; no identity was issued. Connect again to ask again", decision: "expired" };
    if (response.status === 202) {
      const pending = checkConversationPendingAnswer(response.body,
        { requestId: record.requestId, authorityOrigin: new URL(authority.url).origin, proposed: record.selection ?? null });
      if (remote.approval?.pending && canonicalJson(remote.approval.pending) !== canonicalJson(pending.approval))
        throw new Error("conversation identity approval changed while it was pending; its request was retained");
      return { pending };
    }
  }
  if (response.status !== 200 && response.status !== 201) {
    if (legacyNameTakenRefusal(response.status, response.body)) throw new ConversationRequestError(heldName, false);
    const explanation = response.status === 401 ? accountRefusalExplanation(response.body) : undefined;
    const hint = explanation ? `. ${explanation}${accountSignInHint(remote.idpUrl)}`
      : response.status === 400 ? ". The space does not accept that request now. A new conversation can ask again" : "";
    throw new ConversationRequestError(legacyAgentCapRefusal(response.status, response.body) ??
      `conversation identity ${what} answered HTTP ${response.status}; its original request was retained${hint}`,
      response.status >= 500 || [408, 425, 429].includes(response.status));
  }
  return { material: checkConversationMaterial(response.body, authority, record.requestId, record.selection, approvalExpectation(record)) };
}

function request(provider: AuthProvider): NonNullable<AuthProvider["requestConversationIdentity"]> {
  if (!provider.requestConversationIdentity) throw new Error("the auth provider does not support conversation identity authority");
  return provider.requestConversationIdentity.bind(provider);
}

function account(provider = resolveAuthProvider()): ConversationAccount | undefined {
  return registry.all<ConversationAccount>("conversation-account").find((extension) => extension.name === provider.name);
}

function requestForRecord(provider: AuthProvider, record: SavedIdentity): ReturnType<typeof request> {
  if (!record.accountKey) return request(provider);
  const binding = account(provider);
  if (!binding) throw new Error("the auth provider cannot check the saved approval's account; nothing was sent");
  return (input) => binding.request(record.accountKey!, input);
}

/** A connected conversation identity: its environment, where to retire it, and its exact grant. */
export interface UserAppConnection {
  env: Record<string, string>;
  retire: { dir: string };
  grant: ConversationGrant;
  accessChanged?: true;
}

type UserAppResult = UserAppConnection | { pending: ConversationPending; reason?: string };

/** The refusal for an app that supplies no native session, such as Claude Desktop chat: it names
 *  the hosted connector the space advertises, the path such an app joins through. */
async function noNativeSession(target: MeshTarget): Promise<string> {
  const s = await signedInSpace(target);
  const next = s.hostedConnector ? `connect this app through the hosted connector of "${s.space}" instead: ${s.hostedConnector}`
    : s.unread ? `the hosted connector of "${s.space}" could not be read (${s.unread})`
    : `"${s.space}" advertises no hosted connector`;
  return `a signed-in conversation needs its native session identity before connecting, and this app supplies none; ${next}`;
}

/** The session key is supplied by the native host, not guessed from a parent pid or an open inbox.
 *  A new request waits for a person's approval: until it is decided this returns `pending`, and
 *  connecting again replays the same saved request and secret. A `baseline` request asks for neither
 *  spawn nor run: it is refused while this session holds any saved record that is not a request of
 *  the same bare kind, since resuming that record would hand it the grant it was approved with. */
export async function provisionUserApp(
  target: MeshTarget, name: string, session: string | undefined, events: boolean, selection?: ConversationSelection, watch = false, suggest = false,
  baseline = false,
): Promise<UserAppResult> {
  if (selection && selection.v !== 1)
    throw new Error("a caller's own selection must be version 1; version 2 is used only where the mesh takes it, and no identity was requested");
  if (!session || !/^[A-Za-z0-9_-]{1,128}$/.test(session)) throw new Error(await noNativeSession(target));
  const root = identityRoot();
  mkSecretDir(root);
  privateDir(root);
  // Space-specific records remain the recovery authority. Serialize across spaces as well so two
  // hosts cannot open different identities for the same native conversation at the same time.
  const sessionLock = acquireLock(join(root, `session-${hash(session)}.lock`), { waitMs: 0 });
  try {
    if (baseline) refuseBaselineOverSavedRecord(session, target.space);
    await prepareOtherSpaces(session, target.space);
    return await provisionOnSpace(target, name, session, events, selection, watch, suggest);
  } finally { sessionLock.release(); }
}

/** A pending request, an approved one that nobody claimed and that proposed nothing (what a baseline
 *  request itself saves, and its own call claims), and a retiring record are what a baseline request
 *  may meet. Every other saved record of the session, issued or not, with a proof or without, would
 *  resume with its full grant. A record unreadable at this space's own key is held too, since its
 *  grant is unknown. */
function refuseBaselineOverSavedRecord(session: string, space: string): void {
  const root = identityRoot();
  const settled = (record: SavedIdentity): boolean => ending(record) ||
    (record.state === "creating" && !!record.remote && (!record.remote.material || (record.selection === undefined && record.suggested === undefined && record.selectionVersions === undefined)));
  const held = !existsSync(root) ? [] : readdirSync(root).filter((entry) => {
    const dir = join(root, entry);
    if (!isUserAppDir(dir) || !existsSync(join(dir, RECORD))) return false;
    try {
      const record = read(dir);
      return record.session === session && !settled(record);
    } catch { return entry === primaryKey(space, session); }
  });
  if (held.length)
    throw new Error("an explicit empty selection selects no permissions, and this conversation has a saved approval that it would not resume. " +
      "Omit the permission arguments to reconnect with it, or disconnect it before asking again. Nothing was requested");
}

/** A native session has one live consumer. Ready approvals on other spaces stay intact. */
async function prepareOtherSpaces(session: string, space: string): Promise<void> {
  const records = [...savedSessionRecords(session)];
  const retire: string[] = [];
  for (const { dir, record } of records) {
    if (record.state !== "retiring" && record.consumer.pid !== process.ppid && !consumerGone(record.consumer))
      throw new Error(record.space === space ? "this native conversation still has a live inbox consumer; no identity was reissued"
        : "this native conversation still has a live consumer on another space; disconnect it before choosing another");
    if (record.space === space) continue;
    if (!hasIssuedApproval(record) && !await endsAtSignIn(record)) retire.push(dir);
  }
  for (const dir of retire) await retireUserApp(dir);
}

/** A sign-out left it, and its account isn't known or isn't signed in here now. It doesn't connect again, so it holds up nothing meanwhile. */
const endsAtSignIn = async (r: SavedIdentity): Promise<boolean> => r.signOutCleanup === true && !!r.remote && (!r.accountKey || await account()?.key(r.remote.idpUrl) !== r.accountKey);

async function provisionOnSpace(
  target: MeshTarget, name: string, session: string, events: boolean, selection?: ConversationSelection, watch = false, suggest = false,
): Promise<UserAppResult> {
  const first = await provisionRequest(target, name, session, events, selection, watch, suggest);
  if (!("signedInLate" in first)) return first;
  await retire(first.signedInLate, (record) => record.state === "creating" && !record.remote?.material);
  const next = await provisionRequest(target, name, session, events, selection, watch, suggest);
  if ("signedInLate" in next) throw new Error("the pending request could not be replaced after sign-in; it was retained");
  const replaced = "This computer is now signed in, so the pending request was replaced by one whose approval can survive a restart. The earlier approval link no longer works.";
  return "pending" in next ? { ...next, reason: [replaced, next.reason].filter(Boolean).join(" ") } : next;
}

/**
 * Walk the saved replacement chain to the directory this pass writes in. Each step checks that the
 * staged replacement is this conversation's, finishes any sign-in its record needs, and prepares it;
 * a request id seen twice is a corrupt history rather than a loop to tolerate. `heldName` becomes the
 * proofless name when a prior approval under this label was issued without proof.
 */
async function walkReplacementChain(o: {
  root: string; dir: string; name: string; session: string;
  expected: Parameters<typeof prepareSavedIdentity>[1];
  authority: Parameters<typeof prepareSavedIdentity>[2];
  prepared: Awaited<ReturnType<typeof prepareSavedIdentity>>;
  saved: SavedIdentity | undefined;
}): Promise<{ dir: string; reason?: string; resumed?: ResumedApproval; replaces?: string; heldName: string }> {
  let { dir } = o;
  let { reason, resumed } = o.prepared;
  let replaces: string | undefined;
  let heldName = HELD_APPROVAL_NAME;
  const visited = new Set<string>();
  for (let prior = o.prepared.replacement ? o.saved : undefined; prior;) {
    if (prior.label === o.name && !prior.proof && hasIssuedApproval(prior)) heldName = HELD_PROOFLESS_NAME;
    replaces = prior.requestId;
    if (visited.has(replaces)) throw new Error("saved conversation approval history is invalid; no new approval was requested");
    visited.add(replaces);
    dir = join(o.root, replacementKey(prior, replaces));
    const stagedRecord = existsSync(join(dir, RECORD)) ? read(dir) : undefined;
    if (stagedRecord && (stagedRecord.replaces !== replaces || stagedRecord.session !== o.session || stagedRecord.trust !== o.expected.trust))
      throw new Error("the saved replacement does not match this conversation; it was retained");
    if (stagedRecord?.accountKey) await requireResumeLogin(stagedRecord);
    const staged = await prepareSavedIdentity(dir, o.expected, o.authority);
    resumed = staged.resumed;
    reason = staged.reason ?? reason;
    prior = staged.replacement ? stagedRecord : undefined;
  }
  return { dir, reason, resumed, replaces, heldName };
}

function readProvisioningRecord(dir: string, resumed: ResumedApproval | undefined): SavedIdentity | undefined {
  if (!existsSync(join(dir, RECORD))) {
    if (resumed) throw new Error("the saved approval disappeared while reconnecting; nothing was connected");
    return undefined;
  }
  const record = read(dir);
  if (resumed && (resumed.requestId !== record.requestId || resumed.lifecycleUid !== record.remote?.material?.lifecycleUid))
    throw new Error("the saved approval changed while reconnecting; nothing was connected");
  return record;
}

/** One pass. `signedInLate` names a request the authority still holds undecided, made before this
 *  computer had a sign-in its provider accepts. Such a request carries no proof, and only a new
 *  request can carry one: the authority holds the first commitment. */
async function provisionRequest(
  target: MeshTarget, name: string, session: string, events: boolean, selection?: ConversationSelection, watch = false, suggest = false,
): Promise<UserAppResult | { signedInLate: string }> {
  const selected = selectSavedApproval(target.space, session, name, selection);
  let { dir } = selected;
  const saved = selected.record;
  const registered = target;
  if (saved?.remote && saved.session === session) {
    if ((saved.accountKey && !ending(saved)) || (saved.proof && matchesResumeBinding(saved, saved.proof))) await requireResumeLogin(saved);
    if (hasIssuedApproval(saved)) target = await resumeRegistration(saved, target);
  }
  const infra = target.userAuth?.remote === true ? undefined : await getSpaceAuth(workspaceSecretStore(target.root), target.space);
  const authority = infra ? undefined : await discoverConversationAuthority(target).catch((error: unknown) => {
    if (saved?.proof && saved.state === "ready")
      throw new Error(`Conversation identity discovery did not confirm the saved authority. The saved identity was retained. ${oneLine((error as Error).message)}${FRESH_CONVERSATION}`, { cause: error });
    throw error;
  });
  const policy = authority?.bundle.policy ?? target.policy;
  if (policy?.events === "required" && !events)
    throw new Error("this mesh requires a real native conversation event source; no identity was requested");
  const provider = resolveAuthProvider();
  if (authority) request(provider);
  if (selection && authority && !authority.selection)
    throw new Error("the selected mesh does not offer selection for conversation identities; no identity was requested");
  const root = identityRoot();
  mkSecretDir(root);
  privateDir(root);
  const expected = { name, session, trust: trust(target), selection, suggested: authority && suggestedFor(authority, suggest) ? CONVERSATION_SUGGESTED : undefined, bare: !selection && !suggest };
  const prepared = await prepareSavedIdentity(dir, expected, authority);
  if (target !== registered && prepared.resumed?.requestId !== saved?.requestId) throw new Error(RESUME_UNAVAILABLE);
  const chain = await walkReplacementChain({ root, dir, name, session, expected, authority, prepared, saved });
  dir = chain.dir;
  let { reason } = chain;
  const { resumed, replaces, heldName } = chain;
  // A reconnect first finishes the previous explicit departure.
  if (existsSync(join(dir, RECORD)) && ending(read(dir))) {
    try { await retireUserApp(dir); }
    catch (error) {
      const message = `this conversation's previous identity is still retiring: ${(error as Error).message}. Connect again to retry it`;
      throw error instanceof ConversationRequestError ? new ConversationRequestError(message, error.retryable) : new Error(message);
    }
    // The ended one may have replaced an approval that is gone. The next one is saved under the conversation's own name, where it is looked for.
    if (!replaces) dir = join(root, primaryKey(target.space, session));
  }
  const lock = acquireLock(`${dir}.lock`, { waitMs: 0 });
  try {
    let record = readProvisioningRecord(dir, resumed);
    const only = record === undefined;
    if (record) {
      if (record.session !== session || record.trust !== trust(target) || record.label !== name)
        throw new Error("this conversation has a saved identity under different mesh pins or a different name; disconnect it before connecting again");
      if (!resumed && canonicalJson(record.selection ?? null) !== canonicalJson(selection ?? null))
        throw new Error("this conversation has a saved identity with a different selection; connect with that selection to resume it, then disconnect before choosing another");
      if (!resumed && record.state === "creating" && record.remote?.material && suggestionDiffers(record, expected))
        throw new Error("this conversation has a saved identity with a different suggestion; connect with that suggestion to resume it, then disconnect before choosing another");
      if (ending(record)) throw new Error("this conversation's prior identity is still retiring; retry disconnect before connecting again");
      if (record.consumer.pid !== process.ppid && !consumerGone(record.consumer))
        throw new Error("this native conversation still has a live inbox consumer; no identity was reissued");
      record.consumer = { pid: process.ppid, start: processStartToken(process.ppid) };
      save(dir, record);
    } else {
      // A new identity needs a person's approval. Nothing local can give one, and a remote authority
      // must advertise connection approval before anything authenticated is sent.
      if (!authority) throw new Error("this mesh has no human approval for a new conversation identity, so none was requested");
      if (!authority.approval) throw new Error("the selected mesh does not advertise connection approval v1; no identity was requested");
      const accountKey = await account(provider)?.key(target.userAuth!.idp.url);
      mkSecretDir(dir);
      privateDir(dir);
      if (readdirSync(dir).length) throw new Error("conversation identity state is incomplete; it was retained for recovery");
      const token = randomBytes(32).toString("base64url");
      record = {
        v: 1, space: target.space, root: target.root, trust: trust(target), retirementTarget: { space: target.space, root: target.root, server: target.server,
          tlsRequired: target.tlsRequired, userAuth: target.userAuth }, session,
        requestId: randomBytes(24).toString("base64url"), ...(replaces ? { replaces } : {}), label: name, token, state: "creating",
        consumer: { pid: process.ppid, start: processStartToken(process.ppid) }, ...(selection ? { selection } : {}), ...(suggestedFor(authority, suggest && !replaces) ? { suggested: CONVERSATION_SUGGESTED } : {}),
        ...(authority.selectionV2 && (selection || suggest) ? { selectionVersions: CONVERSATION_SELECTION_VERSIONS } : {}),
        remote: { url: authority.url, idpUrl: target.userAuth!.idp.url, approval: {} },
      };
      attachResumeProof(record, authority, accountKey);
      save(dir, record);
      if (process.platform !== "win32") { syncFile(root); syncFile(dirname(root)); }
    }
    if (record.remote && !resumed) {
      if (!authority || record.remote.url !== authority.url || record.remote.idpUrl !== target.userAuth?.idp.url)
        throw new Error("conversation identity authority changed; the saved identity was retained");
      // Only an exact replay of an issued identity may go to an authority without approval.
      if (!record.remote.material && !authority.approval)
        throw new Error("the selected mesh does not advertise connection approval v1; the saved request was retained and not sent");
      markUnderApproval(dir, record);
      const response = await requestForRecord(provider, record)({ url: authority.url, idpUrl: record.remote.idpUrl, method: "POST", body: creationBody(record) });
      const outcome = creationOutcome(record, authority, response, "creation", heldName, only);
      if ("refused" in outcome) {
        discard(dir, record);
        throw new ConversationRefusal(outcome.decision, outcome.refused);
      }
      if ("pending" in outcome) {
        record.remote.approval = { pending: outcome.pending.approval };
        save(dir, record);
        if (!record.accountKey && authority.resume && await account(provider)?.key(record.remote.idpUrl)) return { signedInLate: dir };
        const told = [reason, restartNotice(record)].filter(Boolean).join(" ");
        return { pending: outcome.pending, ...(told ? { reason: told } : {}) };
      }
      if (record.remote.material && JSON.stringify(record.remote.material) !== JSON.stringify(outcome.material))
        throw new Error("conversation identity replay changed its saved lifecycle or grant");
      record.remote.material = outcome.material;
    } else if (!record.remote) {
      // An identity granted here before connection approval resumes exactly. One without a
      // confirmed grant is not issued now: no human approval exists on this path.
      const local = record.local!;
      if (!local.sentinelCreds)
        throw new Error("this mesh has no human approval for a new conversation identity, so this unfinished one was not issued; disconnect it to remove its saved request");
      const grant = conversationGrant(local, record.selection);
      await withProvisioner({ space: target.space, servers: target.server, auth: infra! }, "app-provisioner", (provisioner) =>
        provisionAgentDurables(provisioner, local, { subscribe: [], allowSubscribe: grant.allowSubscribe, ...(grant.role ? { role: grant.role } : {}) }));
    }
    // A sign-out may have come by while this chat held its record. The approval was that sign-in's, so it ends with it.
    if (record.remote && markedSignedOut(dir, record)) {
      record.signOutCleanup = true;
      save(dir, record);
      throw new Error(`This computer signed out while this conversation was connecting, so nothing was connected.${accountSignInHint(record.remote.idpUrl)} Then connect again to ask for a new approval.`);
    }
    if (watch && record.remote) {
      save(dir, record);
      return { env: {}, retire: { dir }, grant: resumed?.grant ?? record.remote.material!.grant };
    }
    record.state = "ready";
    save(dir, record);
    const material = record.remote?.material ?? record.local!;
    const grant = resumed?.grant ?? record.remote?.material?.grant ?? conversationGrant(record.local!, record.selection);
    writeSecretFileAtomic(join(dir, "actor.token"), record.proof ? CONVERSATION_RESUME_PREFIX + JSON.stringify(record.proof) : record.token);
    writeSecretFileAtomic(join(dir, "sentinel.creds"), material.sentinelCreds!);
    const bearer = [process.execPath, ...process.execArgv, process.argv[1]!, provider.agentBearerCommand,
      ...(record.remote ? ["--exchange-url", record.remote.material!.exchangeUrl] : ["--dir", userAuthStateDir(target.root, target.space)]),
      "--space", target.space, "--owner", material.owner, "--actor", material.actor, "--token-file", join(dir, "actor.token")];
    return { env: {
      COTAL_SPACE: target.space, COTAL_SERVERS: target.server, COTAL_NAME: name, COTAL_TLS: target.tlsRequired ? "1" : "0",
      COTAL_OWNER: material.owner, COTAL_ACTOR: material.actor, COTAL_LIFECYCLE_UID: material.lifecycleUid,
      COTAL_SENTINEL_CREDS: join(dir, "sentinel.creds"), COTAL_BEARER_CMD: JSON.stringify(bearer),
      COTAL_SUBSCRIBE: "", COTAL_ALLOW_SUBSCRIBE: grant.allowSubscribe.join(","), COTAL_ALLOW_PUBLISH: grant.allowPublish.join(","),
      ...(grant.role ? { COTAL_ROLE: grant.role } : {}), ...(resumed?.grant || grant.scope.length ? { COTAL_CAPABILITIES: grant.scope.join(",") } : {}),
      COTAL_WORKSPACE_ROOT: homeCotalDir(), ...(events ? { COTAL_EVENTS: "1" } : {}),
      ...(record.remote ? { COTAL_RETIRE_APPROVAL_SESSION: "1" } : {}),
      ...(record.remote && !record.proof ? { COTAL_RELEASE_PROOFLESS_APPROVAL: "1" } : {}),
      ...(hasIssuedApproval(record) ? { COTAL_CONVERSATION_APPROVAL: resumed ? "resumed" : "resumable" } : {}),
      ...(policy?.events === "required" ? { COTAL_EVENTS_REQUIRED: "1" } : {}),
    }, retire: { dir }, grant, ...(resumed?.grant ? { accessChanged: true } : {}) };
  } finally { lock.release(); }
}

function attachResumeProof(record: SavedIdentity, authority: ConversationAuthority, accountKey: string | undefined): void {
  if (!accountKey) return; // A sign-in that names no account still uses ordinary approval.
  record.accountKey = accountKey;
  if (!authority.resume) return;
  const resume = createResumeProof(record);
  if (resume) Object.assign(record, { proof: resume.proof, token: resume.tokenHash });
}

/** Why an approval of this request could not be taken back after a restart, or nothing when it can. */
function restartNotice(record: SavedIdentity): string | undefined {
  if (record.proof || !record.remote) return undefined;
  const lost = "An approval of this request will not survive a restart of this conversation:";
  return record.accountKey ? `${lost} the space does not offer approval resume, or this computer cannot keep a resume proof.`
    : `${lost} this computer has no sign-in that names an account and that the provider accepts.${accountSignInHint(record.remote.idpUrl)} Then connect again; the pending request is replaced.`;
}

type ResumedApproval = { requestId: string; lifecycleUid: string; grant?: ConversationGrant };
type SavedPreparation = { reason?: string; resumed?: ResumedApproval; replacement?: boolean };

async function prepareSavedIdentity(dir: string, expected: {
  name: string; session: string; trust: string; selection?: ConversationSelection; suggested?: ConversationSuggested; bare: boolean;
}, authority: ConversationAuthority | undefined): Promise<SavedPreparation> {
  if (!existsSync(join(dir, RECORD))) return {};
  const previous = read(dir);
  if (ending(previous)) return {};
  const selectionChanged = canonicalJson(previous.selection ?? null) !== canonicalJson(expected.selection ?? null);
  const changed = previous.label !== expected.name || selectionChanged;
  if (previous.proof) {
    if (matchesResumeBinding(previous, previous.proof) && previous.trust !== expected.trust) throw new Error(RESUME_UNAVAILABLE);
    if (previous.consumer.pid !== process.ppid && !consumerGone(previous.consumer))
      throw new Error("this native conversation still has a live inbox consumer; no identity was reissued");
    if (previous.session !== expected.session) throw new Error("This native session does not match the saved approval. Nothing was connected.");
    if (!matchesResumeBinding(previous, previous.proof) && hasIssuedApproval(previous)) {
      if (previous.trust === expected.trust && authority?.approval && matchesSavedAuthority(previous, authority))
        return replacementApproval("The saved approval could not be used on this computer.");
      throw new Error(`The saved approval could not be used on this computer. The saved identity was retained.${FRESH_CONVERSATION}`);
    }
    if (previous.state === "ready") return prepareReadyApproval(dir, previous, authority, !matchesApprovedRequest(previous, expected.name, expected.selection));
  }
  if (!previous.proof && previous.remote?.material && previous.state === "ready" &&
      (changed || previous.tokenHashOnly || previous.consumer.pid !== process.ppid)) {
    if (previous.trust === expected.trust && authority?.approval && matchesSavedAuthority(previous, authority)) {
      if (consumerGone(previous.consumer)) releaseUserApp(dir, false);
      return replacementApproval(changed ? "This request differs from the saved approval."
        : `The saved approval has no resume proof: ${previous.accountKey ? "resume was not available" : "this computer had no sign-in the provider accepted"} when it was requested.`);
    }
    throw new Error(RESUME_UNAVAILABLE);
  }
  if (previous.session !== expected.session || previous.trust !== expected.trust) return {};
  // Resolve the old request before replacing it. If approval raced us, retire the exact identity.
  if ((changed || suggestionDiffers(previous, expected)) && previous.state === "creating" && previous.remote && !previous.remote.material) {
    if (previous.consumer.pid !== process.ppid && !consumerGone(previous.consumer))
      throw new Error("this native conversation still has a live inbox consumer; its pending request was not replaced");
    await retire(dir, (record) => record.state === "creating" && !record.remote?.material);
  }
  return {};
}

function replacementApproval(reason: string): SavedPreparation {
  return { replacement: true, reason: `${reason} The saved approval and its grant were retained. This request needs its own approval.` };
}

const primaryKey = (space: string, session: string): string => hash(`${space}\0${session}`);
const replacementKey = (r: Pick<SavedIdentity, "space" | "session">, prior: string): string => hash(`${r.space}\0${r.session}\0replacement\0${prior}`);

function matchesApprovedRequest(record: SavedIdentity, name: string, selection?: ConversationSelection): boolean {
  if (record.label !== name) return false;
  if (!selection && record.proof) return true;
  const wanted = canonicalJson(selection ?? null);
  const approved = record.remote?.material?.approval?.approved;
  // A caller's selection is in version 1, which cannot name `artifacts-read`, so it never equals an approval that has it.
  return wanted === canonicalJson(record.selection ?? null) || wanted === canonicalJson(approved ? { ...approved, v: 1 } : null);
}

/** Prefer a matching approved selection, never an identity from another space. */
function selectSavedApproval(space: string, session: string, name: string, selection?: ConversationSelection): { dir: string; record?: SavedIdentity } {
  const dir = join(identityRoot(), primaryKey(space, session));
  const original = existsSync(join(dir, RECORD)) ? read(dir) : undefined;
  const records = [...savedSessionRecords(session)].filter((entry) => entry.record.space === space);
  const matching = records.filter(({ record }) => hasIssuedApproval(record) && record.label === name &&
    canonicalJson(record.selection ?? null) === canonicalJson(selection ?? null));
  const exact = matching.find(({ record }) => !matching.some(({ record: other }) => other.replaces === record.requestId));
  return exact ?? (original ? { dir, record: original } : records.find(({ record }) => matchesApprovedRequest(record, name, selection)) ?? records[0] ?? { dir });
}

async function prepareReadyApproval(dir: string, previous: SavedIdentity, authority: ConversationAuthority | undefined, mismatch: boolean): Promise<SavedPreparation> {
  const lock = acquireLock(`${dir}.lock`, { waitMs: 0 });
  try {
    const current = read(dir);
    if (current.state !== "ready" || ending(current) || current.requestId !== previous.requestId) return {};
    if (authority?.approval && matchesSavedAuthority(current, authority)) {
      checkedSavedMaterial(current, authority, "retire");
      if (mismatch) return replacementApproval("This request differs from the saved approval.");
      if (!current.accountKey || !current.proof || !resumeToken({ ...current, proof: current.proof }))
        return replacementApproval("The saved approval could not be used on this computer.");
      if (!authority.resume) return replacementApproval("The space does not currently offer approval resume.");
      if (canonicalJson(current.remote?.material?.policy ?? null) !== canonicalJson(authority.bundle.policy ?? null))
        return replacementApproval("The space changed its event policy.");
    }
    const resumed = await resumeSavedIdentity(current, authority);
    if (resumed) return { resumed };
    if (authority?.approval) return replacementApproval("The authority did not accept the saved approval for reconnecting.");
  } finally { lock.release(); }
  throw new Error(`The authority did not accept the saved approval. The saved identity was retained.${FRESH_CONVERSATION}`);
}

const FRESH_CONVERSATION = " If the problem persists, use a new conversation to request fresh approval without replacing this saved approval.";
const RESUME_RETRY_MS = 10_000;
const RESUME_UNAVAILABLE = `The space does not currently offer resume at the saved authority and trust pins. The saved identity was retained.${FRESH_CONVERSATION}`;

/** The registration an issued approval resumes at: the one this computer now records while its
 *  trust matches, and otherwise the one the person approved. Two addresses are never the same
 *  address: the original pins are taken only when they hash to the saved trust, and anything else
 *  refuses here rather than connecting somewhere the approval never saw. The approved registration
 *  carries a resume of that approval and nothing else, so a record that cannot resume is refused
 *  here and {@link provisionRequest} refuses every other outcome before it writes or sends. */
async function resumeRegistration(record: SavedIdentity, current: MeshTarget): Promise<MeshTarget> {
  if (trust(current) === record.trust) return current;
  if (!record.proof || !matchesResumeBinding(record, record.proof)) throw new Error(RESUME_UNAVAILABLE);
  const pins = record.retirementTarget ?? await rebuiltOriginalPins(record, current);
  const original = pins ? { ...current, ...pins } : undefined;
  if (!original || trust(original) !== record.trust) throw new Error(RESUME_UNAVAILABLE);
  return original;
}

/** A record saved before original pins were stored names its registration only through the exchange
 *  its identity was issued at. Read that registration from the exchange's own discovery document,
 *  under the pinned-fetch rules, and keep the one credential path the rebuilt pins name. */
async function rebuiltOriginalPins(record: SavedIdentity, current: MeshTarget): Promise<RetirementTarget | undefined> {
  const exchange = record.remote?.material?.exchangeUrl;
  if (!exchange) return undefined;
  try {
    const response = await pinnedFetch(discoveryDocumentUrl(new URL(exchange)).href, "the original conversation registration");
    if (!response.ok) return undefined;
    const checked = await checkDiscoveryDocument(response);
    if (!checked.ok) return undefined;
    const { space, server, tlsRequired, userAuth } = checked.value;
    return { space, root: record.root, server, tlsRequired, userAuth: { ...current.userAuth, ...userAuth } };
  } catch { return undefined; }
}

function savedApprovalDescription(record: SavedIdentity): string | undefined {
  const decision = record.remote?.material?.approval;
  if (!decision) return undefined;
  const { approved } = checkConversationApprovalDecision(decision);
  const channels = approved.channels.map(({ channel, access }) => `#${channel} (${access})`).join(", ") || "none";
  const capabilities = approved.capabilities.filter((c) => !c.startsWith("role:")).join(", ") || "none";
  return `Saved approval: name ${JSON.stringify(record.label)}, space ${JSON.stringify(record.space)}. ` +
    `Channels: ${channels}. Role: ${approved.role ?? "none"}. Capabilities: ${capabilities}. ` +
    `To reconnect, call \`cotal_connect\` with name ${JSON.stringify(record.label)} and space ${JSON.stringify(record.space)}, omitting channels, role and capabilities.`;
}

async function savedSpaceCanResume(record: SavedIdentity): Promise<boolean> {
  if (!record.accountKey || !record.proof || !record.remote?.material || !resumeToken({ ...record, proof: record.proof })) return false;
  try {
    const target = await resumeRegistration(record, await resolveTargetOrThrow({ space: record.space, readOnly: true }));
    if (!await isReachable(target.server)) return false;
    const authority = requireResumeAuthority(record, await discoverConversationAuthority(target));
    checkConversationMaterial(record.remote.material, authority, record.requestId, record.selection, approvalExpectation(record));
    return true;
  } catch { return false; }
}

function* savedSessionRecords(session: string | undefined, retiring = false): Iterable<{ dir: string; record: SavedIdentity }> {
  if (!session || !/^[A-Za-z0-9_-]{1,128}$/.test(session)) return;
  const root = identityRoot();
  if (!existsSync(root)) return;
  privateDir(root);
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    const setAside = retiring && isUnconfirmedDirectory(entry);
    if ((!isUserAppDir(dir) && !setAside) || !existsSync(join(dir, RECORD))) continue;
    let record: SavedIdentity;
    try { record = read(dir); } catch { continue; }
    // An older version could save a request in the folder of an ended one that had replaced another. Only a disconnect takes it there, to end it.
    const misplaced = retiring && !record.replaces;
    if (record.session === session && (setAside ? matchesUnconfirmed(entry, record) : misplaced ||
        entry === (record.replaces ? replacementKey(record, record.replaces) : primaryKey(record.space, session))) &&
        (retiring || !record.proof || matchesResumeBinding(record, record.proof))) yield { dir, record };
  }
}

/** Return guidance only for the bound native session on the approving account and device. */
export async function savedUserAppApproval(session: string | undefined): Promise<string | undefined> {
  const records = [...savedSessionRecords(session)].filter(({ record }) => hasIssuedApproval(record) && record.proof);
  const [record, other] = records.map((entry) => entry.record);
  if (!record?.proof || !record.accountKey || other) return undefined;
  await requireResumeLogin(record);
  return await savedSpaceCanResume(record) ? savedApprovalDescription(record) : undefined;
}

async function requireResumeLogin(record: SavedIdentity): Promise<void> {
  let key: string | undefined;
  try { key = await account()?.key(record.remote!.idpUrl); }
  catch (error) {
    throw new ConversationRequestError(`The sign-in could not be checked with its provider. The saved identity was retained. ${oneLine((error as Error).message)}`, true);
  }
  if (!key) throw new Error(`Sign in again before reconnecting this conversation.${accountSignInHint(record.remote!.idpUrl)} The saved identity was retained.`);
  if (record.accountKey && record.accountKey !== key)
    throw new Error("This conversation was approved by another account. Sign in with the original account or connect a different conversation for fresh approval. The saved identity was retained.");
}

function matchesSavedAuthority(record: SavedIdentity, authority: ConversationAuthority): boolean {
  return record.remote?.url === authority.url && record.remote.idpUrl === authority.bundle.userAuth.idp.url;
}

function requireResumeAuthority(record: SavedIdentity, authority: ConversationAuthority | undefined): ConversationAuthority {
  if (!authority?.resume || !matchesSavedAuthority(record, authority))
    throw new Error(RESUME_UNAVAILABLE);
  return authority;
}

function checkedSavedMaterial(record: SavedIdentity, authority: ConversationAuthority, use: "connect" | "retire"): ConversationMaterial {
  const remote = record.remote!;
  if (!remote.material) throw new Error(`The saved approval has no issued identity. The saved record was retained.${FRESH_CONVERSATION}`);
  try { return checkConversationMaterial(remote.material, authority, record.requestId, record.selection, approvalExpectation(record), use); }
  catch (error) {
    throw new Error(`${oneLine((error as Error).message)}. The saved identity was retained.${FRESH_CONVERSATION}`, { cause: error });
  }
}

async function resumeSavedIdentity(record: SavedIdentity, discovered: ConversationAuthority | undefined): Promise<ResumedApproval | false> {
  if (!record.accountKey) throw new Error("The saved approval does not identify its approving account. Fresh approval is required.");
  await requireResumeLogin(record);
  const material = checkedSavedMaterial(record, requireResumeAuthority(record, discovered), "connect");
  const token = record.proof && resumeToken({ ...record, proof: record.proof });
  if (!token || !material.approval) return false;
  const probe = async () => {
    try { return await confirmConversationResume(material, token); }
    catch (error) {
      if (error instanceof ConversationRequestError) throw new ConversationRequestError(`${error.message}${FRESH_CONVERSATION}`, error.retryable);
      throw new ConversationRequestError(`The conversation resume exchange could not be reached. The saved identity was retained. Wait before trying again.${FRESH_CONVERSATION}`, true);
    }
  };
  let answer = await probe();
  if (!answer) {
    await wait(RESUME_RETRY_MS);
    await requireResumeLogin(record);
    answer = await probe();
  }
  return answer && { requestId: record.requestId, lifecycleUid: material.lifecycleUid, ...answer };
}

/** Remove a creation record the authority refused before writing anything. */
function discard(dir: string, record: SavedIdentity): void {
  if (readdirSync(dir).some((name) => name !== RECORD)) throw new Error("conversation identity directory contains unrecognized files; recovery state was retained");
  unlinkSync(join(dir, RECORD));
  rmdirSync(dir);
  rmSync(signedOutMark(dir, record), { force: true });
  if (process.platform !== "win32") syncFile(identityRoot());
}

export function isUserAppDir(dir: string): boolean {
  return dirname(resolve(dir)) === resolve(identityRoot()) && /^[a-f0-9]{64}$/.test(basename(dir));
}

/** Retain the record and secret until exact cleanup is observed, or preserve an older record
 *  separately when its original registration is no longer available. */
export function retireUserApp(dir: string): Promise<void> {
  return retire(dir);
}

/** Release a stopped, claimed proofless approval's secret. Pending retirement keeps its retry material. */
export function releaseUserApp(dir: string, ownsConsumer = true): void {
  if (!isUserAppDir(dir) || !existsSync(join(dir, RECORD))) return;
  const lock = acquireLock(`${dir}.lock`, { waitMs: 0 });
  try {
    const record = read(dir);
    if (record.state !== "ready" || record.proof || !record.remote?.material ||
        !(ownsConsumer && record.consumer.pid === process.ppid) && !consumerGone(record.consumer)) return;
    discardProoflessSecret(dir, record);
  } finally { lock.release(); }
}

function discardProoflessSecret(dir: string, record: SavedIdentity): void {
  if (record.proof || !record.remote?.material) return;
  if (!record.tokenHashOnly) {
    record.token = hash(record.token);
    record.tokenHashOnly = true;
    save(dir, record);
  }
  const token = join(dir, "actor.token");
  if (existsSync(token)) unlinkSync(token);
  if (process.platform !== "win32") syncFile(dir);
}

/** Retire a native session's approvals without touching another process's live consumer. */
export async function retireUserAppSession(session: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) throw new Error("retire needs a valid native session");
  const root = identityRoot();
  if (!existsSync(root)) return;
  privateDir(root);
  const lock = acquireLock(join(root, `session-${hash(session)}.lock`), { waitMs: 0 });
  try {
    const remaining: string[] = [];
    for (const { dir, record } of [...savedSessionRecords(session, true)]) {
      try {
        await retire(dir, (current) => {
          if (current.session !== session || current.requestId !== record.requestId || current.proof && !matchesResumeBinding(current, current.proof) ||
              (current.consumer.pid !== process.ppid && !consumerGone(current.consumer)))
            throw new Error("the saved record changed or is still held by another process");
          return true;
        }, homeCotalDir(), true);
      } catch (error) {
        const detail = error instanceof Error
          ? /^conversation identity retirement is pending at phase "(?:retired|draining)"/.exec(error.message)?.[0] : undefined;
        remaining.push(`${JSON.stringify(oneLine(record.label))} in ${JSON.stringify(oneLine(record.space))}${detail ? `: ${detail}` : ""}`);
      }
    }
    if (remaining.length) throw new Error(`retirement was not confirmed for ${remaining.join(", ")}; retry disconnect or revoke the listed approvals at their space authorities`);
  } finally { lock.release(); }
}

function idpKey(url: string): string | undefined {
  const checked = checkIdpUrl(url);
  return checked.ok ? checked.url.origin + checked.url.pathname.replace(/\/+$/, "") : undefined;
}

function matchesSignOut(entry: string, record: SavedIdentity, idp: string, accountKey?: string): boolean {
  return !!record.remote && idpKey(record.remote.idpUrl) === idp &&
    (!record.accountKey || !accountKey || record.accountKey === accountKey) &&
    (!isUnconfirmedDirectory(entry) || matchesUnconfirmed(entry, record));
}

export const conversationSignOut: ConversationSignOut = {
  kind: "conversation-sign-out", name: "native",
  async retire({ dir: home, idp, accountKey, pendingOnly, signal, onProgress }) {
    const root = join(home, "app-identities");
    if (!existsSync(root)) return [];
    privateDir(root);
    const failures: UnconfirmedConversation[] = [];
    const entries = readdirSync(root).filter(entry => (/^[a-f0-9]{64}$/.test(entry) || isUnconfirmedDirectory(entry)) && existsSync(join(root, entry, RECORD)));
    const wanted = (entry: string) => (r: SavedIdentity) => matchesSignOut(entry, r, idp, accountKey)
      && (!pendingOnly || Boolean(accountKey && r.accountKey === accountKey && ending(r)));
    // All of them are marked before the first space is asked, so one that isn't reached in time ends later and doesn't connect again.
    await Promise.all(entries.map(entry => markSignedOut(join(root, entry), wanted(entry), signal).catch(() => { /* Reported below. */ })));
    for (const entry of entries) {
      const dir = join(root, entry);
      let failure: UnconfirmedConversation = {};
      try {
        const matches = wanted(entry);
        const record = read(dir);
        if (!matches(record)) continue;
        onProgress?.();
        failure = { label: oneLine(record.label), space: oneLine(record.space) };
        if (record.proof && !matchesResumeBinding(record, record.proof)) throw new Error("the saved proof does not match this record");
        await retire(dir, (current) => matches(current) && (!current.proof || matchesResumeBinding(current, current.proof)), home, true, signal);
      } catch {
        if (failure.label !== undefined && accountKey) {
          try {
            const saved = read(dir);
            if (saved.accountKey === accountKey && saved.signOutCleanup === true) failure = { ...failure, retryAtSignIn: true };
          } catch { /* The record is retained, but an automatic retry cannot be promised. */ }
        }
        failures.push(failure);
      }
    }
    return failures;
  },
  count({ dir: home, idp, accountKey }) {
    const root = join(home, "app-identities");
    if (!existsSync(root)) return 0;
    try { privateDir(root); } catch { return 0; }
    let total = 0;
    for (const entry of readdirSync(root)) {
      const setAside = isUnconfirmedDirectory(entry);
      if (!/^[a-f0-9]{64}$/.test(entry) && !setAside) continue;
      const dir = join(root, entry);
      if (!existsSync(join(dir, RECORD))) continue;
      try {
        const r = read(dir);
        if (r.remote?.material && matchesSignOut(entry, r, idp, accountKey)) total++;
      } catch { /* unreadable entry does not block sign-in */ }
    }
    return total;
  },
};

/** Register the native handler for a composition that can sign in or out. */
export function registerConversationSignOut(): void {
  if (!registry.has(conversationSignOut.kind, conversationSignOut.name)) registry.register(conversationSignOut);
}

function isUnconfirmedDirectory(entry: string): boolean {
  return /^unconfirmed-[A-Za-z0-9_-]{22,81}$/.test(entry);
}

function matchesUnconfirmed(entry: string, record: SavedIdentity): boolean {
  const prefix = `unconfirmed-${record.requestId}`;
  return record.state === "retiring" && (entry === prefix || (entry.startsWith(prefix) && /^-[a-f0-9]{16}$/.test(entry.slice(prefix.length))));
}

/** The person left it or signed out, so it ends first and never connects again. */
const ending = (r: SavedIdentity): boolean => r.state === "retiring" || r.signOutCleanup === true;

const hasIssuedApproval = (r: SavedIdentity): boolean => r.state === "ready" && !ending(r) && !!r.remote?.material;

/** Clean up dead consumers in this mesh. Issued approvals stay saved unless retirement is
 *  underway. A live or unknown consumer keeps its identity and is never locked. */
export async function retireDeadUserApps(target: MeshTarget): Promise<void> {
  const root = identityRoot();
  if (!existsSync(root)) return;
  const dead = (record: SavedIdentity) => record.trust === trust(target) && consumerGone(record.consumer) &&
    (record.state !== "ready" || !record.remote?.material && !record.local?.sentinelCreds);
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    try {
      if (!isUserAppDir(dir) || !existsSync(join(dir, RECORD))) continue;
      const record = read(dir);
      if (dead(record)) await retire(dir, dead);
      else if (record.trust === trust(target) && consumerGone(record.consumer)) releaseUserApp(dir, false);
    }
    catch { /* retained for a later run */ }
  }
}

/** Preserve unconfirmed credentials without reserving the conversation's active session key. */
function setAside(dir: string, record: SavedIdentity, suffix = ""): void {
  record.state = "retiring";
  save(dir, record);
  renameSync(dir, join(identityRoot(), `unconfirmed-${record.requestId}${suffix}`));
  if (process.platform !== "win32") syncFile(identityRoot());
}

/** How long a sign-out waits for a chat that is connecting right then and so holds its record. */
const CONNECTING_MS = 5_000;

async function markSignedOut(dir: string, when: (record: SavedIdentity) => boolean, signal?: AbortSignal): Promise<void> {
  const unmarked = (record: SavedIdentity): boolean => !record.signOutCleanup && when(record);
  if (!unmarked(read(dir))) return;
  let lock: ReturnType<typeof acquireLock> | undefined;
  for (const end = Date.now() + CONNECTING_MS; !lock;) {
    try { lock = acquireLock(`${dir}.lock`, { waitMs: 0 }); }
    catch (error) {
      // The chat that holds it looks for this mark before it counts as connected, also after nobody waits for it any more.
      const held = read(dir);
      if (unmarked(held)) writeSecretFileAtomic(signedOutMark(dir, held), "");
      if (signal?.aborted || Date.now() >= end) throw error;
      await wait(100);
    }
  }
  try {
    const record = read(dir);
    if (!when(record)) return;
    record.signOutCleanup = true;
    save(dir, record);
  } finally { lock.release(); }
}

/** `when` is decided under the record's lock, so a consumer that reissued it in between keeps it. */
async function retire(dir: string, when?: (record: SavedIdentity) => boolean, home = homeCotalDir(), signOut = false, signal?: AbortSignal): Promise<void> {
  if (dirname(resolve(dir)) !== resolve(home, "app-identities") || !(/^[a-f0-9]{64}$/.test(basename(dir)) || (signOut && isUnconfirmedDirectory(basename(dir)))))
    throw new Error("not a saved conversation identity directory");
  const lock = acquireLock(`${dir}.lock`, { waitMs: 0 });
  try {
    const record = read(dir);
    if (when && !when(record)) return;
    if (signOut && record.accountKey && !record.signOutCleanup) {
      record.signOutCleanup = true;
      save(dir, record);
    }
    signal?.throwIfAborted();
    const current = signOut && record.retirementTarget ? undefined : await resolveTargetOrThrow({ space: record.space });
    let target = record.retirementTarget ?? current!;
    if (!record.retirementTarget && record.remote?.material && trust(target) !== record.trust) {
      try {
        const address = new URL(record.remote.material.exchangeUrl);
        const response = await pinnedFetch(discoveryDocumentUrl(address).href, "the original conversation registration", signal);
        if (response.ok) {
          const checked = await checkDiscoveryDocument(response);
          if (checked.ok) {
            const { space, server, tlsRequired, userAuth } = checked.value;
            const mergedUserAuth = { ...target.userAuth, ...userAuth };
            const mergedOriginal = { ...target, root: record.root, space, server, tlsRequired, userAuth: mergedUserAuth };
            if (trust(mergedOriginal) === record.trust) {
              target = mergedOriginal;
            } else {
              let canonicalStateDir: string | undefined;
              try { canonicalStateDir = join(authDir(record.root), spaceSegment(space)); } catch {}
              const sentinelCandidates: (string | undefined)[] = [];
              if (target.userAuth?.sentinelCredsPath) {
                const leaf = basename(target.userAuth.sentinelCredsPath);
                if (canonicalStateDir) {
                  sentinelCandidates.push(join(canonicalStateDir, leaf), join(canonicalStateDir, "sentinel.creds"));
                }
                if (target.root) {
                  try { sentinelCandidates.push(resolve(record.root, relative(target.root, target.userAuth.sentinelCredsPath))); } catch {}
                }
                sentinelCandidates.push(target.userAuth.sentinelCredsPath);
              } else if (canonicalStateDir) {
                sentinelCandidates.push(join(canonicalStateDir, "sentinel.creds"));
              }
              sentinelCandidates.push(undefined);

              for (const sentinelPath of new Set(sentinelCandidates)) {
                const candidateUserAuth = { ...mergedUserAuth };
                if (sentinelPath !== undefined) candidateUserAuth.sentinelCredsPath = sentinelPath;
                else delete candidateUserAuth.sentinelCredsPath;
                const original = { ...target, root: record.root, space, server, tlsRequired, userAuth: candidateUserAuth };
                if (trust(original) === record.trust) {
                  target = original;
                  break;
                }
              }
            }
          }
        }
      } catch { /* Unavailable original pins leave the record set aside, without authenticated recovery. */ }
    }
    if (record.retirementTarget && trust(target) !== record.trust)
      throw new Error("conversation identity retirement pins do not match its saved trust; retirement was not sent");
    if (trust(target) !== record.trust) {
      if (signOut || record.proof) throw new Error("the original conversation registration could not be confirmed");
      // Older records could not recover matching original pins. Preserve their recovery state
      // outside the active session key without authenticating at the replacement registration.
      setAside(dir, record);
      return;
    }
    const provider = resolveAuthProvider();
    record.state = "retiring";
    save(dir, record);
    if (record.remote) {
      let unavailable = false;
      const originalRequest = async (args: Parameters<ReturnType<typeof request>>[0]) => {
        try {
          const response = await requestForRecord(provider, record)({ ...args, signal });
          if ([401, 403].includes(response.status)) unavailable = true;
          return response;
        } catch (error) { unavailable = true; throw error; }
      };
      try {
        let authority: ConversationAuthority;
        try { authority = await discoverConversationAuthority(target, signal); }
        catch (error) { unavailable = true; throw error; }
        if (authority.url !== record.remote.url || record.remote.idpUrl !== target.userAuth?.idp.url)
          throw new Error("conversation identity authority changed; recovery was not sent");
        let material = record.remote.material;
        if (!material) {
          if (record.selection && !authority.selection)
            throw new Error("the selected mesh no longer offers selection for conversation identities; recovery was not sent");
          if (!authority.approval)
            throw new Error("the selected mesh does not advertise connection approval v1; recovery was not sent");
          markUnderApproval(dir, record);
          const replay = await originalRequest({ url: authority.url, idpUrl: record.remote.idpUrl, method: "POST", body: creationBody(record) });
          const outcome = creationOutcome(record, authority, replay, "recovery");
          // Refused, or still pending: the authority issued nothing, so there is nothing to retire.
          if (!("material" in outcome)) {
            discard(dir, record);
            return;
          }
          material = outcome.material;
          record.remote.material = material;
          save(dir, record);
        }
        material = checkConversationMaterial(material, authority, record.requestId, record.selection, approvalExpectation(record), "retire");
        const expected = new URL(`${authority.url}/${material.actor}`);
        expected.searchParams.set("lifecycleUid", assertLifecycleToken(material.lifecycleUid));
        if (material.retire.url !== expected.href) throw new Error("saved retirement URL does not name the exact lifecycle");
        const response = await originalRequest({ url: expected.href, idpUrl: record.remote.idpUrl, method: "DELETE" });
        const phase = conversationRetirementPhase(response.status, response.body, material);
        if (phase !== "terminal")
          throw new Error(`conversation identity retirement is pending at phase ${JSON.stringify(phase)}; its saved lifecycle was retained for an exact retry`);
      } catch (error) {
        if (signOut || record.proof || !unavailable || !current || trust(current) === record.trust) throw error;
        setAside(dir, record);
        return;
      }
    } else {
      const local = record.local!;
      const store = workspaceSecretStore(target.root);
      const infra = await getSpaceAuth(store, target.space);
      if (!infra) throw new Error("local conversation retirement has no space authority");
      const stateDir = userAuthStateDir(target.root, target.space);
      const revoked = await provider.revokeAgent({ dir: stateDir, owner: local.owner, actor: local.actor,
        lifecycleUid: local.lifecycleUid, expectCustody: { kind: "foreground" },
        ...(local.sentinelCreds ? { actorToken: record.token } : {}) });
      if (!revoked && await provider.actorScope({ dir: stateDir, owner: local.owner, actor: local.actor }) !== undefined)
        throw new Error("the saved local conversation no longer matches its live grant; no broker footprint was removed");
      const creds = await mintCreds(infra, newIdentity(), "deprovisioner", { deprovisionTarget: {
        principal: principalKey(local.owner, local.actor).key, lifecycleUid: local.lifecycleUid } });
      await deprovisionAgent({ servers: target.server, space: target.space, tls: target.tlsRequired, targetId: principalKey(local.owner, local.actor).key,
        lifecycleUid: local.lifecycleUid, creds });
    }
    removeSavedIdentity(dir, record);
  } finally { lock.release(); }
}

function removeSavedIdentity(dir: string, record: SavedIdentity): void {
  const files = ["actor.token", "sentinel.creds", RECORD];
  if (readdirSync(dir).some((name) => !files.includes(name)))
    throw new Error("conversation identity directory contains unrecognized files; recovery state was retained");
  for (const file of files) {
    const path = join(dir, file);
    if (existsSync(path)) unlinkSync(path);
  }
  rmdirSync(dir);
  rmSync(signedOutMark(dir, record), { force: true });
  if (process.platform !== "win32") syncFile(dirname(dir));
}
