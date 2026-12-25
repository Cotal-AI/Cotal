/** Every space of every account on this computer in one list, from the service's last status and the saved space lists. */
import { accountSpace, computerSpaces, isSignedOutComputerAccount, launchReady, networkState, OLD_REGISTRATION, sameProvider, SET_UP_APPS, spaceConnectionRefused, spacePresentation, startStuck, withHostStartup, withoutAgentApp, type AccountSpace, type ComputerAccount, type ComputerSpace, type SpaceRowRefusal, type SurfaceWord } from "./model";
import { ROW_COPY, ROW_STATE } from "./surface-copy";

export type Status = Record<string, unknown>;
export type SpaceGroup = "using" | "review" | "other";
export interface SpaceRow {
  space: string; label: string; kind: string; provider?: string; catalogId?: string;
  group: SpaceGroup; word?: SurfaceWord; text: string; fix?: SpaceRowRefusal;
  /** Whether agents can run here right now, whatever else the row still needs. */
  works: boolean;
  /** The Manager that runs them. */
  instanceId?: string;
  network?: "offline" | "unreachable";
  /** Another sign-in on this computer holds the space, and this is what moving it here takes. */
  custody?: { holder: string; candidate: string };
  /** Whether the space's host keeps this computer's record itself, so a switch of that record adds or removes it. */
  managed: boolean;
}

type Manager = Record<string, unknown> & { space?: unknown; state?: unknown };
const managersOf = (status: Status): Manager[] => Array.isArray(status.managers) ? status.managers.filter(item => item && typeof item === "object") as Manager[] : [];

export function accountsOf(status: Status | undefined): ComputerAccount[] {
  const account = status?.account as (ComputerAccount & { accounts?: ComputerAccount[] }) | undefined;
  if (!account) return [];
  const all = account.accounts?.length ? account.accounts : [account];
  return all.filter(item => typeof item.idpUrl === "string" && item.idpUrl.length > 0);
}

/** The service's rows for one account, with what its Managers and registrations add to them. */
export function computerRows(account: ComputerAccount, status: Status): ComputerSpace[] {
  const managers = managersOf(status);
  const unsaved = new Set(Array.isArray(status.reconnectNotSaved) ? status.reconnectNotSaved : []);
  const identity = new Map((Array.isArray(status.serviceIdentityRepair) ? status.serviceIdentityRepair : []).map(row => [row?.space, row?.unconfirmed ? "unconfirmed" as const : row?.damaged ? "damaged" as const : "lost" as const]));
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
function stillHosted(space: string, managers: readonly Manager[]): boolean {
  return managers.some(host => host.space === space && (["answering", "starting", "restarting"].includes(String(host.state)) || host.registrationCleanup));
}

type View = Pick<SpaceRow, "group" | "word" | "text" | "fix"> & { network?: SpaceRow["network"] };

/** One decision for the list, the sentence and the action. A failed removal never turns into an Add. */
export function rowView(row: ComputerSpace, ready: boolean, managers: readonly Manager[]): View {
  const removed = row.observed === "removed on this computer";
  const uncertain = row.machineService === "local-state-error" || row.observed === "local-state-error";
  const view = spacePresentation(row, ready, withoutAgentApp(managers.find(host => host.space === row.space)));
  if (!removed && !row.removalNeedsRepair && !row.removal && !uncertain) return { group: "using", ...view };
  if (row.removal?.state === "running" || view.fix) return { group: "review", ...view };
  if (removed && !uncertain && !view.word && !stillHosted(row.space, managers)) return { group: "other", text: ROW_COPY.removed };
  return review("check", "Check again", view.word && !uncertain ? view.text : REMOVAL_UNCONFIRMED);
}

const REMOVAL_UNCONFIRMED = "Cotal couldn’t confirm that this space was removed from this computer.";
const review = (action: SpaceRowRefusal["action"], label: string, text: string): View => ({ group: "review", word: "Needs you", text, fix: { action, label, text } });

/** A space whose host keeps no record of this computer: only its Manager says whether it is used here. */
function hostedView(manager: Manager | undefined, unsaved: boolean, now: number): View {
  if (unsaved) { const text = ROW_STATE["reconnect-not-saved"]!.text; return { group: "using", word: "Needs you", text, fix: { action: "fix", label: "Try again", text } }; }
  // Its host has stopped here, and the registration it had in the space is still there.
  if (manager?.hostingIntent === false && manager.registrationCleanup) return manager.registrationCleanup === "pending"
    ? review("remove", "Finish removing", "This space isn't fully removed from this computer yet.") : review("check", "Check again", REMOVAL_UNCONFIRMED);
  if (!manager || manager.hostingIntent === false) return { group: "other", text: ROW_COPY.removed };
  if (manager.startupFailure === "manager-cleanup-repair-required") return { group: "using", word: "Needs you", text: OLD_REGISTRATION.text, fix: OLD_REGISTRATION };
  const start = (text: string): View => ({ group: "using", word: "Needs you", text, fix: { action: "start", label: "Try again", text } });
  if (launchReady(manager)) return { group: "using", word: "Working", text: ROW_COPY.connected };
  const connection = manager.connection as { state?: unknown } | undefined;
  if (connection) return { group: "using", word: "Reconnecting", ...(connection.state === "offline" ? { text: "No internet connection", network: "offline" } : { text: ROW_COPY.unreachable, network: "unreachable" }) };
  if (withoutAgentApp(manager)) return { group: "using", word: "Needs you", text: ROW_COPY.noApp, fix: SET_UP_APPS };
  if (manager.state === "starting" || manager.state === "restarting") return startStuck(manager, now) ? start(ROW_COPY.notStarted) : { group: "using", word: "Reconnecting", text: ROW_COPY.starting };
  return start("The agent host for this space stopped.");
}

const GROUPS: SpaceGroup[] = ["review", "using", "other"];

export function spaceRows(status: Status, catalog: readonly AccountSpace[], now = Date.now()): SpaceRow[] {
  const managers = managersOf(status), accounts = accountsOf(status);
  const unsaved = new Set(Array.isArray(status.reconnectNotSaved) ? status.reconnectNotSaved : []);
  const manager = (space: string) => managers.find(item => item.space === space);
  const named = (space: string) => accountSpace(catalog.find(item => item.space === space), space);
  const rows = new Map<string, SpaceRow>();
  for (const account of accounts) {
    if (account.hostSupport !== "supported" && !isSignedOutComputerAccount(account)) continue;
    for (const row of computerRows(account, status)) {
      // An older service may repeat a row the person never asked for in every account's answer.
      if (row.provider !== undefined && !sameProvider(row.provider ?? undefined, account.idpUrl)) continue;
      const host = manager(row.space), ready = launchReady(host) && !spaceConnectionRefused(row);
      const view = rowView(row, ready, managers);
      const network = networkState(row.observed), works = ready && row.observed === "connected";
      rows.set(row.space, { ...named(row.space), provider: account.idpUrl, managed: true, ...view, works, ...(network ? { network } : {}), ...(row.custodyRecovery ? { custody: row.custodyRecovery } : {}), ...(works && host ? { instanceId: String(host.instanceId) } : {}) });
    }
  }
  const managed = (provider: string | undefined) => accounts.some(account => account.hostSupport === "supported" && sameProvider(account.idpUrl, provider));
  for (const entry of catalog) {
    if (rows.has(entry.space)) continue;
    if (managed(entry.provider)) { rows.set(entry.space, { ...named(entry.space), managed: true, group: "other", text: ROW_COPY.removed, works: false }); continue; }
    const host = manager(entry.space), works = launchReady(host);
    rows.set(entry.space, { ...named(entry.space), managed: false, ...hostedView(host, unsaved.has(entry.space), now), works, ...(works ? { instanceId: String(host!.instanceId) } : {}) });
  }
  return [...rows.values()].sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || a.label.localeCompare(b.label));
}
