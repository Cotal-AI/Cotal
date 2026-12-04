export interface ComputerRegistration {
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

export function accountMachinePutBody(metadata: ComputerRegistration | undefined, intent: { enabled: boolean; expectedRevision: number } | undefined, fitRepair?: (bytesAvailable: number) => object | undefined): string | undefined {
  const original = JSON.stringify(intent ? { enabled: intent.enabled, expectedRevision: intent.expectedRevision } : metadata);
  if (original === undefined || fits(original)) return original;
  const compact = intent ? undefined : compactRegistration(original, fitRepair);
  if (compact !== undefined) return compact;
  throw new Error(`invalid computer registration exceeds ${MAX_BYTES} bytes`);
}

function compactRegistration(original: string, fitRepair: ((bytesAvailable: number) => object | undefined) | undefined): string | undefined {
  const { managerStartFailures, repair, ...base } = JSON.parse(original) as ComputerRegistration;
  if (managerStartFailures) {
    const compact = managerStartFailures.map(({ spaceId, code, action }) => ({ spaceId, code, action }));
    const withReport = { ...base, managerStartFailures: compact };
    const body = registrationWithRepair(withReport, repair, fitRepair);
    if (body !== undefined) return body;
  }
  return registrationWithRepair(base, repair, fitRepair);
}

function registrationWithRepair(metadata: ComputerRegistration, repair: object | undefined, fitRepair: ((bytesAvailable: number) => object | undefined) | undefined): string | undefined {
  const body = JSON.stringify({ ...metadata, repair });
  if (fits(body)) return body;
  if (!fitRepair || !fits(JSON.stringify(metadata))) return;
  // A null placeholder measures the field name and punctuation without guessing their cost.
  const overhead = Buffer.byteLength(JSON.stringify({ ...metadata, repair: null })) - 4;
  const fitted = JSON.stringify({ ...metadata, repair: fitRepair(MAX_BYTES - overhead) });
  if (fits(fitted)) return fitted;
}
