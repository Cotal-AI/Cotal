/** Every space of every account on this computer in one list, from the service's last status and the saved space lists. */
import { accountSpace, appsNeeded, computerSpaces, isSignedOutComputerAccount, launchReady, networkState, OLD_REGISTRATION, sameProvider, spaceConnectionRefused, spacePresentation, spaceRowRefusal, SPAWN_SCOPE_REFUSAL, startStuck, withHostStartup, type AccountSpace, type ComputerAccount, type ComputerSpace, type SpaceRowRefusal, type SurfaceWord } from "./model";
import { ROW_COPY, ROW_STATE, sharingNote } from "./surface-copy";

export type Status = Record<string, unknown>;
export type SpaceGroup = "using" | "review" | "other";
export interface SpaceRow {
  space: string; label: string; kind: string; provider?: string; catalogId?: string;
  group: SpaceGroup; word?: SurfaceWord; text: string; fix?: SpaceRowRefusal;
  /** Whether agents can run here right now, whatever else the row still needs. */
  works: boolean;
  /** The service says that the space and this computer are connected, whether or not an agent app is here. */
  joined?: true;
  /** The Manager that runs them. */
  instanceId?: string;
  network?: "offline" | "unreachable";
  /** Another sign-in on this computer holds the space, and this is what moving it here takes. `to` is the account that asks for it. */
  custody?: { holder: string; candidate: string; to?: string };
  /** Whether the space's host keeps this computer's record itself, so a switch of that record adds or removes it. */
  managed: boolean;
  /** What else there is to know about it. */
  note?: string;
  /** It is known to be off this computer, and nothing of it is left here. Not hearing of it is no such knowledge. */
  gone?: true;
  /** It is in review because of what was tried with it here, and nothing else is known of it. */
  tried?: true;
}

/** An add or a removal whose end nobody saw. The space stays in review until the service says how it stands. */
export interface Attempt {
  readonly kind: "add" | "remove"; readonly label: string;
  /** Which space of whose sign-in it was about. The same short name can come to mean another one. */
  readonly target: Target;
  /** The person cancelled it, and it may have come through all the same. */
  readonly cancelled?: true;
}
export interface Target { readonly provider?: string; readonly sub?: string; readonly catalogId?: string }

/** Whether both can be about the same space. What either of them doesn't know says nothing against it. */
export const matches = (a: Target, b: Target): boolean => (!a.provider || !b.provider || sameProvider(a.provider, b.provider)) && (!a.sub || !b.sub || a.sub === b.sub) && (!a.catalogId || !b.catalogId || a.catalogId === b.catalogId);
/** Whether this is certain to be the space that was meant. */
export const proves = (now: Target, meant: Target): boolean => matches(now, meant) && (!meant.provider || now.provider !== undefined) && (!meant.sub || now.sub !== undefined) && (!meant.catalogId || now.catalogId !== undefined);

/** Which space of whose sign-in this short name means now. */
export function targetOf({ space, provider }: Pick<SpaceRow, "space" | "provider">, status: Status | undefined, catalog: readonly AccountSpace[]): Target {
  const entry = catalog.find(item => item.space === space), idp = provider ?? entry?.provider, sub = accountsOf(status).find(account => sameProvider(account.idpUrl, idp))?.sub;
  return { ...(idp ? { provider: idp } : {}), ...(sub ? { sub } : {}), ...(entry?.catalogId ? { catalogId: entry.catalogId } : {}) };
}

/** What this window knows beside the service's status. */
export interface Known {
  readonly now?: number;
  readonly attempts?: Readonly<Record<string, Attempt>>;
  /** What the spaces of hosts without account computers last said about this computer's registration there. */
  readonly sharing?: Readonly<Record<string, string>>;
  /** The names of spaces that a saved list had before. */
  readonly names?: Readonly<Record<string, string>>;
  /** The saved lists were read, so a space that isn't on them belongs to nobody known here. */
  readonly listed?: boolean;
  /** The spaces that something runs for here, or failed. Their rows stay until that is over. */
  readonly busy?: readonly string[];
}

type Manager = Record<string, unknown> & { space?: unknown; state?: unknown };
const managersOf = (status: Status): Manager[] => Array.isArray(status.managers) ? status.managers.filter(item => item && typeof item === "object") as Manager[] : [];
/** An older service may not say which agent hosts it runs, and that says nothing about them. */
const unlisted = (status: Status): boolean => !Array.isArray(status.managers);
/** The agent host of one space, as the service last described it. */
export const managerOf = (status: Status | undefined, space: string): Manager | undefined => status && managersOf(status).find(item => item.space === space);

/** The spaces used here that stopped because the connections to the agent apps couldn't be set up. The service doesn't try that again. */
export const refusedConnectors = (status: Status | undefined): string[] => status ? managersOf(status)
  .filter(host => host.hostingIntent !== false && host.state === "refused" && ["connector-setup-failed", "connector-generation-mismatch"].includes(String(host.startupFailure))).map(host => String(host.space)) : [];

export function accountsOf(status: Status | undefined): ComputerAccount[] {
  const account = status?.account as (ComputerAccount & { accounts?: ComputerAccount[] }) | undefined;
  if (!account) return [];
  const all = account.accounts?.length ? account.accounts : [account];
  return all.filter(item => typeof item.idpUrl === "string" && item.idpUrl.length > 0);
}

/** Why the service can't read the accounts saved here. What it still shows of them is from before, so nobody is asked to sign in for it. */
export function accountsUnread(status: Status | undefined): string | undefined {
  const { unread } = (status?.account ?? {}) as { unread?: unknown };
  return typeof unread === "string" && unread ? unread : undefined;
}

/** The accounts on this computer. While no service runs that could name them, it is the one whose sign-in is still saved here. */
export function accountsHere({ status, account }: { readonly status?: Status; readonly account?: { readonly idpUrl: string; readonly label?: string } }): ComputerAccount[] {
  const accounts = accountsOf(status);
  return accounts.length || !account ? accounts : [{ ...account, mode: "account", hostSupport: "", spaces: [] }];
}

/** The spaces in which this computer's own registration was lost or damaged. */
const lostIdentities = (status: Status) => new Map((Array.isArray(status.serviceIdentityRepair) ? status.serviceIdentityRepair : []).map(row => [row?.space as unknown, row?.unconfirmed ? "unconfirmed" as const : row?.damaged ? "damaged" as const : "lost" as const]));

/** The service's rows for one account, with what its Managers and registrations add to them. */
export function computerRows(account: ComputerAccount, status: Status): ComputerSpace[] {
  const managers = managersOf(status);
  const unsaved = new Set(Array.isArray(status.reconnectNotSaved) ? status.reconnectNotSaved : []);
  const identity = lostIdentities(status);
  const stale = new Map(managers.filter(manager => manager.startupFailure === "manager-cleanup-repair-required" || manager.lastRefusal === "Manager cleanup identity differs from its recorded instance").map(manager => [manager.space, manager]));
  const rows = account.spaces.map(row => withHostStartup(row, managers)).map((row): ComputerSpace => {
    if (unsaved.has(row.space)) return { space: row.space, desired: true, observed: "reconnect-not-saved" };
    const manager = stale.get(row.space);
    if (manager?.hostingIntent === false && (row.observed === "removed on this computer" || (!row.desired && row.lastRefusal === "disconnect refused; inspect daemon status before retrying"))) return { ...row, removalNeedsRepair: true };
    if (row.desired && manager?.hostingIntent === false) return { ...row, withdrawalNeeded: true };
    if (row.desired && manager?.startupFailure === "manager-cleanup-repair-required") return { ...row, hostingNeedsRepair: true };
    const lost = identity.get(row.space);
    return row.desired && row.observed !== "removed on this computer" && lost ? { ...row, serviceIdentityNeedsRepair: lost } : row;
  });
  const listed = new Set(computerSpaces({ spaces: rows }));
  return rows.filter(row => listed.has(row) || row.observed === "local-state-error" || row.machineService === "local-state-error");
}

/** A Manager can answer without a usable agent app or launch identity. Neither is proof it is gone. */
const hosts = (manager: Manager | undefined): boolean => manager !== undefined && (["answering", "starting", "restarting"].includes(String(manager.state)) || Boolean(manager.registrationCleanup));

/** The service lists its agent hosts, and none of them has anything left of this space. */
export const unhosted = (status: Status, space: string): boolean => !unlisted(status) && !hosts(managerOf(status, space));

/** It is meant to run here, and doesn't. */
const down = (manager: Manager): boolean => manager.hostingIntent === true && ["refused", "stopped"].includes(String(manager.state));
/** It answers and has its space, and nobody is taking it away. */
const answers = (manager: Manager | undefined): boolean => manager?.state === "answering" && manager.connection === undefined && manager.hostingIntent !== false && !manager.registrationCleanup;
type View = Pick<SpaceRow, "group" | "word" | "text" | "fix" | "gone"> & { network?: SpaceRow["network"] };

/** One decision for the list, the sentence and the action. A failed removal never turns into an Add. `managers` is nothing where the
 *  service doesn't say which agent hosts it runs. */
export function rowView(row: ComputerSpace, ready: boolean, managers: readonly Manager[] | undefined): View {
  const removed = row.observed === "removed on this computer";
  const uncertain = row.machineService === "local-state-error" || row.observed === "local-state-error";
  const view = spacePresentation(row, ready, appsNeeded(managers?.find(host => host.space === row.space)));
  if (!removed && !row.removalNeedsRepair && !row.removal && !uncertain) return { group: "using", ...view };
  if (row.removal?.state === "running" || view.fix) return { group: "review", ...view };
  if (removed && !uncertain && !view.word && managers && !managers.some(host => host.space === row.space && hosts(host))) return { group: "other", text: ROW_COPY.removed, gone: true };
  return review("check", "Check again", view.word && !uncertain ? view.text : REMOVAL_UNCONFIRMED);
}

const REMOVAL_UNCONFIRMED = "Cotal couldn’t confirm that this space was removed from this computer.";
const ADD_UNCONFIRMED = "Cotal couldn’t confirm whether this space was added to this computer.";
const review = (action: SpaceRowRefusal["action"], label: string, text: string): View => ({ group: "review", word: "Needs you", text, fix: { action, label, text } });

/** The registration of a space's own service here is over, or there never was one. */
const UNREGISTERED = new Set(["disconnected", "not-requested", "not-registered"]);

/** The service doesn't say which agent hosts it runs, so nobody knows whether the space is here. */
const UNLISTED: View = { group: "other", text: ROW_COPY.unlisted, fix: { action: "restart-service", label: "Restart background service", text: ROW_COPY.unlisted } };

/** A space whose host keeps no record of this computer: only its Manager says whether it is used here. `sharing` is how its registration
 *  for showing this computer's status stands, which is another matter. */
function hostedView(manager: Manager | undefined, { unsaved, unsaid, identity, now, sharing }: { unsaved: boolean; unsaid: boolean; identity?: ComputerSpace["serviceIdentityNeedsRepair"]; now: number; sharing?: string }): View {
  if (unsaved) { const text = ROW_STATE["reconnect-not-saved"]!.text; return { group: "using", word: "Needs you", text, fix: { action: "fix", label: "Try again", text } }; }
  // Its host has stopped here, and the registration it had in the space is still there.
  if (manager?.hostingIntent === false && manager.registrationCleanup) return manager.registrationCleanup === "pending"
    ? review("remove", "Finish removing", "This space isn't fully removed from this computer yet.") : review("check", "Check again", REMOVAL_UNCONFIRMED);
  // It stops and gives up its registration first. Until then the space can't be added again.
  if (manager?.hostingIntent === false && (hosts(manager) || manager.state === "stopping")) return { ...review("check", "Check again", ROW_COPY.leaving), word: "Reconnecting" };
  if (!manager && unsaid) return UNLISTED;
  if ((!manager || manager.hostingIntent === false) && sharing === "approval-pending") return { group: "using", word: "Reconnecting", text: ROW_COPY.ownerWaiting };
  if (!manager || manager.hostingIntent === false) return { group: "other", text: ROW_COPY.removed, ...(!hosts(manager) && sharing !== undefined && UNREGISTERED.has(sharing) ? { gone: true } : {}) };
  const needs = (action: SpaceRowRefusal["action"], label: string, text: string): View => ({ group: "using", word: "Needs you", text, fix: { action, label, text } });
  if (manager.startupFailure === "manager-cleanup-repair-required") return needs(OLD_REGISTRATION.action, OLD_REGISTRATION.label, OLD_REGISTRATION.text);
  const lost = identity && spaceRowRefusal({ space: String(manager.space), desired: true, observed: "", serviceIdentityNeedsRepair: identity });
  if (lost) return needs(lost.action, lost.label, lost.text);
  if (launchReady(manager)) return { group: "using", word: "Working", text: ROW_COPY.connected };
  const connection = manager.connection as { state?: unknown } | undefined;
  if (connection) return { group: "using", word: "Reconnecting", ...(connection.state === "offline" ? { text: "No internet connection", network: "offline" } : { text: ROW_COPY.unreachable, network: "unreachable" }) };
  const apps = appsNeeded(manager);
  if (apps) return { group: "using", ...apps };
  if (manager.state === "starting" || manager.state === "restarting") return startStuck(manager, now) ? needs("start", "Try again", ROW_COPY.notStarted) : { group: "using", word: "Reconnecting", text: ROW_COPY.starting };
  // It runs. What it leaves out only keeps this window from saying that agents can start.
  if (manager.state === "answering") { const text = Array.isArray(manager.connectors) ? ROW_COPY.unnamedHost : ROW_COPY.unsaidApps; return { group: "using", word: "Reconnecting", text, fix: { action: "check", label: "Check again", text } }; }
  if (manager.lastRefusal === SPAWN_SCOPE_REFUSAL) return needs("start", "Check again", ROW_COPY.spaceOwnerMustAllow);
  switch (manager.startupFailure) {
    case "sign-in-required": return needs("sign-in", "Sign in", "Sign in again to use this space.");
    case "connector-setup-failed": case "connector-generation-mismatch": return needs("connectors", "Set up agent apps again", "Cotal couldn't set up the connections to your agent apps.");
    case "service-manager-silent": return needs("start", "Try again", "This computer's service manager didn't answer in time, so this space's agent host can't start yet.");
  }
  return needs("start", "Try again", "The agent host for this space stopped.");
}

/** What needs the person comes first, then what is used here, and last what isn't. */
const RANK: Record<SpaceGroup, number> = { review: 0, using: 2, other: 3 };
const rank = ({ group, word }: SpaceRow): number => group === "using" && word === "Needs you" ? 1 : RANK[group];
const NO_ACCOUNT = "Cotal can't tell which account it belongs to.";

export function spaceRows(status: Status, catalog: readonly AccountSpace[], known: Known = {}): SpaceRow[] {
  const { now = Date.now(), attempts = {}, sharing = {}, names = {}, listed = false, busy = [] } = known, identity = lostIdentities(status);
  const managers = managersOf(status), accounts = accountsOf(status), said = unlisted(status) ? undefined : managers;
  const unsaved = new Set(Array.isArray(status.reconnectNotSaved) ? status.reconnectNotSaved : []);
  const manager = (space: string) => managers.find(item => item.space === space);
  const named = (space: string) => accountSpace(catalog.find(item => item.space === space) ?? (names[space] ? { space, label: names[space] } : undefined), space);
  const rows = new Map<string, SpaceRow>();
  const ofAccount = (row: ComputerSpace, provider: string | undefined, more: Partial<SpaceRow> = {}) => {
    const host = manager(row.space), ready = launchReady(host) && !spaceConnectionRefused(row);
    const network = networkState(row.observed), works = ready && row.observed === "connected" && row.desired !== false;
    const view = rowView(row, ready, said), joined = view.group === "using" && row.observed === "connected" && row.desired !== false && !row.removal && !spaceConnectionRefused(row) && !row.custodyRecovery && answers(host);
    rows.set(row.space, { ...named(row.space), provider, managed: true, ...view, works, ...(joined ? { joined } : {}), ...(network ? { network } : {}), ...(works && host ? { instanceId: String(host.instanceId) } : {}), ...more });
  };
  for (const account of accounts) {
    if (account.hostSupport !== "supported" && !isSignedOutComputerAccount(account)) continue;
    for (const row of computerRows(account, status)) {
      const own = row.provider === undefined || sameProvider(row.provider ?? undefined, account.idpUrl), offer = row.custodyRecovery;
      // An account may take over a space that another sign-in holds. That offer is its own, whoever else lists the space.
      if (offer && !own) ofAccount(row, account.idpUrl, { custody: { ...offer, to: account.idpUrl } });
      // An older service may repeat a row the person never asked for in every account's answer.
      else if (own && !rows.get(row.space)?.custody?.to) ofAccount(row, account.idpUrl, offer ? { custody: offer } : {});
    }
  }
  // The service can't tell whose these are. They are here all the same.
  const everyone = status.account as ComputerAccount | undefined;
  for (const row of everyone && Array.isArray(everyone.spaces) ? computerRows({ ...everyone, spaces: everyone.spaces.filter(row => row.provider === null) }, status) : [])
    if (!rows.has(row.space)) { ofAccount(row, undefined, { note: NO_ACCOUNT }); if (rows.get(row.space)!.group === "other") rows.delete(row.space); }
  const managed = (provider: string | undefined) => accounts.some(account => account.hostSupport === "supported" && sameProvider(account.idpUrl, provider));
  const hosted = (space: string, more: Partial<SpaceRow>) => {
    const host = manager(space), works = launchReady(host), state = sharing[space], view = hostedView(host, { unsaved: unsaved.has(space), unsaid: unlisted(status), identity: identity.get(space), now, sharing: state }), note = view.group === "using" && host && state !== undefined ? sharingNote(state) : "";
    rows.set(space, { ...named(space), managed: false, ...view, works, ...(view.group === "using" && answers(host) ? { joined: true as const } : {}), ...(works ? { instanceId: String(host!.instanceId) } : {}), ...(note ? { note } : {}), ...more });
  };
  for (const { space, provider } of catalog) if (!rows.has(space)) {
    const host = manager(space);
    if (!managed(provider)) hosted(space, {});
    // The account doesn't list it, and an agent host for it runs here all the same.
    else if (hosts(host)) hosted(space, { managed: true });
    else rows.set(space, { ...named(space), managed: true, ...(unlisted(status) ? UNLISTED : { group: "other", text: ROW_COPY.removed }), works: false });
  }
  for (const host of managers) if (typeof host.space === "string" && !rows.has(host.space) && (hosts(host) || down(host))) {
    hosted(host.space, listed ? { note: NO_ACCOUNT } : {});
    if (rows.get(host.space)!.group === "other") rows.delete(host.space);
  }
  for (const [space, { kind, label, target }] of Object.entries(attempts)) {
    const row: SpaceRow = rows.get(space) ?? { space, label, kind: "Space", ...(target.provider ? { provider: target.provider } : {}), managed: false, group: "other", text: ROW_COPY.removed, works: false };
    // The short name means another space by now, or somebody else signed in since.
    if (row.group !== "other" || row.fix || !matches(targetOf(row, status, catalog), target)) continue;
    if (kind === "add" || !row.gone) rows.set(space, { ...row, tried: true, ...review("check", "Check again", kind === "add" ? ADD_UNCONFIRMED : REMOVAL_UNCONFIRMED) });
  }
  for (const space of busy) if (!rows.has(space)) rows.set(space, { ...named(space), managed: false, group: "review", text: ROW_COPY.removed, works: false });
  return [...rows.values()].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
}
