/**
 * The three places that read a linked bearer or a linked grant today, each graded on its own:
 *
 *  - the callout's own bearer check, before any ledger read, through a real connect;
 *  - ledgerAuthorizeConnect, the connect authorization over the grant files;
 *  - ledgerAclResolver, the channel permissions the callout mints from the grant files.
 *
 * For each: (a) a linked bearer whose link holds is accepted, red today with that site's own
 * refusal; (b) when the link cannot be read the site still refuses. A bearer needs no agent ID of its
 * own: one that names none is held to the grant's, so it is accepted and refused at the same places.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ledgerAclResolver, ledgerAuthorizeAgentExchange, ledgerAuthorizeConnect, managedActorLedgerDir } from "../src/ledger.js";
import type { ValidatedUserToken } from "../src/token.js";
import type { LinkReader } from "../src/agent-link-reader.js";

/** Each site's refusal of a link it cannot verify, as each prints it on this build. */
const SITE_REFUSAL = {
  callout: "callout: permanent agent link verification is unavailable",
  ledger: "callout: permanent agent link verification is unavailable",
} as const;

const ACCEPTS = {
  connect: "linked reader, connect authorization: a linked bearer whose link holds is accepted",
  acl: "linked reader, channel permissions: a linked bearer whose link holds is minted its permissions",
  callout: "linked reader, callout bearer check: a linked bearer whose link holds connects",
} as const;

export interface LinkedReaderFixture {
  dir: string;
  /** The plane's own link reader, as the callout and its ledger hooks are handed it. */
  links: LinkReader;
  space: string;
  owner: string;
  /** A managed actor of its own: a link binding is permanent, so no other cell may use this lifecycle. */
  actor: string;
  lifecycleUid: string;
  credentialId: string;
  /** The grant's actor secret, so the agent exchange authenticates. */
  actorToken: string;
  /** The plane's root mint for this lifecycle, as the agent exchange calls it. */
  mintRoot(): Promise<string>;
  /** The link reserved and bound for this lifecycle. */
  link: { agentUid: string; operationId: string };
  /** Whether the link was committed: its identity record, winner and release-prepared journal. */
  linkHolds: boolean;
  /** A real connect through the composed callout. */
  tryConnect(bearer: string): Promise<"connected" | "denied">;
  /** A version 2 bearer for this actor carrying `agentUid`. */
  linkedBearer(agentUid: string): Promise<string>;
  /** The callout's log lines since the last call. */
  calloutLog(): string[];
  /** Delete the agent ID record, so a link reader finds a deletion marker where it was. */
  faultIdentity(agentUid: string): Promise<void>;
}

type Check = (name: string, value: boolean, extra?: unknown) => void;
type NotReached = (name: string, why: string) => void;

/** The refusal a site gives, awaited: a site that returns a rejected promise refuses as surely as one
 *  that throws, so neither kind of refusal can read here as an accept. */
const message = async (fn: () => unknown): Promise<string | undefined> => {
  try { await fn(); return undefined; } catch (e) { return e instanceof Error ? e.message : String(e); }
};

/** Both ledger exports answer with a promise, so the mint can re-read the link (the access reviewer's
 *  ruling). Graded on an unlinked bearer, which every build accepts, so only the shape is in question. */
function answersWithPromises(f: LinkedReaderFixture, check: Check): void {
  const token: ValidatedUserToken = {
    owner: f.owner, space: f.space, scope: [], ver: 1, exp: Math.floor(Date.now() / 1000) + 60, credentialId: f.credentialId,
    act: { owner: f.owner, actor: f.actor, scope: [], lifecycleUid: f.lifecycleUid, credentialId: f.credentialId },
  };
  const answer = (call: () => unknown): unknown => {
    try {
      const value = call();
      // A promise's own outcome is graded by the cells below; here only its shape is.
      if (value instanceof Promise) value.catch(() => {});
      return value;
    } catch (e) { return e; }
  };
  check("linked reader, connect authorization answers with a promise", answer(() => ledgerAuthorizeConnect(f.dir, f.links)(token)) instanceof Promise);
  check("linked reader, channel permissions answers with a promise", answer(() => ledgerAclResolver(f.dir, f.links)(token)) instanceof Promise);
}

/** The bearer the agent exchange signs: version 1, no agent ID. */
const unnamed = (token: ValidatedUserToken): ValidatedUserToken => {
  const { agentUid: _named, ...act } = token.act;
  return { ...token, ver: 1, act };
};

/** (a) Each site accepts a linked bearer whose link holds. Each asserts its own refusal, so a red
 *  at another site's sentence is not this cell's red. */
async function acceptsHeldLink(f: LinkedReaderFixture, token: ValidatedUserToken, check: Check, notReached: NotReached): Promise<void> {
  const connect = await message(() => ledgerAuthorizeConnect(f.dir, f.links)(token));
  check(ACCEPTS.connect, connect === undefined, connect === undefined ? undefined : { refusedByThisSite: connect === SITE_REFUSAL.ledger });
  const acl = await message(() => ledgerAclResolver(f.dir, f.links)(token));
  check(ACCEPTS.acl, acl === undefined, acl === undefined ? undefined : { refusedByThisSite: acl === SITE_REFUSAL.ledger });
  check("linked reader, connect authorization: a bearer that names no ID is held to the grant's link and accepted", await message(() => ledgerAuthorizeConnect(f.dir, f.links)(unnamed(token))) === undefined);
  check("linked reader, channel permissions: a bearer that names no ID is minted its permissions", await message(() => ledgerAclResolver(f.dir, f.links)(unnamed(token))) === undefined);
  f.calloutLog();
  const outcome = await f.tryConnect(await f.linkedBearer(f.link.agentUid));
  const atBearer = f.calloutLog().some((line) => line.includes("outcome=denied") && line.includes(SITE_REFUSAL.callout));
  check(ACCEPTS.callout, outcome === "connected", outcome === "connected" ? undefined : { refusedByThisSite: atBearer });
}

/** (b) The link cannot be read: every site still refuses, and nothing routes around them. */
async function refusesUnreadableLink(f: LinkedReaderFixture, token: ValidatedUserToken, check: Check): Promise<void> {
  await f.faultIdentity(f.link.agentUid);
  // Fails if the connect authorization accepts a linked bearer without a reader answer.
  check("linked reader, connect authorization: an unreadable link is refused", (await message(() => ledgerAuthorizeConnect(f.dir, f.links)(token))) !== undefined);
  // Fails if the resolver mints permissions for a link it could not read.
  check("linked reader, channel permissions: an unreadable link mints no permissions", (await message(() => ledgerAclResolver(f.dir, f.links)(token))) !== undefined);
  // Fails if the callout lets a linked bearer connect when its link cannot be read.
  check("linked reader, callout bearer check: an unreadable link does not connect",
    (await f.tryConnect(await f.linkedBearer(f.link.agentUid))) === "denied");
  // Fails if a bearer that names no ID gets around the link its grant records.
  check("linked reader, connect authorization: an unreadable link refuses a bearer that names no ID", (await message(() => ledgerAuthorizeConnect(f.dir, f.links)(unnamed(token)))) !== undefined);
  check("linked reader, channel permissions: an unreadable link mints a bearer that names no ID nothing", (await message(() => ledgerAclResolver(f.dir, f.links)(unnamed(token)))) !== undefined);
  // The exchange reads the grant alone; its root mint is what refuses.
  check("linked reader, agent exchange: a linked grant authenticates, and its root mint refuses the unreadable link",
    ledgerAuthorizeAgentExchange(f.dir, f.owner, f.actor, f.actorToken).lifecycleUid === f.lifecycleUid && (await message(f.mintRoot)) !== undefined);
}

export async function checkLinkedReaderSites(f: LinkedReaderFixture, check: Check, notReached: NotReached): Promise<void> {
  answersWithPromises(f, check);
  // The fixture's grant becomes a version 2 row naming the link, as a linked spawn would write it.
  const file = join(managedActorLedgerDir(f.dir), `${f.owner}.${f.actor}.json`);
  const row = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...row, ver: 2, agentUid: f.link.agentUid, linkOperationId: f.link.operationId }));
  const token: ValidatedUserToken = {
    owner: f.owner, space: f.space, scope: [], ver: 2, exp: Math.floor(Date.now() / 1000) + 60, credentialId: f.credentialId,
    act: { owner: f.owner, actor: f.actor, scope: [], lifecycleUid: f.lifecycleUid, credentialId: f.credentialId, agentUid: f.link.agentUid },
  };
  if (f.linkHolds) await acceptsHeldLink(f, token, check, notReached);
  else for (const name of Object.values(ACCEPTS)) notReached(name, "the link could not be committed");
  await refusesUnreadableLink(f, token, check);
}
