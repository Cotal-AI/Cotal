/** Every space of every account on this computer in one list, from the service's last status and the saved space lists. */
import { accountSpace, computerSpaces, hostView, isSignedOutComputerAccount, launchReady, sameProvider, spacePresentation, type AccountSpace, type ComputerAccount, type ComputerSpace, type Host, type SpaceRowRefusal, type SpaceView, type SurfaceWord } from "./model";
import { signInFile } from "./sign-in-file";
import { ROW_COPY } from "./surface-copy";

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
  network?: SpaceView["network"];
  /** When this attempt to connect began, for a clock beside the sentence. */
  since?: number;
  /** When the service tries again by itself. */
  retryAt?: number;
  /** Another sign-in on this computer holds the space, and this is what moving it here takes. `to` is the account that asks for it. */
  custody?: { holder: string; candidate: string; to?: string };
  /** Whether the space's host keeps this computer's record itself, so a switch of that record adds or removes it. */
  managed: boolean;
  /** What else there is to know about it. */
  note?: string;
  /** It is known to be off this computer, and nothing of it is left here. Not hearing of it is no such knowledge. */
  gone?: true;
  /** Nobody says whether it is on for this computer. */
  unsaid?: true;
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
  /** The names of spaces that a saved list had before. */
  readonly names?: Readonly<Record<string, string>>;
  /** The saved lists were read, so a space that isn't on them belongs to nobody known here. */
  readonly listed?: boolean;
  /** The spaces that something runs for here, or failed. Their rows stay until that is over. */
  readonly busy?: readonly string[];
}

const managersOf = (status: Status): Host[] => Array.isArray(status.managers) ? status.managers.filter(item => item && typeof item === "object") as Host[] : [];
/** An older service may not say which agent hosts it runs, and that says nothing about them. */
const unlisted = (status: Status): boolean => !Array.isArray(status.managers);
/** The agent host of one space, as the service last described it. */
export const managerOf = (status: Status | undefined, space: string): Host | undefined => status && managersOf(status).find(item => item.space === space);

/** The spaces used here that stopped because the connections to the agent apps couldn't be set up, or because a folder is open to other accounts.
 *  One that an account turned on is used here before its agent host ever answered. */
export const refusedConnectors = (status: Status | undefined): string[] => status ? managersOf(status)
  .filter(host => host.state === "refused" && ["connector-setup-failed", "connector-generation-mismatch", "folder-protection"].includes(String(host.startupFailure))
    && (host.hostingIntent !== false || accountsOf(status).some(account => account.spaces.some(row => row.space === host.space && row.desired && row.observed !== "removed on this computer"))))
  .map(host => String(host.space)) : [];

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

/** Whether a sign-in could be saved here. One that meets a damaged sign-in file leads to the question about that file. */
export const canSignIn = (status: Status | undefined): boolean => accountsUnread(status) === undefined || signInFile(status?.signInFile) !== undefined;

/** The accounts on this computer. While no service runs that could name them, it is the one whose sign-in is still saved here. */
export function accountsHere({ status, account }: { readonly status?: Status; readonly account?: { readonly idpUrl: string; readonly label?: string } }): ComputerAccount[] {
  const accounts = accountsOf(status);
  return accounts.length || !account ? accounts : [{ ...account, mode: "account", hostSupport: "", spaces: [] }];
}

/** The service's rows for one account, with what its Managers add to them. */
export function computerRows(account: ComputerAccount, status: Status): ComputerSpace[] {
  const managers = managersOf(status);
  const unsaved = new Set(Array.isArray(status.reconnectNotSaved) ? status.reconnectNotSaved : []);
  const stale = new Map(managers.filter(manager => manager.startupFailure === "manager-cleanup-repair-required" || manager.lastRefusal === "Manager cleanup identity differs from its recorded instance").map(manager => [manager.space, manager]));
  const rows = account.spaces.map((row): ComputerSpace => {
    if (unsaved.has(row.space)) return { space: row.space, desired: true, observed: "reconnect-not-saved" };
    const manager = stale.get(row.space);
    if (manager?.hostingIntent === false && (row.observed === "removed on this computer" || (!row.desired && row.lastRefusal === "disconnect refused; inspect daemon status before retrying"))) return { ...row, removalNeedsRepair: true };
    return row.desired && manager?.hostingIntent === false ? { ...row, withdrawalNeeded: true } : row;
  });
  const listed = new Set(computerSpaces({ spaces: rows }));
  return rows.filter(row => listed.has(row) || row.observed === "local-state-error");
}

/** A Manager can answer without a usable agent app or launch identity. Neither is proof it is gone. */
const hosts = (manager: Host | undefined): boolean => manager !== undefined && (["answering", "starting", "restarting"].includes(String(manager.state)) || Boolean(manager.registrationCleanup));

/** The service lists its agent hosts, and none of them has anything left of this space. */
export const unhosted = (status: Status, space: string): boolean => !unlisted(status) && !hosts(managerOf(status, space));

/** It is meant to run here, and doesn't. */
const down = (manager: Host): boolean => manager.hostingIntent === true && ["refused", "stopped"].includes(String(manager.state));
/** It answers and has its space, and nobody is taking it away. */
const answers = (manager: Host | undefined): boolean => manager?.state === "answering" && manager.connection === undefined && manager.hostingIntent !== false && !manager.registrationCleanup;
type View = SpaceView & Pick<SpaceRow, "group" | "gone" | "unsaid">;

/** One decision for the list, the sentence and the action. A failed removal never turns into an Add. `managers` is nothing where the
 *  service doesn't say which agent hosts it runs. */
export function rowView(row: ComputerSpace, managers: readonly Host[] | undefined, now: number): View {
  const removed = row.observed === "removed on this computer", uncertain = row.observed === "local-state-error" && !row.desired;
  const view = spacePresentation(row, managers?.find(host => host.space === row.space), now);
  if (!removed && !row.removalNeedsRepair && !row.removal && !uncertain) return { group: "using", ...view };
  if (row.removal?.state === "running" || view.fix) return { group: "review", ...view };
  if (removed && !uncertain && !view.word && managers && !managers.some(host => host.space === row.space && hosts(host))) return { group: "other", text: ROW_COPY.removed, gone: true };
  return review("check", "Check again", view.word && !uncertain ? view.text : REMOVAL_UNCONFIRMED);
}

const REMOVAL_UNCONFIRMED = "Cotal couldn’t confirm that this space is off on this computer.";
const ADD_UNCONFIRMED = "Cotal couldn’t confirm whether this space is on for this computer.";
const review = (action: SpaceRowRefusal["action"], label: string, text: string): View => ({ group: "review", word: "Needs you", text, fix: { action, label, text } });

/** The service doesn't say which agent hosts it runs, so nobody knows whether the space is here. */
const UNLISTED: View = { group: "other", unsaid: true, text: ROW_COPY.unlisted, fix: { action: "restart-service", label: "Restart background service", text: ROW_COPY.unlisted } };

/** A space whose host keeps no record of this computer: only its agent host says whether it is used here. */
function hostedView(manager: Host | undefined, { unsaved, unsaid, now }: { unsaved: boolean; unsaid: boolean; now: number }): View {
  if (unsaved) return { group: "using", word: "Needs you", text: ROW_COPY.notSaved, fix: { action: "fix", label: "Try again", text: ROW_COPY.notSaved } };
  // Its host has stopped here, and the registration it had in the space is still there.
  if (manager?.hostingIntent === false && manager.registrationCleanup) return manager.registrationCleanup === "pending"
    ? review("remove", "Finish turning it off", "This space isn't fully off on this computer yet.") : review("check", "Check again", REMOVAL_UNCONFIRMED);
  // It stops and gives up its registration first. Until then the space can't be turned on again.
  if (manager?.hostingIntent === false && (hosts(manager) || manager.state === "stopping")) return { ...review("check", "Check again", ROW_COPY.leaving), word: "Reconnecting" };
  if (!manager && unsaid) return UNLISTED;
  if (!manager || manager.hostingIntent === false) return { group: "other", text: ROW_COPY.removed, gone: true };
  return { group: "using", ...hostView(manager, now) };
}

/** What needs the person comes first, then what is used here, and last what isn't. */
const RANK: Record<SpaceGroup, number> = { review: 0, using: 2, other: 3 };
const rank = ({ group, word }: SpaceRow): number => group === "using" && word === "Needs you" ? 1 : RANK[group];
const NO_ACCOUNT = "Cotal can't tell which account it belongs to.";

export function spaceRows(status: Status, catalog: readonly AccountSpace[], known: Known = {}): SpaceRow[] {
  const { now = Date.now(), attempts = {}, names = {}, listed = false, busy = [] } = known;
  const managers = managersOf(status), accounts = accountsOf(status), said = unlisted(status) ? undefined : managers;
  const unsaved = new Set(Array.isArray(status.reconnectNotSaved) ? status.reconnectNotSaved : []);
  const manager = (space: string) => managers.find(item => item.space === space);
  const named = (space: string) => accountSpace(catalog.find(item => item.space === space) ?? (names[space] ? { space, label: names[space] } : undefined), space);
  const rows = new Map<string, SpaceRow>();
  const ofAccount = (row: ComputerSpace, provider: string | undefined, more: Partial<SpaceRow> = {}) => {
    const host = manager(row.space), works = launchReady(host) && row.observed === "connected" && row.desired !== false;
    const view = rowView(row, said, now), joined = view.group === "using" && row.observed === "connected" && row.desired !== false && !row.removal && !row.custodyRecovery && answers(host);
    rows.set(row.space, { ...named(row.space), provider, managed: true, ...view, works, ...(joined ? { joined } : {}), ...(works && host ? { instanceId: String(host.instanceId) } : {}), ...more });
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
    const host = manager(space), works = launchReady(host), view = hostedView(host, { unsaved: unsaved.has(space), unsaid: unlisted(status), now });
    rows.set(space, { ...named(space), managed: false, ...view, works, ...(view.group === "using" && answers(host) ? { joined: true as const } : {}), ...(works ? { instanceId: String(host!.instanceId) } : {}), ...more });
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
  if (!canSignIn(status)) for (const [space, { fix, ...row }] of rows) if (fix?.action === "sign-in") rows.set(space, { ...row, text: ROW_COPY.signInLater });
  return [...rows.values()].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
}
