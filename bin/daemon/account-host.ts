/** Two values in this computer's report to an account. They let the account show Cotal installations that run on one machine under one heading. They decide nothing. */

import { createHmac } from "node:crypto";
import { bootIdentity, osMachineId, type OsMachineId } from "@cotal-ai/workspace";

export interface AccountHost { machine: string; boot: string }

/** `machine` stays the same for this machine and this account. `boot` is new after each start of the system, which tells a machine from a copy of its disk. Both are hashes with the
 *  system's machine ID as their key, so the ID itself stays here, and another account gets values that can't be matched with these. */
export function accountHost(account: { issuer: string; sub: string }, read: { machine(): OsMachineId; boot(): string | undefined } = { machine: osMachineId, boot: bootIdentity }): AccountHost | undefined {
  try {
    const id = read.machine(), boot = read.boot();
    if (boot === undefined || (id.platform === "win32" && !id.source)) return undefined;
    // As JSON, no two accounts give the same text.
    const value = (use: string, ...more: string[]) => createHmac("sha256", id.bytes).update(JSON.stringify([use, account.issuer, account.sub, ...more])).digest("hex");
    return { machine: value("cotal account machine v1"), boot: value("cotal account boot v1", boot) };
  } catch { return undefined; }
}
