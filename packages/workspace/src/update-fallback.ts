/** The fact that a release did not start here and the installation went back to the version it replaced.
 *  The built-ins bootstrap writes it into update-attempt.json when it leaves the release; every later
 *  writer of that file keeps it until a release at least as new as the failed one has been installed. */
export interface UpdateFallback {
  readonly version: string;
  readonly to?: string;
  readonly reason: string;
  readonly at: string;
}

export function readUpdateFallback(value: unknown): UpdateFallback | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.version !== "string" || typeof row.reason !== "string" || typeof row.at !== "string") return undefined;
  if (row.to !== undefined && typeof row.to !== "string") return undefined;
  return { version: row.version, ...(row.to === undefined ? {} : { to: row.to }), reason: row.reason, at: row.at };
}

function numeric(version: string): number[] | undefined {
  const parts = version.split(".").map(Number);
  return parts.length === 3 && parts.every(Number.isInteger) ? parts : undefined;
}

/** Whether `installed` is at least as new as the release that did not start. An unreadable version keeps the fact. */
export function supersedesFallback(installed: string, fallback: UpdateFallback): boolean {
  const a = numeric(installed), b = numeric(fallback.version);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}
