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

const QUALIFIED_VERSIONS = ["2.4.3", "2.5.1"];
const VERSION = /^(?:opencode\s+)?v?(\d{1,5}\.\d{1,5}\.\d{1,5}(?:[-+][\w.+-]{1,48})?)$/i;

export function qualifiedOpenCode2Version(version: string | undefined): string | undefined {
  const reported = VERSION.exec(version?.trim() ?? "")?.[1];
  return reported && QUALIFIED_VERSIONS.includes(reported) ? reported : undefined;
}

/** Shared headless qualification does not qualify the private seat's native controls. */
export function qualifiedSharedOpenCode2Version(version: string | undefined): string | undefined {
  const reported = VERSION.exec(version?.trim() ?? "")?.[1];
  return reported === "2.6.7" ? reported : qualifiedOpenCode2Version(version);
}

export function unqualifiedOpenCode2(version: string | undefined): string {
  const reported = VERSION.exec(version?.trim() ?? "")?.[1];
  return `OpenCode ${reported ?? "version unknown"} is unsupported here; use ${QUALIFIED_VERSIONS.join(" or ")}.`;
}

/** OpenCode introduced experimental.location_idle_timeout in 2.1.2. */
export function supportsLocationIdleTimeout(version: string): boolean {
  const match = /^(?:opencode\s+)?v?2\.(\d+)\.(\d+)\b/i.exec(version);
  if (!match) return false;
  const minor = Number(match[1]);
  return minor > 1 || (minor === 1 && Number(match[2]) >= 2);
}
