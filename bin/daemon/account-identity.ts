import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { claimIdentityRecord, readLocalRecordSource } from "@cotal-ai/workspace";

interface ComputerIdentity { v: 1; kind: "cotal-account-computer"; machineId: string }

/** The folder that keeps one signed-in account's records for this computer. */
export function accountRecordDir(home: string, account: { issuer: string; sub: string }): string {
  return join(home, "daemon", "accounts", createHash("sha256").update(JSON.stringify([account.issuer, account.sub])).digest("hex"));
}

/** Claim the computer identity before sending any account request, including after a crash. */
export function accountComputerId(home: string, account: { issuer: string; sub: string }): string {
  return claimIdentityRecord(join(accountRecordDir(home, account), "computer.json"), "account computer identity", parseComputerIdentity,
    (): ComputerIdentity => ({ v: 1, kind: "cotal-account-computer", machineId: randomUUID() })).machineId;
}

export function readAccountComputerId(home: string, account: { issuer: string; sub: string }): string | undefined {
  const raw = readLocalRecordSource(join(accountRecordDir(home, account), "computer.json"), 4096, true);
  if (raw === undefined) return undefined;
  const identity = parseComputerIdentity(JSON.parse(raw.toString("utf8")));
  if (!identity) throw new Error("invalid account computer identity");
  return identity.machineId;
}

function parseComputerIdentity(raw: unknown): ComputerIdentity | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).sort().join(",") !== "kind,machineId,v" || value.v !== 1 || value.kind !== "cotal-account-computer" || typeof value.machineId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.machineId)) return undefined;
  return value as unknown as ComputerIdentity;
}
