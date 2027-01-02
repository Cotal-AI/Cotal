/**
 * Root rotation on a same-lifecycle reissue (SPEC 10, "Root rotation under 15.5"). A policy-enabled
 * space reissues a lifecycle's credential on a policy change, and each reissue rotates the root:
 *
 *   fresh ACTIVE `cred.<uid>.<newId>` row (durable first, gate finalize) -> head read -> unless the change is
 *   a pure widening, revoke the row that head names and the active root rows staged before it, and read that
 *   back -> head `currentCredentialId` CAS from the superseded id to `<newId>`, pinned to the revision of that
 *   read -> unless a pure widening, revoke the active root rows staged before the replacement -> only then does
 *   the caller release the replacement.
 *
 * The head CAS (`rotateCurrentRootCredential`) is the one named exception to the absent-to-value rule
 * of `setCurrentRootCredential`. It is pinned to the id the caller read and is superseding and to the revision
 * of the head read the revoke set was fixed from, so two reissues that read the same head cannot both win. The
 * loser revokes only its own row, which no bearer carries, and exports nothing.
 *
 * Revocation here is deny-new: it refuses new connects under a superseded id and drops no
 * connection (eviction is a separate step of the caller). The takeover barrier's revoke-every-root
 * step does not run. A widening leaves the superseded row active; the head check still denies it.
 * A row staged after the head read belongs to an in-flight reissue that can still win, so it is never revoked
 * before the CAS; the one left behind by the loser is revoked by that loser, or by the winner once the head moved.
 * A crash after the head CAS leaves a head that `ensureRootCredential` re-exports as it stands. A crash after
 * the revoke and before the CAS leaves the head on a revoked row: `ensureRootCredential` refuses it, and the
 * next reissue rotates from it and revokes the staged row the crash left.
 *
 * Internal: no package export. The later reissue slice and interactive renewal are its callers.
 */
import { EpEnvelopeError, mintLifecycleUid } from "@cotal-ai/core";
import { agentLinkAdmission, commitAgentLinkAtRootMint } from "./agent-link-authority.js";
import {
  credRowKey,
  enumerateAgentFamily,
  finalizeAgentMint,
  markLedgerRowRevoked,
  stageAgentMint,
} from "./credential-ledger.js";
import {
  assertOrdinaryRegistryMutation,
  observeGate,
  readLifecycleHeadForOperation,
  registryScanner,
  registryStores,
  rotateCurrentRootCredential,
  type LifecycleRegistry,
} from "./lifecycle-registry.js";
import { checkRootRelease, ROOT_CREDENTIAL_TTL_MS } from "./root-credential.js";
import type { CredentialRelease } from "./release-policy.js";

interface RotateArgs {
  owner: string;
  actor: string;
  lifecycleUid: string;
  /** The root id this reissue supersedes, as the caller read it from the head. */
  from: string;
  /** A pure widening keeps the superseded rows active; any other change revokes them. */
  widening: boolean;
  now?: () => number;
  /** Renewal-only order around the head CAS. Absent keeps the §15.5 order unchanged. */
  renewal?: {
    beforeStage: () => Promise<void>;
    beforeHeadCas: (replacementCredentialId: string, headRevision: number) => Promise<void>;
    onHeadLoss: (replacementCredentialId: string, error: EpEnvelopeError) => Promise<void>;
    beforeRelease: (replacementCredentialId: string) => Promise<void>;
  };
}

const isRootRow = (row: { sourceChain: readonly string[] }): boolean => row.sourceChain.length === 1 && row.sourceChain[0] === "root";

/** Revoke, and read back, the rows named by `keys`: one that still reads active fails the reissue. */
async function revokeAndVerify(reg: LifecycleRegistry, lifecycleUid: string, keys: string[]): Promise<void> {
  const { authKv } = registryStores(reg);
  for (const key of keys) await markLedgerRowRevoked(authKv, key);
  const left = (await enumerateAgentFamily(reg, lifecycleUid)).filter(({ key, row }) => keys.includes(key) && row.state !== "revoked");
  if (left.length > 0)
    throw new EpEnvelopeError("unavailable", `${left.length} superseded root row(s) of ${lifecycleUid} still read active after the revoke; the reissue releases nothing`);
}

/** The revoke set, fixed from the head read whose revision the CAS then expects: the row that head names, and
 *  while that row still reads active, its staging position in the auth stream is intact, so every active root row
 *  staged before it (rows an earlier pure widening left active). A row staged after it belongs to an in-flight
 *  reissue that can still win and is never touched here. The stream orders rows of one store only; the head is in
 *  another, so only the row the head names is used as the mark. The older rows are revoked and read back first and
 *  the named row last, as its own step: while any older row is left, the named row still reads active and keeps its
 *  mark, so a crash part-way is recomputed in full by the next reissue. A named row that reads revoked at entry
 *  means every older row was revoked before it, so none is left to find. */
async function revokeBeforeCas(reg: LifecycleRegistry, lifecycleUid: string, from: string, keep: string): Promise<void> {
  const family = await enumerateAgentFamily(reg, lifecycleUid);
  const named = family.find(({ row }) => row.credentialId === from);
  if (named === undefined || !isRootRow(named.row))
    throw new EpEnvelopeError("failed-precondition", `the root row ${from} the head of ${lifecycleUid} names is not a root row of its family; nothing is revoked`);
  const before = named.row.state === "active"
    ? family.filter(({ row, revision }) => isRootRow(row) && row.state === "active" && row.credentialId !== keep && revision < named.revision)
    : [];
  await revokeAndVerify(reg, lifecycleUid, before.map(({ key }) => key));
  await revokeAndVerify(reg, lifecycleUid, [named.key]);
}

/** After the head moved: the replacement's own row must still read active, or nothing is released. Every active
 *  root row staged before it is then stale (its reissue read an older head and cannot win) and is revoked. A
 *  row staged after it may belong to a later reissue and is left alone. */
async function revokeOlderRoots(reg: LifecycleRegistry, lifecycleUid: string, credentialId: string): Promise<void> {
  const key = credRowKey(lifecycleUid, credentialId);
  const family = await enumerateAgentFamily(reg, lifecycleUid);
  const own = family.find((entry) => entry.key === key);
  if (own === undefined || own.row.state !== "active")
    throw new EpEnvelopeError("failed-precondition", `the replacement root row ${key} no longer reads active after the head moved; nothing is released, and the next reissue rotates from it`);
  const older = family.filter(({ row, revision }) => isRootRow(row) && row.state === "active" && revision < own.revision);
  await revokeAndVerify(reg, lifecycleUid, older.map((entry) => entry.key));
}

/** The head must still name the id this reissue supersedes, or another reissue moved it first. Returns the
 *  revision of the head read the revoke set and the CAS are decided on. */
async function readHeadNamingFrom(reg: LifecycleRegistry, args: RotateArgs): Promise<number> {
  const head = await readLifecycleHeadForOperation(reg, args.owner, args.actor);
  if (head === undefined || head.mapping.state !== "active" || head.mapping.lifecycleUid !== args.lifecycleUid)
    throw new EpEnvelopeError("failed-precondition", `rotating the root credential for "${args.owner}/${args.actor}" requires an ACTIVE head at uid ${args.lifecycleUid} (SPEC 10)`);
  if (head.mapping.currentCredentialId !== args.from)
    throw new EpEnvelopeError("conflict", `the head for "${args.owner}/${args.actor}" names root credential ${head.mapping.currentCredentialId ?? "(none)"}, not the superseded ${args.from}; another reissue moved it first (SPEC 10)`);
  return head.revision;
}

const STAGE_ATTEMPTS = 3;

/** Stage and finalize one fresh root row. A finalize that lost to a sibling's touch of the same open gate
 *  revoked its own row and is retried with a fresh id, as `ensureRootCredential` does; a gate that a
 *  barrier froze or reopened refuses. */
async function stageFinalizedRoot(reg: LifecycleRegistry, args: RotateArgs, now: () => number): Promise<string> {
  const { owner, actor, lifecycleUid } = args;
  for (let attempt = 0; attempt < STAGE_ATTEMPTS; attempt++) {
    const credentialId = mintLifecycleUid();
    const staged = await stageAgentMint(reg, {
      lifecycleUid, credentialId, holderPrincipal: `${owner}.${actor}`, sourceChain: ["root"], exp: now() + ROOT_CREDENTIAL_TTL_MS,
    });
    try {
      await finalizeAgentMint(reg, staged);
      return credentialId;
    } catch (e) {
      if (!(e instanceof EpEnvelopeError) || e.code !== "permission-denied") throw e;
      const gate = await observeGate(reg, lifecycleUid);
      if (!(gate?.row.state === "open" && gate.row.generation === staged.generation)) throw e;
    }
  }
  throw new EpEnvelopeError("unavailable", `the root rotation for "${args.owner}/${args.actor}" at uid ${lifecycleUid} keeps losing its gate touch to concurrent mints; reissue again`);
}

/**
 * Rotate the lifecycle's root credential and return the replacement id for the caller to release.
 * Throws `conflict` when another reissue moved the head first, and refuses fail-closed on any
 * gate, head or ledger state it cannot prove. A non-widening reissue needs the sealed scanner and
 * refuses before it writes anything without one. A bound lifecycle releases a root only with its
 * committed link, as `ensureRootCredential` does: the admission is read before any write and the link
 * is committed after the head moved.
 */
export async function rotateRootCredential(reg: LifecycleRegistry, args: RotateArgs, policy?: CredentialRelease): Promise<string> {
  const { owner, actor, lifecycleUid } = args;
  if (typeof args.from !== "string" || args.from.length === 0)
    throw new EpEnvelopeError("failed-precondition", "rotating the root credential requires the superseded id; an absent stamp is stamped by setCurrentRootCredential only");
  await assertOrdinaryRegistryMutation(reg, { owner, actor, lifecycleUid });
  if (!args.widening) registryScanner(reg);
  const linked = await agentLinkAdmission(reg, lifecycleUid) === "bound";
  const now = args.now ?? Date.now;
  await args.renewal?.beforeStage();
  const credentialId = await stageFinalizedRoot(reg, args, now);
  const revokeStaged = (): Promise<unknown> => markLedgerRowRevoked(registryStores(reg).authKv, credRowKey(lifecycleUid, credentialId));
  let headRevision: number;
  try {
    headRevision = await readHeadNamingFrom(reg, args);
    if (args.renewal) await args.renewal.beforeHeadCas(credentialId, headRevision);
    else if (!args.widening) await revokeBeforeCas(reg, lifecycleUid, args.from, credentialId);
  } catch (e) {
    // The CAS call was never made, so the stamp provably did not land, whatever the error was.
    await revokeStaged();
    throw e;
  }
  try {
    await rotateCurrentRootCredential(reg, { owner, actor, lifecycleUid, from: args.from, credentialId, headRevision });
  } catch (e) {
    // Only a definite loss proves the stamp did not land; an ambiguous write leaves the row to head equality.
    if (e instanceof EpEnvelopeError && (e.code === "conflict" || e.code === "failed-precondition")) {
      await revokeStaged();
      await args.renewal?.onHeadLoss(credentialId, e);
    }
    throw e;
  }
  if (!args.widening) await revokeOlderRoots(reg, lifecycleUid, credentialId);
  await args.renewal?.beforeRelease(credentialId);
  if (policy) await checkRootRelease(reg, lifecycleUid, policy, credentialId);
  if (linked) await commitAgentLinkAtRootMint(reg, { owner, actor, lifecycleUid }, now());
  return credentialId;
}

/** Finish the renewal cleanup whose head already names `credentialId`, then release nothing. */
export async function completeRootRenewalCleanup(reg: LifecycleRegistry, lifecycleUid: string, credentialId: string): Promise<void> {
  await revokeOlderRoots(reg, lifecycleUid, credentialId);
}

/** Close one staged renewal candidate that cannot win its pinned head revision. */
export async function closeRootRenewalCandidate(reg: LifecycleRegistry, lifecycleUid: string, credentialId: string): Promise<void> {
  await revokeAndVerify(reg, lifecycleUid, [credRowKey(lifecycleUid, credentialId)]);
}
