/** Public account-computer state. Desired intent is separate from observed readiness. */
export interface AccountComputerStatus {
  machineId?: string;
  idpUrl?: string;
  sub?: string;
  label?: string;
  computer?: string;
  accounts?: AccountComputerStatus[];
  sessions?: { idpUrl?: string; sub?: string; mode: AccountComputerStatus["mode"]; cloud?: AccountComputerStatus["cloud"]; reason?: string }[];
  mode: "signed-out" | "account" | "per-space" | "sign-in-required" | "account-selection-required" | "unavailable";
  hostSupport: "unknown" | "supported" | "unsupported";
  lastRegistration?: string;
  desiredRevision?: number;
  message?: string;
  /** Set while the accounts saved on this computer can't be read: which file, in words. */
  unread?: string;
  /** Set when this computer was removed from the account (`computer-removed`), or when its record for the account can't be used:
   *  `computer-record-damaged`, `computer-record-newer` or `computer-record-unreadable`. */
  reason?: string;
  /** Present while a Cloud read is being retried. `notice` is the one sentence every view shows. */
  cloud?: { state: "retrying"; since?: string; reason?: string; notice?: string };
  /** `observed` is how the agent host stands. `machineService` is there only where this computer also has a service registration of its
   *  own in the space, from an older version or made by hand, and says how that one stands. */
  spaces: { space: string; provider?: string | null; desired: boolean; observed: string; machineService?: string; lastRefusal?: string; removal?: { state: "running" } | { state: "failed"; reason: string }; windowsActivationDeferred?: true; custodyRecovery?: { holder: string; candidate: string } }[];
}

/** Disconnected cleanup can only finish a withdrawal. The account may still list a space removed locally. */
export function canFinishSpaceWithdrawal(hostingIntent: boolean, desired: boolean, locallyRemoved: boolean): boolean {
  return !hostingIntent && (!desired || locallyRemoved);
}

export const WITHDRAWAL_NEEDED = "An old registration of this computer is still in this space. Remove the space from this computer to clear it.";
export const SPACE_ACCESS_UNCONFIRMED = "space-access-unconfirmed";
export const SPACE_ACCESS_ACTION_REFUSAL = "Cotal couldn't confirm this computer's access to this space, so it can't open or stop this agent from here. The agent keeps running.";

/** A space that this computer knew before answers as another one, or doesn't say which one it is. No start helps there: the space has to
 *  be turned off on this computer, then on again. */
const OTHER_SPACE = {
  "account-mismatch": "This space isn't the one that this computer knew before. If its owner set it up again, turn it off on this computer, then on again.",
  "unsupported-by-space": "This space doesn't say which account it has, so Cotal can't tell whether it is still the one that this computer knew before. To use it as it is now, turn it off on this computer, then on again.",
} as const;
export type OtherSpace = keyof typeof OTHER_SPACE;
export const otherSpaceMessage = (code: OtherSpace): string => OTHER_SPACE[code];
/** Which of the two a refusal is. The account's own check names the code, and the agent host the sentence. */
export const otherSpace = (refusal: unknown): OtherSpace | undefined => (Object.keys(OTHER_SPACE) as OtherSpace[]).find(code => refusal === code || refusal === OTHER_SPACE[code]);

/** Apps that are simply not installed: the agent host names the programs it looked for and found nowhere. The whole text is read as one,
 *  because a program's own path can hold any character that stands between two reasons. */
const NOT_INSTALLED = /^(?!.* on PATH - found ).* harness needs .+ on PATH(?: - not found(?: \(no fallback to another copy on PATH\))?)?$/;
/** Apps whose agents this system can't run, or only in a terminal, in the agent host's own words. Installing one would change nothing. */
const NOT_HERE = /^(?:Cotal can't run \S+ agents on \w+|on \w+, \S+ agents run only in a terminal you start them in)$/;
export const cannotRunHere = (reason: string | undefined): boolean => reason !== undefined && NOT_HERE.test(reason);
/** Claude Code is here, and only its setup is missing. That says more than what is wrong with any other app. */
const CLAUDE_SETUP = /^Claude (?:wake channel setup failed:|Code was found\.)/;

/** Why an agent host can run no agent although that is not a matter of installing an app: its list of apps or its search path couldn't be
 *  read, or an app that is installed couldn't be set up. */
export function agentAppFailure(connectors: unknown): string | undefined {
  if (!Array.isArray(connectors) || connectors.some(connector => connector?.state === "available")) return undefined;
  const failures = connectors.map(connector => connector?.reason).filter((reason): reason is string => typeof reason === "string" && !NOT_INSTALLED.test(reason) && !cannotRunHere(reason));
  return failures.find(reason => CLAUDE_SETUP.test(reason)) ?? failures[0];
}

export function validAccountComputerStatus(raw: unknown): raw is AccountComputerStatus {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (r.machineId === undefined || (typeof r.machineId === "string" && /^[0-9a-f-]{36}$/.test(r.machineId)))
    && [r.idpUrl, r.sub, r.label, r.computer, r.unread].every(value => value === undefined || typeof value === "string")
    && (r.accounts === undefined || (Array.isArray(r.accounts) && r.accounts.every(validAccountComputerStatus)))
    && validAccountSessions(r.sessions)
    && ["signed-out", "account", "per-space", "sign-in-required", "account-selection-required", "unavailable"].includes(String(r.mode))
    && ["unknown", "supported", "unsupported"].includes(String(r.hostSupport))
    && (r.lastRegistration === undefined || (typeof r.lastRegistration === "string" && Number.isFinite(Date.parse(r.lastRegistration))))
    && (r.desiredRevision === undefined || (Number.isSafeInteger(r.desiredRevision) && Number(r.desiredRevision) >= 0))
    && (r.message === undefined || typeof r.message === "string")
    && (r.reason === undefined || typeof r.reason === "string")
    && validAccountCloud(r.cloud)
    && Array.isArray(r.spaces) && r.spaces.every((row: unknown) => {
      if (!row || typeof row !== "object") return false;
      const s = row as Record<string, unknown>;
      if (s.provider != null && typeof s.provider !== "string") return false;
      if (s.windowsActivationDeferred !== undefined && s.windowsActivationDeferred !== true) return false;
      const removal = s.removal as Record<string, unknown> | undefined;
      if (removal !== undefined && (!removal || s.desired !== false || (removal.state !== "running" && (removal.state !== "failed" || typeof removal.reason !== "string")))) return false;
      const recovery = s.custodyRecovery as Record<string, unknown> | undefined;
      if (recovery !== undefined && (!recovery || typeof recovery !== "object" || typeof recovery.holder !== "string" || typeof recovery.candidate !== "string" || !/^[0-9a-f]{64}$/.test(recovery.candidate))) return false;
      return typeof s.space === "string" && typeof s.desired === "boolean" && typeof s.observed === "string" && (s.machineService === undefined || typeof s.machineService === "string") && (s.lastRefusal === undefined || typeof s.lastRefusal === "string");
    });
}

function validAccountSessions(raw: unknown): boolean {
  if (raw === undefined) return true;
  return Array.isArray(raw) && raw.every(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const session = row as Record<string, unknown>;
    return (session.idpUrl === undefined || typeof session.idpUrl === "string")
      && (session.sub === undefined || typeof session.sub === "string")
      && typeof session.mode === "string"
      && validAccountCloud(session.cloud)
      && (session.reason === undefined || typeof session.reason === "string");
  });
}

function validAccountCloud(raw: unknown): boolean {
  if (raw === undefined) return true;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const cloud = raw as Record<string, unknown>;
  if (typeof cloud.state !== "string") return false;
  if (cloud.state !== "retrying") return true;
  return (cloud.since === undefined || (typeof cloud.since === "string" && Number.isFinite(Date.parse(cloud.since))))
    && (cloud.reason === undefined || typeof cloud.reason === "string")
    && (cloud.notice === undefined || typeof cloud.notice === "string");
}
