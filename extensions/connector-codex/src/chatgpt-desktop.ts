import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ConnectorSetupInput } from "@cotal-ai/core";
import { resolveChatgptCodex, supportsChatgptDesktop } from "./setup-binary.js";
import { COTAL_PLUGIN_LIST, installPersonalCodex, MARKETPLACE, PLUGIN } from "./setup.js";

type Unconfirmed = {
  readonly state: "unknown";
  readonly reason: "engine-unavailable" | "profile-unavailable" | "profile-missing" | "listing-timeout" | "listing-failed" | "listing-unrecognized" | "setup-unconfirmed";
};
type ChatgptStatus = Unconfirmed
  | { readonly state: "not-installed" | "not-connected" }
  | { readonly state: "connected"; readonly version: string };
type Target = NonNullable<ReturnType<typeof resolveChatgptCodex>> & { readonly profile: string };
type HostProfile = { readonly profile: string };

const unknown = (reason: Unconfirmed["reason"]): Unconfirmed => ({ state: "unknown", reason });

function resolveTarget(context?: HostProfile): Target | Unconfirmed | { readonly state: "not-installed" } {
  const profile = context?.profile;
  if (typeof profile !== "string" || !isAbsolute(profile)) return unknown("profile-unavailable");

  let engine: ReturnType<typeof resolveChatgptCodex>;
  try { engine = resolveChatgptCodex(); }
  catch { return unknown("engine-unavailable"); }
  if (!engine) return { state: "not-installed" };

  try {
    const entry = statSync(profile, { throwIfNoEntry: false });
    if (!entry) return unknown("profile-missing");
    if (!entry.isDirectory()) return unknown("profile-unavailable");
    accessSync(profile, constants.R_OK | constants.X_OK);
    return { ...engine, profile };
  } catch { return unknown("profile-unavailable"); }
}

function parseListing(text: string): ChatgptStatus {
  const marketplace = `Marketplace \`${MARKETPLACE}\``;
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length === 1 && lines[0] === `No plugins found in marketplace \`${MARKETPLACE}\`.`) return { state: "not-connected" };
  const header = /^(PLUGIN {2,})(STATUS {2,})(VERSION {2,})SOURCE$/.exec(lines[3] ?? "");
  if (lines[0] !== marketplace || !lines[1]?.startsWith("/") || lines[2] !== "" || !header) return unknown("listing-unrecognized");
  const statusAt = header[1]!.length;
  const versionAt = statusAt + header[2]!.length;
  const sourceAt = versionAt + header[3]!.length;

  let result: ChatgptStatus = { state: "not-connected" };
  let cotalSeen = false;
  for (const line of lines.slice(4)) {
    const plugin = line.slice(0, statusAt - 2).trimEnd();
    const state = line.slice(statusAt, versionAt - 2).trimEnd();
    const version = line.slice(versionAt, sourceAt - 2).trimEnd();
    if (line.length <= sourceAt || !plugin.endsWith(`@${MARKETPLACE}`) ||
        !["not installed", "installed, disabled", "installed, enabled"].includes(state)) return unknown("listing-unrecognized");
    if (plugin !== `${PLUGIN}@${MARKETPLACE}`) continue;
    if (cotalSeen) return unknown("listing-unrecognized");
    cotalSeen = true;
    if (state === "not installed" && !version) continue;
    if (!version || !/^[\da-z][\da-z.+-]{0,127}$/i.test(version)) return unknown("listing-unrecognized");
    if (state === "installed, enabled") result = { state: "connected", version };
    else if (state !== "installed, disabled") return unknown("listing-unrecognized");
  }
  return result;
}

function readStatus(target: Target): Promise<ChatgptStatus> {
  return new Promise((resolve) => {
    execFile(target.path, COTAL_PLUGIN_LIST, {
      cwd: target.profile, env: { ...process.env, CODEX_HOME: target.profile },
      timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, windowsHide: true,
    }, (error, stdout) => {
      resolve(error ? unknown(error.killed ? "listing-timeout" : "listing-failed") : parseListing(stdout));
    });
  });
}

async function status(context?: HostProfile): Promise<ChatgptStatus> {
  const target = resolveTarget(context);
  return "state" in target ? target : readStatus(target);
}

async function connect(input: ConnectorSetupInput, context?: HostProfile): Promise<ChatgptStatus> {
  const target = resolveTarget(context);
  if ("state" in target) return target;
  const before = await readStatus(target);
  if (before.state !== "not-connected") return before;

  let verified: ChatgptStatus = unknown("setup-unconfirmed");
  try {
    const version = await installPersonalCodex(input, target, async () => {
      verified = await readStatus(target);
      return verified.state === "connected" ? verified.version : undefined;
    });
    return { state: "connected", version };
  } catch {
    return verified.state === "unknown" ? verified : unknown("setup-unconfirmed");
  }
}

/** Local personal integration, separate from managed Codex. Supply the GUI profile only from the
 * trusted local host, never a renderer or broker payload. Map unknown reason codes to host copy.
 * Run Connect as a background operation: up to two 5 s listings, a 5 min setup lock wait and
 * three 60 s setup commands, plus local file work. Only a verified enabled plugin is connected. */
export const chatgptDesktop = supportsChatgptDesktop ? { id: "chatgpt-desktop", status, connect } as const : undefined;
