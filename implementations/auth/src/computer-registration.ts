export interface ComputerRegistrationMetadata {
  name: string;
  platform: "linux" | "darwin" | "win32";
  daemonVersion: string;
  managers: readonly { spaceId: string; instanceId: string }[];
  managerStartFailures?: readonly { spaceId: string; code: string; message?: string; action: "repair" | "sign-in" | "none" }[];
  vitals?: {
    sampledAt: string;
    cpu: { logicalCount: number; utilisationPercent: number; intervalMs: number; load1?: number; load5?: number; load15?: number };
    memory: { totalBytes: number; availableBytes: number };
    filesystems: Array<{ mount: string; totalBytes: number; freeBytes: number }>;
    uptimeSeconds: number;
  };
  capabilities?: readonly string[];
  repair?: object;
}

const MAX_BYTES = 16_384;
const fits = (body: string) => Buffer.byteLength(body) <= MAX_BYTES;

function compactRepair(base: object, repair: object): string | undefined {
  const { steps, ...ack } = repair as { state?: unknown; steps?: unknown };
  if (!Array.isArray(steps)) return undefined;
  const kept: object[] = [];
  const registration = { ...base, repair: { ...ack, trimmed: true, steps: kept } };
  let bytes = Buffer.byteLength(JSON.stringify(registration));
  if (bytes > MAX_BYTES) return undefined;
  // The byte count starts with `[]`; append each encoded step and its separator.
  const rows: unknown[] = steps;
  for (const step of rows) {
    if (!step || typeof step !== "object" || Array.isArray(step)) break;
    const { change: _change, ...row } = step as { change?: unknown };
    const rowBytes = Buffer.byteLength(JSON.stringify(row)) + (kept.length ? 1 : 0);
    if (bytes + rowBytes > MAX_BYTES) break;
    kept.push(row);
    bytes += rowBytes;
  }
  // An empty failed ack would tell the host that nothing ran.
  if (!kept.length && ack.state === "failed") return undefined;
  return JSON.stringify(registration);
}

/** Fit optional reports to the host's UTF-8 limit without changing the saved repair answer. */
export function computerRegistrationBody(metadata: ComputerRegistrationMetadata | undefined): string | undefined {
  const original = JSON.stringify(metadata);
  if (original === undefined || fits(original)) return original;

  const { managerStartFailures, ...withoutReport } = JSON.parse(original) as ComputerRegistrationMetadata;
  if (managerStartFailures) {
    const compact = managerStartFailures.map(({ spaceId, code, action }) => ({ spaceId, code, action }));
    const body = JSON.stringify({ ...withoutReport, managerStartFailures: compact });
    if (fits(body)) return body;
    const bodyWithoutReport = JSON.stringify(withoutReport);
    if (fits(bodyWithoutReport)) return bodyWithoutReport;
  }

  const { repair, ...base } = withoutReport;
  if (repair) {
    const body = JSON.stringify(base);
    if (fits(body)) return compactRepair(base, repair) ?? body;
  }
  throw new Error(`invalid computer registration exceeds ${MAX_BYTES} bytes`);
}
