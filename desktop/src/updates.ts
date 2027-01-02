export interface ReleaseCheck {
  version?: string;
  failure?: string;
  checkedAt: number;
}

/** What the background service knows about updates, for a copy of the app that can't update itself. */
export interface UpdateStatus {
  channel?: "desktop" | "npm";
  current: string;
  latest?: string;
  lastCheck?: string;
  lastResult: string;
  checkFailed?: true;
  windowsPause?: { version?: string };
  installResult?: { kind: "retry" | "stopped" | "setup-incomplete"; version: string };
  automatic: boolean;
  notify?: boolean;
}

export function serviceUpdates(status: Record<string, unknown> | undefined): UpdateStatus | undefined {
  const update = status?.update;
  return update && typeof update === "object" && typeof (update as UpdateStatus).current === "string" && typeof (update as UpdateStatus).lastResult === "string" ? update as UpdateStatus : undefined;
}

/** An npm service can be paused independently of the app's own automatic-update preference. */
export function windowsPauseSummary(status: UpdateStatus | undefined): string | undefined {
  if (!status || status.channel === "desktop") return;
  // An older service ends the pause only when the computer starts again.
  const older = status.lastResult === "The last automatic update was interrupted. Restart the computer or run `cotal update` to clear it.";
  if (!status.windowsPause && !older) return;
  const version = status.windowsPause?.version;
  const interrupted = typeof version === "string" && versionPattern.test(version)
    ? `The automatic update to ${version} was interrupted.` : "The last automatic update was interrupted.";
  return `${interrupted} Automatic updates for the background service are paused${older ? ". Restart the computer to resume them." : " for now and go on by themselves."}`;
}

/** The newest version there is an installer for, by the app's own look. The background service hears of a version before its installer is out,
 *  so what it found counts only on Linux, where the later of the two does. */
export function newestKnown(release: ReleaseCheck | undefined, update: UpdateStatus | undefined, platform: string): { release?: ReleaseCheck; version?: string } {
  const linux = platform === "linux", own = release && !(linux && release.checkedAt < Date.parse(update?.lastCheck ?? "")) ? release : undefined, version = own?.version ?? (linux ? update?.latest : undefined);
  return { ...(own ? { release: own } : {}), ...(version ? { version } : {}) };
}

/** What the background service's own install led to. An older one only says it in words. */
export function serviceInstall(status: UpdateStatus | undefined): UpdateStatus["installResult"] {
  const install = status?.installResult;
  if (install && versionPattern.test(install.version) && ["retry", "stopped", "setup-incomplete"].includes(install.kind)) return install;
  const version = status?.lastResult.match(/^version (\d+\.\d+\.\d+) failed twice; waiting for a newer version or manual update$/)?.[1];
  if (version && newerVersion(version, status!.current) && (!status!.latest || status!.latest === version)) return { kind: "stopped", version };
  const installed = status?.lastResult.match(/^automatic updates paused: installed (\d+\.\d+\.\d+); reconcile failed:/)?.[1];
  if (installed && installed === status?.current) return { kind: "setup-incomplete", version: installed };
  if (status?.lastResult.startsWith("Windows automatic update refused:") && status.lastResult.endsWith("; retrying automatically") && status.latest && newerVersion(status.latest, status.current)) {
    return { kind: "retry", version: status.latest };
  }
  return undefined;
}

export function serviceUpdateSummary(status: UpdateStatus, current: string): string {
  const install = serviceInstall(status);
  if (install?.kind === "setup-incomplete") return `Cotal ${install.version} is installed, but setup didn't finish.`;
  if (install?.kind === "stopped") return `Cotal couldn't install version ${install.version} automatically and won't try this version again. Open the release page to install it yourself.`;
  if (install?.kind === "retry") return `Cotal couldn't install version ${install.version} automatically. It will try again.`;
  if (newerVersion(status.latest, current)) return `Version ${status.latest} is available.`;
  // An older service only has the text a failed npm read leaves behind.
  if (status.checkFailed || ["registry latest unavailable", "registry check unavailable", "check failed"].includes(status.lastResult)) return "The update check failed. Try again.";
  return status.lastCheck ? "You are up to date." : "Updates have not been checked yet.";
}

export function lastChecked(value: string | undefined, now = new Date()): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "Not checked yet";
  const date = new Date(value);
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(date);
  return date.toDateString() === now.toDateString() ? `Last checked today at ${time}` : `Last checked ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date)} at ${time}`;
}

const repository = "https://github.com/Cotal-AI/Cotal";
export const latestReleaseUrl = `${repository}/releases/latest`;
const versionPattern = /^\d+\.\d+\.\d+$/;

export function newerVersion(latest: string | undefined, current: string): boolean {
  if (!latest || !versionPattern.test(latest) || !versionPattern.test(current)) return false;
  const a = latest.split(".").map(Number), b = current.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function releaseUrl(version: string): string {
  if (!versionPattern.test(version)) throw new Error("The release version is unsupported.");
  return `${repository}/releases/tag/v${version}`;
}

/** Asset names match the desktop release workflow. Availability still requires release evidence.
 *  On Linux the package format comes from the marker its own package carries, read once at startup; when there
 *  is no marker, no file is guessed and the release page is offered instead. */
export function installerName(version: string, platform: string, arch: string, linuxPackage?: "deb" | "rpm"): string | undefined {
  releaseUrl(version);
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) return `Cotal_${version}_${arch === "arm64" ? "aarch64" : "x64"}.dmg`;
  if (platform === "win32" && arch === "x64") return `Cotal_${version}_x64-setup.exe`;
  if (platform === "linux" && arch === "x64" && linuxPackage === "deb") return `Cotal_${version}_amd64.deb`;
  if (platform === "linux" && arch === "x64" && linuxPackage === "rpm") return `Cotal-${version}-1.x86_64.rpm`;
  return undefined;
}

export function installerLink(version: string, platform: string, arch: string, assets: readonly { name: string; url: string }[], linuxPackage?: "deb" | "rpm"): { url: string; label: string; available: boolean } {
  const page = releaseUrl(version);
  const name = installerName(version, platform, arch, linuxPackage);
  const asset = assets.find(item => item.name === name && item.url === `${repository}/releases/download/v${version}/${name}`);
  return asset ? { url: asset.url, label: "Download update", available: true } : { url: page, label: "Open release page", available: false };
}

/** A check failure is shown beside Check now, even when a known installer is still available. */
export function releaseUpdateRow(release: ReleaseCheck, current: string, offered: string | undefined): { summary: string; lastCheck: string } {
  return {
    summary: newerVersion(offered, current) ? `Version ${offered} is available.` : release.failure ? "The update check failed." : "You are up to date.",
    lastCheck: release.failure ?? lastChecked(new Date(release.checkedAt).toISOString()),
  };
}
