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

/** Fit the reports to the host's UTF-8 limit. Only the caller can shorten its repair report. */
export function computerRegistrationBody(metadata: ComputerRegistrationMetadata | undefined, fitRepair?: (bytesAvailable: number) => object | undefined): string | undefined {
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

  if (fitRepair && withoutReport.repair) {
    const { repair: _repair, ...base } = withoutReport;
    const body = JSON.stringify(base);
    if (fits(body)) {
      const emptyRepair = JSON.stringify({ ...base, repair: null });
      const overhead = Buffer.byteLength(emptyRepair) - "null".length;
      const repair = fitRepair(MAX_BYTES - overhead);
      if (repair === undefined) return body;
      const fitted = JSON.stringify({ ...base, repair });
      if (fits(fitted)) return fitted;
    }
  }
  throw new Error(`invalid computer registration exceeds ${MAX_BYTES} bytes`);
}
