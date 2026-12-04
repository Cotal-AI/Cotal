/** `cotal browser-use serve`: register the Browser Use endpoint and serve it until SIGINT/SIGTERM. */
import { resolveAuthProvider, type ParsedArgs, type SpaceAuth } from "@cotal-ai/core";
import {
  CommandFailure, getSpaceAuth, hasUserAuthState, recordOperationSpace, resolveMeshTarget, userAuthStateDir,
  workspaceSecretStore, type MeshTarget,
} from "@cotal-ai/workspace";
import { BrowserUseApi, readKeyFile } from "./api.js";
import { openCustody, type HeldCustody } from "./custody.js";
import { BrowserUseSessions, type SessionLimits } from "./sessions.js";
import { assertBrowserUseEndpointName, registerBrowserUseEndpoint, renewalDelayMs, runBrowserUseEndpoint, type BrowserUseRegistration } from "./serve.js";
import { serveBrowserUseUserAuth } from "./user-auth-serve.js";

export const USAGE = "cotal browser-use serve --key-file <path> --endpoint <reverse-dns-name> [--lease <s>] [--max-sessions <n>] [--max-run-cost <usd>] [--model <id>] [--release-start <id>] [--space <s>] [--server <url>]";
export const SERVE_FLAGS = ["key-file", "endpoint", "lease", "max-sessions", "max-run-cost", "model", "release-start", "space", "server"] as const;

interface ServeOptions {
  keyFile: string;
  endpoint: string;
  /** The CLI always caps sessions and run cost, with explicit defaults. */
  limits: SessionLimits & { readonly maxSessions: number; readonly maxRunCostUsd: number };
  releaseStart?: string;
  space?: string;
  server?: string;
}

const usage = (message: string) => new CommandFailure("refused", "USAGE_INVALID", message, { remedy: USAGE, selfContained: true });

function positive(raw: unknown, flag: string, fallback: number, integer: boolean): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (typeof raw !== "string" || !/^[0-9]+(\.[0-9]+)?$/.test(raw) || !(value > 0) || (integer && !Number.isSafeInteger(value)))
    throw usage(`--${flag} must be a positive ${integer ? "whole number" : "number"}`);
  return value;
}

/** Pure grammar preflight: no key is read and nothing connects. */
export function serveOptions(args: ParsedArgs): ServeOptions {
  const v = args.values;
  if (args.positionals.length !== 1 || args.positionals[0] !== "serve") throw usage("choose the serve operation: cotal browser-use serve");
  if (typeof v["key-file"] !== "string" || !v["key-file"] || /[\u0000-\u001f\u007f]/u.test(v["key-file"])) throw usage("choose --key-file with the path of a private file holding the Browser Use API key");
  try { if (typeof v.endpoint !== "string") throw new Error(); assertBrowserUseEndpointName(v.endpoint); }
  catch { throw usage("choose --endpoint with a full reverse-DNS endpoint name in a namespace you own"); }
  if (v.model !== undefined && (typeof v.model !== "string" || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(v.model))) throw usage("--model must be one Browser Use model id, such as bu-fast");
  if (v["release-start"] !== undefined && (typeof v["release-start"] !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v["release-start"])))
    throw usage("--release-start takes the run start id the server logged");
  return {
    keyFile: v["key-file"], endpoint: v.endpoint,
    limits: {
      leaseMs: positive(v.lease, "lease", 180, false) * 1000,
      maxSessions: positive(v["max-sessions"], "max-sessions", 2, true),
      maxRunCostUsd: positive(v["max-run-cost"], "max-run-cost", 1, false),
      ...(typeof v.model === "string" ? { model: v.model } : {}),
    },
    ...(typeof v["release-start"] === "string" ? { releaseStart: v["release-start"] } : {}),
    ...(typeof v.space === "string" ? { space: v.space } : {}),
    ...(typeof v.server === "string" ? { server: v.server } : {}),
  };
}

export async function browserUse(args: ParsedArgs): Promise<void> {
  const opts = serveOptions(args);
  const api = new BrowserUseApi(readKeyFile(opts.keyFile));
  const target = resolveMeshTarget(process.cwd(), { space: opts.space, server: opts.server, readOnly: true });
  recordOperationSpace(target.space);
  const userAuth = target.mode === "user" || hasUserAuthState(target.root, target.space, { readOnly: true });
  const auth = userAuth ? undefined : await staticAuthority(target);
  // A key Browser Use refuses never becomes an advertised endpoint.
  try { await api.activeBrowserCount(); }
  catch (e) { throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `Browser Use did not accept the key: ${(e as Error).message}; nothing was registered`); }
  const dir = userAuthStateDir(target.root, target.space, { readOnly: true });
  const custody = openCustody(dir, opts.endpoint);
  try {
    if (opts.releaseStart) releaseStart(custody, opts.releaseStart);
    const sessions = new BrowserUseSessions(api, opts.limits, { store: custody });
    if (!auth) return await serveUserAuth(target, opts.endpoint, dir, sessions);
    await serveStatic(target, auth, opts, sessions);
  } finally { custody.release(); }
}

/** Serve until Ctrl-C or SIGTERM, then stop every browser the sessions opened. */
async function serveUserAuth(target: MeshTarget, endpoint: string, dir: string, sessions: BrowserUseSessions): Promise<void> {
  const interrupt = new AbortController();
  const onSignal = () => interrupt.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await serveBrowserUseUserAuth({
      endpoint, space: target.space, servers: target.server, tls: target.tlsRequired, sessionsFor: () => sessions,
      provider: resolveAuthProvider(), store: workspaceSecretStore(target.root), dir, signal: interrupt.signal,
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await sessions.shutdown();
  }
}

/** The operator's positive reconciliation of a start serve cannot clear itself: they saw in Browser
 *  Use that every run from it ended and every browser of its session stopped, or that Browser Use
 *  never accepted it. A settled start is never
 *  released by hand, because serve stops its session itself. */
function releaseStart(custody: HeldCustody, id: string): void {
  const entry = custody.entries.find((e) => e.id === id);
  if (!entry) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `the custody record holds no run start ${id}; nothing was released`);
  if (!entry.pending) throw usage(`run start ${id} got a definite answer; serve stops its session itself, so it is not released by hand`);
  custody.save(custody.entries.filter((e) => e.id !== id));
  console.error(`released run start ${id}${entry.policyId ? `; its network policy ${entry.policyId} is still at Browser Use, so delete it there once you are sure` : ""}`);
}

/** The static issuer of the selected root. User-auth serving never enters this signer path. */
async function staticAuthority(target: MeshTarget): Promise<SpaceAuth> {
  if (target.mode !== "auth") throw new CommandFailure("refused", "UNSUPPORTED", "an open space has no credential system to register a Browser Use endpoint", { target: { space: target.space } });
  let auth: SpaceAuth | undefined;
  try { auth = await getSpaceAuth(workspaceSecretStore(target.root), target.space); }
  catch { throw new CommandFailure("refused", "AUTH_REQUIRED", "the selected root's space authority could not be read; nothing was registered", { target: { space: target.space } }); }
  if (!auth) throw new CommandFailure("refused", "AUTH_REQUIRED", "the selected root has no static space authority; no other root was tried", { target: { space: target.space } });
  return auth;
}

/** Re-mint the serve credential at 75% of its life. Returns the cancel. */
function renewing(reg: BrowserUseRegistration): () => void {
  let timer: NodeJS.Timeout | undefined;
  const schedule = (ms: number | undefined): void => {
    if (ms === undefined) return;
    timer = setTimeout(() => {
      reg.renew().then((creds) => schedule(renewalDelayMs(creds)), (e: unknown) => {
        console.error(`serve credential renewal failed (${(e as Error).message}); retrying in 30s`);
        schedule(30_000);
      });
    }, ms);
  };
  schedule(renewalDelayMs(reg.bundle.creds()));
  return () => { if (timer) clearTimeout(timer); };
}

async function serveStatic(target: MeshTarget, auth: SpaceAuth, opts: ServeOptions, sessions: BrowserUseSessions): Promise<void> {
  const { endpoint, limits } = opts;
  const failStart = async (what: string, e: unknown): Promise<never> => {
    await sessions.shutdown();
    throw new CommandFailure("failed", "OPERATION_FAILED", `${what}: ${(e as Error).message}`);
  };
  const reg = await registerBrowserUseEndpoint({ auth, servers: target.server, space: target.space, tls: target.tlsRequired, endpoint })
    .catch((e: unknown) => failStart(`registering ${endpoint} failed`, e));
  const handle = await runBrowserUseEndpoint(reg.bundle, () => sessions).catch(async (e: unknown) => {
    await Promise.race([reg.deregister(), new Promise((r) => setTimeout(r, 10_000).unref())]).catch(() => {});
    return failStart(`${endpoint} did not start serving, and its registration removal was attempted`, e);
  });
  console.log(`serving ${handle.endpoint} (instance ${handle.instanceId}, epoch ${handle.epoch}) for Browser Use: at most ${limits.maxSessions} open sessions, $${limits.maxRunCostUsd} per run, sessions lapse after ${limits.leaseMs / 1000}s without a call`);
  const cancelRenewal = renewing(reg);
  let stopping = false;
  const stop = async (code: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    cancelRenewal();
    await handle.stop(10_000);
    await sessions.shutdown();
    await Promise.race([reg.deregister(), new Promise((r) => setTimeout(r, 10_000).unref())]).catch((e: unknown) =>
      console.error(`deregistration failed (${(e as Error).message}); the record stays until the instance is registered again`));
    process.exit(code);
  };
  process.once("SIGINT", () => void stop(0));
  process.once("SIGTERM", () => void stop(0));
  const err = await handle.closed;
  if (!stopping) {
    console.error(`the serve connection closed${err ? `: ${err.message}` : ""}`);
    await stop(1);
  }
}
