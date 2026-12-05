/**
 * Whether setup keeps going to the Manager start when the sign-in provider cannot be reached right
 * now. The service retries a Manager that fails to start for that reason, so a space this computer
 * already holds as its own can be left to it. A space the account manages needs a write to the
 * provider to turn it on, and nothing retries that write, so it still stops at the check.
 */
export function hostsWhileUnreachable(entry: { mode?: string; catalogOwner?: string; catalogId?: string } | undefined): boolean {
  return entry?.mode === "user" && entry.catalogOwner === undefined && entry.catalogId === undefined;
}
