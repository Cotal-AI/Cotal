/** Update and removal of agent apps. Each maker file proves how an app was installed and which
 *  release channel it follows before it offers either one, and repeats that proof right before it
 *  changes anything. Doubt of any kind means no action and an update state of "unknown". */
import type { HarnessInstall } from "@cotal-ai/core";
import type { AgentAppUpdate } from "../desktop-agent-apps.js";
import { claudeNative } from "./claude-native.js";
import { codexStandalone } from "./codex-standalone.js";

export type MaintenanceOp = "update" | "remove";

/** The app as its connector declares it. The host fills it from the checked declaration. */
export interface MaintenanceApp {
  readonly name: string;
  readonly pkg: string;
  readonly requires: readonly string[];
  readonly install?: HarnessInstall;
  /** The connector is Cotal's own, from the official package for that name. */
  readonly official: boolean;
}

/** What the host gives a maker file. Everything here comes from the verified daemon target. */
export interface MaintenanceContext {
  readonly platform: "darwin" | "linux" | "win32";
  /** The account's home folder. */
  readonly home: string;
  /** The verified daemon target's private state folder, where install records are kept. */
  readonly stateDir: string;
  /** The account's verified PATH. */
  readonly path: string;
  readonly signal: AbortSignal;
  /** Run an exact absolute executable, with no PATH lookup and no shell. Stdout is bounded and is
   *  never forwarded. */
  run(file: string, args: readonly string[], opts: { timeoutMs: number; capture?: boolean }): Promise<{ code: number | null; timedOut: boolean; stdout: string }>;
  /** One https read of an address a maker file names, bounded in size and time. Undefined on any
   *  failure. */
  fetchText(url: string, opts: { maxBytes: number; timeoutMs: number }): Promise<string | undefined>;
  stage?(stage: "checking" | "downloading" | "applying" | "verifying"): void;
  /** How many agents run this app right now. Undefined when that cannot be known, and then
   *  nothing is removed. */
  runningAgents?(app: string): Promise<number | undefined>;
  /** Run the maker's declared installer for this system again, as the install does: no terminal,
   *  bounded in time, output never forwarded. Absent where the host cannot, and then no maker
   *  whose update is its installer offers Update. */
  runMakerInstaller?(app: MaintenanceApp): Promise<{ code: number | null; timedOut: boolean }>;
}

export interface MaintenanceProbe {
  readonly update: AgentAppUpdate;
  readonly actions: readonly MaintenanceOp[];
}

export type MaintenanceCode = "unsupported" | "conflict" | "busy" | "failed";
export type MaintenanceOutcome =
  | { readonly state: "succeeded"; readonly version?: string }
  | { readonly state: "refused" | "failed" | "unknown"; readonly code: MaintenanceCode };

/** One maker's way of proving, updating and removing its own installation. */
export interface MakerMaintenance {
  probe(app: MaintenanceApp, ctx: MaintenanceContext): Promise<MaintenanceProbe>;
  update(app: MaintenanceApp, ctx: MaintenanceContext, confirmed?: string): Promise<MaintenanceOutcome>;
  remove(app: MaintenanceApp, ctx: MaintenanceContext): Promise<MaintenanceOutcome>;
  record(app: MaintenanceApp, ctx: MaintenanceContext): Promise<void>;
}

const UNKNOWN: MaintenanceProbe = Object.freeze({ update: Object.freeze({ state: "unknown" as const }), actions: Object.freeze([]) });

/** The maker file for an official connector. Third-party declarations get none. */
function maker(app: MaintenanceApp): MakerMaintenance | undefined {
  if (!app.official) return undefined;
  if (app.name === "claude") return claudeNative;
  if (app.name === "codex") return codexStandalone;
  return undefined;
}

/** Where an app stands for updates, and which of update and remove this computer can offer. Never
 *  throws: any doubt answers unknown with no actions. */
export async function probeMaintenance(app: MaintenanceApp, ctx: MaintenanceContext): Promise<MaintenanceProbe> {
  const adapter = maker(app);
  if (!adapter || ctx.signal.aborted) return UNKNOWN;
  try { return await adapter.probe(app, ctx); } catch { return UNKNOWN; }
}

/** Update or remove one app. The host calls it under the app mutation lock after it verified the
 *  daemon owner. The maker file proves the installation again before it changes anything.
 *  `confirmedVersion` is the version the person saw offered. When the channel offers another one by
 *  the time the update runs, the update is refused so the person can confirm again. The maker's
 *  own update installs its channel's newest release, so the outcome names the version it verified. */
export async function runMaintenance(app: MaintenanceApp, op: MaintenanceOp, ctx: MaintenanceContext, confirmedVersion?: string): Promise<MaintenanceOutcome> {
  const adapter = maker(app);
  if (!adapter) return { state: "refused", code: "unsupported" };
  if (ctx.signal.aborted) return { state: "refused", code: "conflict" };
  try {
    return op === "update" ? await adapter.update(app, ctx, confirmedVersion) : await adapter.remove(app, ctx);
  } catch {
    // A step may have written before it failed. Never claim nothing changed.
    return { state: "unknown", code: "failed" };
  }
}

/** Remember that Cotal installed this app, so removal can later prove what it owns. The host calls
 *  it after a verified install. A failure here only leaves Remove unavailable. */
export async function recordInstalled(app: MaintenanceApp, ctx: MaintenanceContext): Promise<void> {
  const adapter = maker(app);
  if (!adapter) return;
  try { await adapter.record(app, ctx); } catch { /* Remove stays unavailable */ }
}
