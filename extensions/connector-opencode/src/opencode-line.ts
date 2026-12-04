/** Parses `opencode --version` output into the major protocol line: 1 (opencode-ai) or 2
 *  (@opencode/cli). Pure so both launch.ts (the launcher) and extension.ts (the model catalog) can
 *  detect the line from the same rule with no fallback for anything else. */
export function opencodeLine(raw: string, bin: string): 1 | 2 {
  const m = raw.match(/(?:^|v)(\d+)\.\d+/);
  const major = m ? Number(m[1]) : NaN;
  if (major === 1 || major === 2) return major;
  throw new Error(
    `opencode connector: unsupported OpenCode version "${raw}" from ${bin}; this connector supports the 1.x (opencode-ai) and 2.x (@opencode/cli) lines. ` +
      `Install a supported OpenCode in place of ${bin}, for example with \`npm install -g opencode-ai\`, then try again`,
  );
}

const QUALIFIED_VERSION = /^(?:opencode\s+)?v?(2\.0\.20|2\.4\.3)$/i;

export const qualifiedOpenCode2Version = (version: string | undefined): string | undefined =>
  QUALIFIED_VERSION.exec(version?.trim() ?? "")?.[1];

/** OpenCode introduced experimental.location_idle_timeout in 2.1.2. */
export function supportsLocationIdleTimeout(version: string): boolean {
  const match = /^(?:opencode\s+)?v?2\.(\d+)\.(\d+)\b/i.exec(version);
  if (!match) return false;
  const minor = Number(match[1]);
  return minor > 1 || (minor === 1 && Number(match[2]) >= 2);
}
