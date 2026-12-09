/**
 * A Manager mint on one of its persisted keys that the broker admits (SPEC 13.1). A takeover revokes the
 * persisted keys at a cutoff `E`, and the broker refuses a JWT on a revoked key with `iat <= E`. So every mint
 * on those keys reads `E` under the space's claim lock, waits until the local second is past it, mints, and
 * checks the minted `iat`.
 *
 * `E` comes from what the broker applied: the applied-claim record, when it names the server serving now and
 * no unanswered publication names that run. Otherwise it comes from the newest saved claim, which can only
 * over-estimate what the broker loaded. Nothing here ever refuses a mint.
 */
import { accountRevocations, credsClaims, observeAccountLivenessWithCreds, type SecretStore, type SpaceAuth } from "@cotal-ai/core";
import { getSpaceAuth } from "./auth-paths.js";
import { unconfirmedPublication, withAccountClaimLock } from "./broker-revocation.js";
import { readAppliedClaim } from "./claims-applied.js";
import { membershipObserverCredsKey } from "./space-segmentation.js";

/** How far ahead of this host's clock a cutoff may be and still be waited past. */
export const SKEW_CAP_SEC = 5;

/** The longest a mint waits for a cutoff, on a monotonic clock: the cap plus the second after it. */
const WAIT_BUDGET_MS = (SKEW_CAP_SEC + 1) * 1000;

/** Where a Manager's space reads what the broker applied. */
export interface ManagerClaimSource {
  space: string;
  servers: string;
  tls?: boolean;
  store: SecretStore;
  /** The caller's trust, for an injected store. A root on disk reads its saved trust. */
  auth?: SpaceAuth;
}

/** The claim the broker serving now is known to have applied: the applied record, when the proven server is the
 *  one that applied it and no unanswered publication names that run. `undefined` is "not confirmed", never an
 *  error: no record, no observer credential, a failed or incomplete sweep, or another server. Under the claim lock. */
export async function confirmedAppliedClaim(t: ManagerClaimSource, accountPub: string): Promise<string | undefined> {
  try {
    const record = await readAppliedClaim(t.store, t.space);
    if (!record) return undefined;
    const composition = t.store.identity?.kind === "fs" ? { injected: false as const, root: t.store.identity.root } : { injected: true as const };
    const observerCreds = await t.store.get(membershipObserverCredsKey(t.space, composition));
    if (!observerCreds) return undefined;
    const sweep = await observeAccountLivenessWithCreds({ servers: t.servers, observerCreds, accountId: accountPub, tls: t.tls === true });
    if (!sweep.singleServerProven || sweep.provenServerId !== record.serverId) return undefined;
    const note = await unconfirmedPublication(t.store, t.space);
    if (note && note.serverId === record.serverId) return undefined;
    return record.accountJwt;
  } catch {
    return undefined;
  }
}

/** The trust the step and the reads use: the saved trust on a root on disk, the caller's otherwise. */
export async function managerTrust(t: ManagerClaimSource): Promise<SpaceAuth | undefined> {
  return t.store.identity?.kind === "fs" ? getSpaceAuth(t.store, t.space) : t.auth;
}

/** `key`'s effective cutoff, or `undefined` when no claim revokes it. Call under the claim lock. */
export async function managerKeyCutoff(t: ManagerClaimSource, key: string): Promise<number | undefined> {
  const trust = await managerTrust(t);
  if (!trust?.account.jwt) return undefined;
  const confirmed = await confirmedAppliedClaim(t, trust.account.pub);
  return accountRevocations(confirmed ?? trust.account.jwt)[key];
}

/** The clocks {@link admitMint} reads; a test replaces them. */
export interface MintClock {
  /** Wall clock, in milliseconds: the clock the JWT library stamps `iat` from. */
  now: () => number;
  /** Monotonic clock, in milliseconds: the wait budget, which a wall-clock step cannot lengthen. */
  monotonic: () => number;
  sleep: (ms: number) => Promise<void>;
}

const systemClock: MintClock = { now: () => Date.now(), monotonic: () => performance.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** What {@link admitMint} composes: how to read `E` and hold the lock, and the mint itself. */
export interface AdmitMintInput {
  key: string;
  /** The key's effective cutoff, read under {@link withLock}; `undefined` when nothing revokes it. */
  readCutoff: () => Promise<number | undefined>;
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** One mint on `key`. It must open and close its own executor session: no session is open while this waits. */
  mint: () => Promise<string>;
  log: (line: string) => void;
  clock?: MintClock;
}

/**
 * Mint so the credential postdates `key`'s cutoff `E`. With `E` more than {@link SKEW_CAP_SEC} ahead it mints
 * once without waiting, as a mint did before cutoffs were read. Otherwise it waits, with no lock held, until
 * the local second is at least `E + 1`, then mints under the lock and decodes the minted `iat`. A first JWT with
 * `iat <= E` is never returned: it waits what is left of the budget and mints exactly once more. That second
 * JWT is returned whatever its `iat`, logged first when the clock still has not passed `E`.
 */
export async function admitMint(input: AdmitMintInput): Promise<string> {
  const clock = input.clock ?? systemClock;
  const sec = () => Math.floor(clock.now() / 1000);
  let start: number | undefined;
  const left = () => Math.max(0, WAIT_BUDGET_MS - (clock.monotonic() - (start ?? clock.monotonic())));
  const waitPast = async (cutoff: number) => {
    const ms = Math.min(left(), (cutoff + 1) * 1000 - clock.now());
    if (ms <= 0) return;
    start ??= clock.monotonic();
    input.log(`manager startup: waiting ${Math.ceil(ms / 1000)}s so the new credentials postdate the broker's revocation cutoff (${new Date(cutoff * 1000).toISOString()})`);
    await clock.sleep(ms);
  };
  const beyond = (cutoff: number) => {
    input.log(`manager credential: key ${input.key} is revoked at the broker until ${new Date(cutoff * 1000).toISOString()}, more than ${SKEW_CAP_SEC}s ahead of this host's clock; minting without waiting`);
  };
  // E is read and, unless the clock must first pass it, minted against under the same hold of the lock, so no push
  // can land between the read and the mint. The lock is released only for an actual wait.
  type Minted = { creds: string; cutoff: number | undefined; admitted: boolean };
  const readAndMint = async (mayWait: boolean): Promise<Minted | { waitFor: number }> => {
    const cutoff = await input.readCutoff();
    if (cutoff === undefined) return { creds: await input.mint(), cutoff, admitted: true };
    if (cutoff > sec() + SKEW_CAP_SEC) { beyond(cutoff); return { creds: await input.mint(), cutoff, admitted: true }; }
    if (mayWait && (cutoff + 1) * 1000 > clock.now()) return { waitFor: cutoff };
    const creds = await input.mint();
    return { creds, cutoff, admitted: iatOf(creds) > cutoff };
  };
  const held = await input.withLock(() => readAndMint(true));
  let first: Minted;
  if ("waitFor" in held) {
    await waitPast(held.waitFor);
    first = (await input.withLock(() => readAndMint(false))) as Minted;
  } else first = held;
  if (first.admitted) return first.creds;
  const cutoff = first.cutoff!;
  await waitPast(cutoff);
  return input.withLock(async () => {
    const latest = (await input.readCutoff()) ?? cutoff;
    const creds = await input.mint();
    if (iatOf(creds) <= latest)
      input.log(`manager credential: key ${input.key} was minted at iat ${iatOf(first.creds)} and again at iat ${iatOf(creds)}, both at or before the broker's revocation cutoff ${latest}: the clock moved backwards during the takeover wait`);
    return creds;
  });
}

function iatOf(creds: string): number {
  const iat = credsClaims(creds).iat;
  if (typeof iat !== "number") throw new Error("the minted credential carries no issue time");
  return iat;
}

/** {@link admitMint} for a Manager on this space's claim: `E` from {@link managerKeyCutoff}, under the space's
 *  claim lock. A stripped signer has no claim to read, and mints as before. */
export async function mintAdmissible(t: ManagerClaimSource & { log: (line: string) => void; clock?: MintClock }, key: string, mint: () => Promise<string>): Promise<string> {
  const trust = await managerTrust(t);
  if (!trust || !trust.operator.seed || !trust.account.jwt) return mint();
  return admitMint({
    key, mint, log: t.log, ...(t.clock ? { clock: t.clock } : {}),
    readCutoff: () => managerKeyCutoff(t, key),
    withLock: (fn) => withAccountClaimLock(t.store, t.space, fn),
  });
}
