/**
 * LIVE counterpart to the workspace preflight unit smoke (`packages/workspace/smoke/preflight.smoke.ts`,
 * broker-free, runs in the package's own `test` script). This is the one cell that needs a real
 * listener: a real NATS broker without TLS must be distinguished from one that never answered
 * (#4181) — `probeConnect`'s TLS-unsupported classification, `classifyPreflightFailure`'s
 * tls-unsupported arm across every registry and non-registry source, and
 * `preflightOrThrow`/`reachableOrThrow`'s TLS refusal wording, both through the registry and raw.
 *
 * Spins an isolated nats-server process (COTAL_HOME sandboxed); kills only its own PID, never
 * pkill. Needs `nats-server` on PATH.
 * Run: pnpm smoke:preflight-tls:live
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeshTarget } from "@cotal-ai/workspace";

// Sandbox the registry BEFORE importing core — homeCotalDir() reads COTAL_HOME per call, so the
// real ~/.cotal is never touched by recordMesh/removeMesh below.
const home = mkdtempSync(join(tmpdir(), "cotal-preflight-tls-home-"));
process.env.COTAL_HOME = home;

const {
  classifyPreflightFailure,
  recordMesh,
  removeMesh,
  meshFile,
  preflightOrThrow,
  reachableOrThrow,
  ConnectRefusal,
} = await import("@cotal-ai/workspace");

let pass = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  assert.ok(cond, `${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};

const REGISTRY = ["registry", "current", "flag-space", "local-recorded"] as const;
const NON_REGISTRY = ["flag-server", "local-space", "flag-space-override"] as const;

const DEAD = "nats://127.0.0.1:14991";
const projRoot = join(home, "proj");
mkdirSync(projRoot);
const T: MeshTarget = {
  root: projRoot,
  server: DEAD,
  space: "alpha",
  personaRoot: join(projRoot, ".cotal", "agents"),
  source: "registry",
  mode: "open",
  tlsRequired: false,
};

// A real listener without TLS must be distinguished from one that never answered (#4181).
{
  const { spawn } = await import("node:child_process");
  const { probeConnect } = await import("@cotal-ai/core");
  const { freePort, SMOKE_BROKER_TOKEN, teardownOnSignal, killAndAwaitExit, awaitBrokerReady } = await import("@cotal-ai/smoke-kit");
  const store = mkdtempSync(join(home, SMOKE_BROKER_TOKEN));
  const port = await freePort();
  const server = `nats://127.0.0.1:${port}`;
  const child = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", store], { stdio: "ignore" });
  const release = teardownOnSignal(child, store);
  try {
    await awaitBrokerReady(async () => (await probeConnect(server)).ok, { servers: server, attempts: 20, delayMs: 100 });
    check("TLS diagnostic control: the real broker answers without a TLS requirement", (await probeConnect(server)).ok);
    const probe = await probeConnect(server, { tls: true });
    check("TLS diagnostic: public probe names the unsupported TLS requirement", !probe.ok && probe.reason === "tls-unsupported", probe);
    for (const source of [...REGISTRY, ...NON_REGISTRY]) {
      const classified = classifyPreflightFailure(source, "tls-unsupported", false);
      check(`TLS diagnostic: ${source} keeps its record`, classified.kind === "tls-unsupported" && !classified.prune, classified);
    }
    recordMesh({ space: "tls-refusal", server, root: home, mode: "open", origin: "up", tlsRequired: true, ts: new Date(0).toISOString() });
    const target: MeshTarget = { ...T, space: "tls-refusal", server, root: home, origin: "up", tlsRequired: true };
    const before = readFileSync(meshFile("tls-refusal"));
    const refused = await preflightOrThrow(target).then(() => undefined, (e: unknown) => e);
    check("TLS diagnostic: registered refusal names TLS rather than an outage or credentials", refused instanceof ConnectRefusal && refused.code === "DEPENDENCY_UNAVAILABLE" && refused.rendered.includes("does not offer the required TLS") && !refused.rendered.includes("no broker answered"), String(refused));
    check("TLS diagnostic: registered refusal preserves the exact record", before.equals(readFileSync(meshFile("tls-refusal"))));
    const raw = await reachableOrThrow(server, { tls: true }).then(() => undefined, (e: unknown) => e);
    check("TLS diagnostic: raw refusal names TLS without registry wording", raw instanceof ConnectRefusal && raw.code === "DEPENDENCY_UNAVAILABLE" && raw.rendered.includes("does not offer the required TLS") && !raw.rendered.includes("registry"), String(raw));
    check("TLS diagnostic control: the same broker still answers", (await probeConnect(server)).ok);
    removeMesh("tls-refusal");
  } finally {
    await killAndAwaitExit(child);
    release();
    rmSync(store, { recursive: true, force: true });
  }
}

rmSync(home, { recursive: true, force: true });
console.log(`\npreflight TLS (workspace) live smoke: ${pass} checks passed`);
process.exit(0);
