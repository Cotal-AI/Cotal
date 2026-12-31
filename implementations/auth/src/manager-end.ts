/**
 * The end of the Manager instances a person runs on their own computers (SPEC 13.1 "Remote
 * manager-service authority"). It asks the Manager nothing: it retires the instances' gates, has the
 * broker refuse every key their credentials were signed for, and verifies that no connection of
 * theirs is left. Every step can run again, so a call after a failure finishes the same end.
 */
import {
  EpEnvelopeError, assertDerivedOwnerToken, assertInboxConnId, epAuthBucket, isCasLoss, isUserNkey, parseEndpointGate, parsePrincipalKey,
  principalKey, rawDigest, remoteManagerActors, remoteManagerServePrincipal, walkKvLatest, type EndpointGateRow,
} from "@cotal-ai/core";
import { Kvm, type KV, type KvEntry } from "@nats-io/kv";
import { openAuthorityClient, type AuthorityClientOpts } from "./authority-client.js";
import { makeDeliveryAdminHolderEvictor } from "./barrier-evict.js";
import { MANAGER_CREDENTIAL_MAX_SEC, MANAGER_KEY_MARGIN_SEC, MANAGER_KEY_PREFIX, MANAGER_OWNER_ROW, managerKeysSince, parseManagerKeyRow, parseManagerOwnerRow } from "./manager-keys.js";

const GATES = "epgate.manager.";

/** The operation an instance's gate is retired under here. No other retirement uses it. */
export function ownManagerEndOpId(instanceId: string): string {
  return rawDigest(`end-own-manager:${instanceId}`).slice("sha256:".length, "sha256:".length + 26);
}

/** The connection of an end, or of the list before it: leader reads of the auth store, and for an end
 *  writes of Manager gates. */
export function managerEndGrants(space: string, connId: string, ends = true): { publish: string[]; subscribe: string[] } {
  const bucket = epAuthBucket(space);
  return {
    publish: [`$JS.API.STREAM.MSG.GET.KV_${bucket}`, ...(ends ? [`$KV.${bucket}.${GATES}*`] : [])],
    subscribe: [`_INBOX_${assertInboxConnId(connId)}.>`],
  };
}

export interface OwnManagersArgs extends Pick<AuthorityClientOpts, "space" | "server" | "dataAccount" | "log" | "onConnection"> {
  /** The person whose instances these are. Nothing may admit them to a new one any more. */
  owner: string;
}

export interface EndOwnManagersArgs extends OwnManagersArgs {
  /** From {@link ownManagerInstances}: the end looks at these instances and at no other. A call after
   *  the person may join again needs it, because it would end the Managers they run since then too. */
  instances?: readonly string[];
  /** Has the broker refuse every credential signed on a key up to `at`, in Unix seconds. It returns
   *  only after the broker applied them all. */
  revokeAtBroker: (keys: readonly { key: string; at: number }[]) => Promise<void>;
}

export interface EndedManagers {
  /** Every instance of the person in this space, or of `instances` where the call named them, those an
   *  earlier call ended included. */
  instances: string[];
  /** Until this Unix second a Manager may still hold a credential whose key no row names. The caller
   *  keeps the end open and calls again after it, also when no instance was found. */
  openUntil?: number;
}

function gateOf(entry: KvEntry | null): EndpointGateRow | undefined {
  if (entry?.operation !== "PUT") return undefined;
  try { return parseEndpointGate(entry.value, entry.key); } catch { return undefined; }
}

interface OwnManagers {
  instances: string[];
  /** Every key a credential of theirs may still work with, and until when it could. */
  keys: Map<string, number>;
  /** Whoever may be connected on them. */
  principals: Set<string>;
  /** What could not be read, by name. */
  unread: string[];
  /** Instances whose gate names the person while their rows name only somebody else. */
  foreign: string[];
  /** Instances with a key row that does not validate and nothing else that says whose they are. */
  unclear: string[];
}

/** The person's instances: those with a row that names them, and those whose gate does while no row names
 *  somebody else. Only the authority plane writes these rows, one per key and one for the instance's
 *  owner. A Manager may write its own gate, so a gate neither hides an instance of the person nor gives
 *  them somebody else's. With `only`, no other instance is looked at. */
async function readOwnManagers(kv: KV, owner: string, only?: ReadonlySet<string>): Promise<OwnManagers> {
  const now = Math.floor(Date.now() / 1000), looked = (instanceId: string) => only === undefined || only.has(instanceId);
  const byGate = new Map<string, boolean>(), byRow = new Map<string, boolean>(), unread: string[] = [];
  for (const entry of await walkKvLatest(kv, `${GATES}*`)) {
    const instanceId = entry.key.slice(GATES.length), gate = gateOf(entry);
    if (gate !== undefined && looked(instanceId)) byGate.set(instanceId, gate.authorityFamily === undefined && gate.principal === remoteManagerServePrincipal(owner, instanceId));
  }
  const entries = (await walkKvLatest(kv, `${MANAGER_KEY_PREFIX}*.*`)).filter((entry) => entry.operation === "PUT").map((entry) => {
    const [instanceId = "", key = ""] = entry.key.slice(MANAGER_KEY_PREFIX.length).split(".");
    return { entry, instanceId, key };
  }).filter(({ instanceId }) => looked(instanceId));
  const name = (instanceId: string, theirs: boolean) => byRow.set(instanceId, theirs || byRow.get(instanceId) === true);
  const rows = entries.filter(({ key }) => key !== MANAGER_OWNER_ROW).map(({ entry, instanceId, key }) => {
    const row = isUserNkey(key) ? parseManagerKeyRow(entry) : undefined;
    return { at: entry.key, instanceId, key, row, theirs: row !== undefined && parsePrincipalKey(row.principal)?.owner === owner };
  });
  for (const { instanceId, row, theirs } of rows) if (row) name(instanceId, theirs);
  for (const { entry, instanceId, key } of entries) {
    // An owner row that does not validate is as good as none: the keys and the gate still say it.
    const recorded = key === MANAGER_OWNER_ROW ? parseManagerOwnerRow(entry) : undefined;
    if (recorded !== undefined) name(instanceId, recorded === owner);
  }
  const own = new Set([...byGate.keys(), ...byRow.keys()].filter((instanceId) => byRow.get(instanceId) ?? byGate.get(instanceId)));
  const foreign = [...byGate.keys()].filter((instanceId) => byGate.get(instanceId) && !own.has(instanceId));
  const keys = new Map<string, number>(), principals = new Set<string>(), unclear = new Set<string>();
  const refuse = (key: string, until: number) => keys.set(key, Math.max(keys.get(key) ?? now, until));
  for (const { at, instanceId, key, row, theirs } of rows) {
    if (row === undefined && own.has(instanceId)) {
      unread.push(`the key row ${at} does not validate`);
      if (isUserNkey(key)) refuse(key, now + MANAGER_CREDENTIAL_MAX_SEC); // the key is in the row's name
    } else if (row === undefined && !byGate.has(instanceId) && !byRow.has(instanceId)) {
      unread.push(`the key row ${at} does not validate, and nothing says whose it is`);
      unclear.add(instanceId);
    } else if (row !== undefined && theirs && row.exp + MANAGER_KEY_MARGIN_SEC >= now) {
      refuse(key, row.exp);
      principals.add(row.principal);
    }
  }
  for (const instanceId of own) for (const actor of Object.values(remoteManagerActors(instanceId))) principals.add(principalKey(owner, actor).key);
  return { instances: [...own], keys, principals, unread, foreign, unclear: [...unclear] };
}

/** Leave the terminal gate of an instance that is the person's, whatever its row says now. */
async function retireOwnGate(kv: KV, owner: string, instanceId: string): Promise<void> {
  const key = `${GATES}${instanceId}`, principal = remoteManagerServePrincipal(owner, instanceId);
  for (let attempt = 0; attempt < 8; attempt++) {
    const entry = await kv.get(key), gate = gateOf(entry);
    const named = gate !== undefined && gate.authorityFamily === undefined && gate.principal === principal;
    if (named && gate.state === "retired") return;
    const { generation, processEpoch, registrationRevision, nameAuthorityRevision } = named ? gate
      : { generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0 };
    const bytes = new TextEncoder().encode(JSON.stringify({
      state: "retired", generation, processEpoch, registrationRevision, nameAuthorityRevision, principal,
      op: { opId: ownManagerEndOpId(instanceId), kind: "retirement" },
    }));
    parseEndpointGate(bytes, key);
    try { await kv.put(key, bytes, { previousSeq: entry?.revision ?? 0 }); return; }
    catch (error) { if (!isCasLoss(error)) throw error; }
  }
  throw new EpEnvelopeError("conflict", `ending the Manager instance ${instanceId} of ${owner} lost repeated CAS attempts on ${key}; retry`);
}

/** Run `work` on the auth store over a connection of its own. */
async function onAuthStore<T>({ space, server, dataAccount, log, onConnection }: OwnManagersArgs, ends: boolean, work: (kv: KV) => Promise<T>): Promise<T> {
  const client = await openAuthorityClient({
    server, space, dataAccount, log, onConnection, label: `cotal:manager-end:${space}`, noReconnect: true, grants: (id) => managerEndGrants(space, id, ends),
  });
  try { return await work(await new Kvm(client.nc).open(epAuthBucket(space), { allow_direct: false })); }
  finally { await client.close(); }
}

/**
 * The Manager instances {@link endOwnManagers} would end now, and those of which nothing readable says
 * whose they are. It changes nothing. A host saves the list before the person may join again, and
 * every later call of that end names it.
 */
export async function ownManagerInstances(args: OwnManagersArgs): Promise<string[]> {
  const owner = assertDerivedOwnerToken(args.owner);
  const { instances, unclear } = await onAuthStore(args, false, (kv) => readOwnManagers(kv, owner));
  return [...instances, ...unclear];
}

/**
 * End every Manager instance this person runs in the space, or those of them that `instances` names.
 * One damaged row never keeps the others alive: the call finishes everything it can read and then
 * throws with the names of what is left. When it returns without `openUntil`, no credential of these
 * instances works and none of their connections is open.
 */
export async function endOwnManagers(args: EndOwnManagersArgs): Promise<EndedManagers> {
  const { space, server, dataAccount, log, onConnection } = args;
  const owner = assertDerivedOwnerToken(args.owner);
  const only = args.instances && new Set(args.instances);
  return onAuthStore(args, true, async (kv) => {
    const { instances } = await readOwnManagers(kv, owner, only);
    for (const id of instances) await retireOwnGate(kv, owner, id);
    // After the gates: an issuance still under way records its key and then finds its gate retired.
    const { keys, principals, unread } = await readOwnManagers(kv, owner, only);
    const left = [...unread];
    if (keys.size > 0) await args.revokeAtBroker([...keys].map(([key, at]) => ({ key, at })));
    if (principals.size > 0)
      for (const gone of await makeDeliveryAdminHolderEvictor({ onConnection, space, server, dataAccount, log })([...principals]))
        if (!gone.verifiedGone) left.push(`${gone.principal} is not verified gone (${gone.note ?? "no reason given"})`);
    // Until it was evicted, an executor could write its own instance's gate, and an issuance under way
    // could find that gate open. Nobody can write it now, so what got through is looked for once more.
    for (const id of instances) await retireOwnGate(kv, owner, id);
    const after = await readOwnManagers(kv, owner, only);
    for (const id of after.instances) if (!instances.includes(id)) left.push(`the Manager instance ${id} was registered while the end ran`);
    for (const key of after.keys.keys()) if (!keys.has(key)) left.push(`a credential on the key ${key} was signed while the end ran`);
    left.push(...after.unread.filter((entry) => !unread.includes(entry)));
    for (const id of after.foreign) log(`manager-end: the gate of Manager instance ${id} names ${owner}, but the plane recorded it for somebody else; it was left as it is`);
    // Before the rows began, a Manager could write its gate in another person's name and hold a key that
    // no row names. So until every credential from that time expired, no end is proven, whoever it is for.
    const since = await managerKeysSince(kv);
    if (since === undefined) left.push("the store does not say since when Manager keys are recorded");
    if (left.length > 0) throw new EpEnvelopeError("unavailable", `the Manager instances of ${owner} are not all ended: ${left.join("; ")}`);
    log(`manager-end: ${instances.length} Manager instance(s) of ${owner} retired, ${keys.size} key(s) refused by the broker, ${principals.size} principal(s) verified gone`);
    const recorded = (since ?? 0) + MANAGER_CREDENTIAL_MAX_SEC + MANAGER_KEY_MARGIN_SEC;
    return { instances, ...(recorded > Date.now() / 1000 ? { openUntil: recorded } : {}) };
  });
}
