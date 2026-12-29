import { lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EpEnvelopeError, RUN_DRIVER_CURRENT_GRANT_COMMANDS, STANDING_RENEWABLE_TTL_SEC, assertLifecycleToken, isDerivedOwner, isIssuedCaller, mkSecretDir, readCancellationAdmission, runDriverCaller, writeSecretFileAtomic,
  type EpCaller, type ParsedEpRequest, type RunAdmission, type RunDriverGrantDecision } from "@cotal-ai/core";
import { ledgerRowFilename, withCurrentGrantLock } from "./ledger.js";

type RunCallerBinding = EpCaller & { space: string; runId: string; instanceId: string };
type RunCallerState = { exp: number; placement?: string } | { revokedUntil: number };
type RunCallerRecord = RunCallerBinding & RunCallerState;
const commands: ReadonlySet<string> = new Set(RUN_DRIVER_CURRENT_GRANT_COMMANDS);
const recordKeys = new Set(["actor,exp,instanceId,owner,runId,space,uid", "actor,exp,instanceId,owner,placement,runId,space,uid",
  "actor,instanceId,owner,revokedUntil,runId,space,uid"]);

function parseRecord(raw: RunCallerRecord): RunCallerRecord {
  if (raw === null || typeof raw !== "object" || !recordKeys.has(Object.keys(raw).sort().join(",")) ||
      !isDerivedOwner(raw.owner) || typeof raw.actor !== "string" || typeof raw.uid !== "string" ||
      typeof raw.runId !== "string" || typeof raw.space !== "string")
    throw new Error("unreadable workflow caller record");
  const end = "revokedUntil" in raw ? raw.revokedUntil : raw.exp;
  if (!Number.isSafeInteger(end) || end <= 0) throw new Error("unreadable workflow caller record expiry");
  assertLifecycleToken(raw.instanceId);
  if ("placement" in raw) {
    if (typeof raw.placement !== "string") throw new Error("unreadable workflow caller placement");
    assertLifecycleToken(raw.placement);
  }
  return raw;
}

function recordFile(caller: EpCaller): string {
  return `${assertLifecycleToken(caller.uid)}.${ledgerRowFilename(caller.owner, caller.actor)}`;
}

/** Called under the grant lock, after finding no saved actor row. */
export function readRunCallerRecord(dir: string, space: string, instanceId: string, request: ParsedEpRequest): RunDriverGrantDecision | undefined {
  const { caller, command, route, target } = request;
  if (!commands.has(command) || isIssuedCaller(caller) || route === "all") return;
  const root = join(dir, "run-callers");
  const directory = lstatSync(root, { throwIfNoEntry: false });
  if (!directory) return;
  if (!directory.isDirectory()) throw new Error("workflow caller records directory is unreadable");
  const path = join(root, recordFile(caller));
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile()) throw new Error("workflow caller record is not a regular file");
  const record = parseRecord(JSON.parse(readFileSync(path, "utf8")));
  if (record.space !== space || record.owner !== caller.owner || record.actor !== caller.actor || record.uid !== caller.uid ||
      "revokedUntil" in record || record.exp <= Math.floor(Date.now() / 1000)) return;
  if (command === "resolve-cwd") {
    if (target !== null || route !== "inst" || record.placement !== instanceId) return;
  } else if (command === "spawn") {
    if (target !== null || record.instanceId !== instanceId || (route === "inst" && record.placement !== instanceId)) return;
  } else if (command === "inspect") {
    if (route !== "one" || target !== null) return;
  } else if (target?.mode !== "owner" || target.tOwner !== caller.owner ||
      (route === "inst" && (command !== "turn" || record.placement !== instanceId))) return;
  const derived = runDriverCaller(record.runId, record.owner);
  if (derived.actor === caller.actor && derived.uid === caller.uid)
    return { decision: "outside-managed-scope", authority: "run-driver" };
}

/** Auth alone records issuance and revocation. */
async function saveRunCaller(dir: string, admission: RunAdmission, state: RunCallerState): Promise<void> {
  const { space, runId, instanceId, caller: starter } = admission;
  if (!isDerivedOwner(starter.owner)) return;
  const caller = runDriverCaller(runId, starter.owner);
  const root = join(dir, "run-callers");
  await withCurrentGrantLock(dir, () => {
    const directory = lstatSync(root, { throwIfNoEntry: false });
    if (directory && !directory.isDirectory()) throw new Error("workflow caller records directory is unreadable");
    mkSecretDir(root);
    const now = Math.floor(Date.now() / 1000);
    const path = join(root, recordFile(caller));
    const record = parseRecord({ ...caller, space, runId, instanceId, ...state });
    if ("exp" in record && record.exp <= now) throw new Error("the workflow caller credential has already expired");
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const currentPath = join(root, entry.name);
      let existing: RunCallerRecord;
      try { existing = parseRecord(JSON.parse(readFileSync(currentPath, "utf8"))); }
      catch (error) { if (currentPath === path) throw error; else continue; }
      const end = "revokedUntil" in existing ? existing.revokedUntil : existing.exp;
      if (end <= now) rmSync(currentPath);
      else if (currentPath === path && existing.space === space && existing.runId === runId) {
        if ("revokedUntil" in existing) {
          if ("revokedUntil" in record) return;
          throw new EpEnvelopeError("permission-denied", `run ${runId} is revoked`, undefined, "not-executed");
        }
      }
    }
    writeSecretFileAtomic(path, JSON.stringify(record));
  });
}

export function hostedRunCallerAuthority(dir: string, space: string, jsm: Parameters<typeof readCancellationAdmission>[0]) {
  const readRunCredentialAdmission = async (runId: string, instanceId: string, owner: string): Promise<RunAdmission> => {
    const { admission, revoked } = await readCancellationAdmission(jsm, space, "manager", runId);
    if (revoked || admission.instanceId !== instanceId || (isDerivedOwner(admission.caller.owner) && admission.caller.owner !== owner))
      throw new EpEnvelopeError("permission-denied", `run ${runId} is revoked or was admitted to another Manager or owner`, undefined, "not-executed");
    // A missing starter row can mean a normal retirement. Only the run's explicit revocation ends issuance here.
    return admission;
  };
  return {
    readRunCredentialAdmission,
    recordRunCaller: async (admission: RunAdmission, exp: number, placement?: string) => {
      const current = await readRunCredentialAdmission(admission.runId, admission.instanceId, admission.caller.owner);
      try { await saveRunCaller(dir, current, { exp, ...(placement ? { placement } : {}) }); }
      catch (error) {
        if (error instanceof EpEnvelopeError) throw error;
        throw new EpEnvelopeError("unavailable", "the workflow caller record could not be saved", undefined, "not-executed");
      }
    },
    revokeRunCaller: (admission: RunAdmission) => {
      // The short-lived denial prevents an in-flight mint that read the broker before cancellation
      // from restoring the record after cancellation. The broker marker governs all later mints.
      return saveRunCaller(dir, admission, { revokedUntil: Math.floor(Date.now() / 1000) + STANDING_RENEWABLE_TTL_SEC });
    },
  };
}
