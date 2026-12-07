/**
 * The preflight mechanics in `@cotal-ai/workspace` (`preflight.ts`), shared by the CLI's
 * `connectOrExit` and the manager's control commands. All broker-free:
 *
 *  • classifyPreflightFailure — the (source × reason × has-auth) decision tree. The load-bearing
 *    invariant: a NON-registry source (flag-server / local-space, or a raw `--creds`) is NEVER
 *    pruned — only the registry owns its entries, so a bad `--creds` can't delete a good record.
 *  • renderWorkspaceError — one canonical sentence per failure kind (unreachable names the recorded root).
 *  • preflightTarget — probe a DEAD port and assert it classifies unreachable + prunes by source,
 *    WITHOUT mutating the registry (it returns the decision; the caller mutates).
 *  • an inferred auth-required (an auth greeting, then a reset handshake) refuses but never deletes a
 *    record, while a real refusal behind the same greeting still drops an `up` record.
 *  • pruneStaleMeshes — a registered entry whose broker is gone is kept as offline; an explicit call only.
 *    Given a `--server`, it probes only the records at that address.
 *  • resolveControlTarget — a space-less control resolve of the selected space dials no other recorded
 *    broker; one that picks among the running meshes sweeps once, and the sweep it reads is the one
 *    the caller handed in when there is one (#3872).
 *
 * Run: pnpm smoke:preflight
 */
import { strict as assert } from "node:assert";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { ConnectionError, TimeoutError } from "@nats-io/transport-node";
import type { MeshTarget, PreflightFailure } from "@cotal-ai/workspace"; // erased at runtime — safe before the COTAL_HOME sandbox

// Sandbox the registry BEFORE importing core — homeCotalDir() reads COTAL_HOME per call, so the
// real ~/.cotal is never touched by recordMesh/pruneStaleMeshes below.
const home = mkdtempSync(join(tmpdir(), "cotal-preflight-home-"));
process.env.COTAL_HOME = home;

const {
  classifyPreflightFailure,
  findMesh,
  MeshTargetError,
  preflightTarget,
  pruneMesh,
  pruneStaleMeshes,
  resolveMeshTarget,
  recordMesh,
  removeMesh,
  loadMeshes,
  meshFile,
  meshesDir,
  preflightOrThrow,
  renderWorkspaceError,
  reachableOrThrow,
  ConnectRefusal,
  isCommandFailure,
  isWorkspaceTargetError,
  resolveControlTarget,
  resolveTargetOrThrow,
  setCurrent,
  clearCurrent,
} = await import("@cotal-ai/workspace");

// The canonical preflight copy now comes from the renderer (workspace's optional, command-agnostic
// presentation helper); this shim keeps the message assertions below reading unchanged.
const preflightMessage = (kind: PreflightFailure, t: MeshTarget, pruned: boolean, heldBy?: string): string =>
  renderWorkspaceError({ kind: "preflight", failure: kind, target: t, pruned, ...(heldBy === undefined ? {} : { heldBy }) });

let pass = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  assert.ok(cond, `${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};

const { controlPreparationError } = await import("../src/control/preparation-error.js");
const controlTarget = { space: "alpha", mode: "auth" } as const;
const timeout = new TimeoutError();
const preparation = controlPreparationError(timeout, controlTarget);
check("a transport timeout preparing manager access identifies the unsent request and selected space",
  isCommandFailure(preparation) && preparation.outcome === "refused" && preparation.code === "TARGET_UNAVAILABLE" && preparation.cause === timeout &&
  preparation.message.includes("the request was not sent") && preparation.remedy?.includes("JetStream") === true && (preparation.target as { space?: string })?.space === "alpha");
const handshake = new ConnectionError("error connecting - node provided an undefined error");
const interrupted = controlPreparationError(handshake, controlTarget);
check("a failed preparation dial identifies the selected space and unsent request", isCommandFailure(interrupted) &&
  interrupted.code === "TARGET_UNAVAILABLE" && interrupted.cause === handshake && interrupted.message.includes("request was not sent") &&
  (interrupted.target as { space?: string })?.space === "alpha");
for (const unchanged of [new Error(handshake.message), new ConnectionError("server does not support 'tls'")])
  check("other preparation errors retain their own classification", controlPreparationError(unchanged, controlTarget) === unchanged);
const other = new Error("timeout");
check("an error with timeout wording alone keeps its original classification", controlPreparationError(other, controlTarget) === other);

// Spy on the builtin the built workspace imports, while retaining real filesystem operations.
async function registryListings<T>(run: () => Promise<T>): Promise<{ value: T; listings: number }> {
  const listing = mock.method(fs, "readdirSync");
  syncBuiltinESMExports();
  try {
    const value = await run();
    return { value, listings: listing.mock.calls.filter((c) => String(c.arguments[0]) === meshesDir()).length };
  } finally {
    listing.mock.restore();
    syncBuiltinESMExports();
  }
}

// A closed loopback port — probeConnect refuses fast (no listener), so every probe below is "unreachable".
const DEAD = "nats://127.0.0.1:14991";
const REGISTRY = ["registry", "current", "flag-space", "local-recorded"] as const;
// `flag-space-override` (a `--space` whose `--server` overrides the recorded broker) is non-registry:
// the probe hits the operator's endpoint, so its failure must never prune the recorded entry (B1).
const NON_REGISTRY = ["flag-server", "local-space", "flag-space-override"] as const;

// ── classifyPreflightFailure: the decision tree ──────────────────────────────────────────────────
// unreachable: a registry-owned target prunes (broker gone); a non-registry one never does.
for (const s of REGISTRY)
  check(`unreachable + ${s} → prune + 'unreachable'`, (() => {
    const r = classifyPreflightFailure(s, "unreachable", true);
    return r.prune === true && r.kind === "unreachable";
  })());
for (const s of NON_REGISTRY)
  check(`unreachable + ${s} → NO prune + 'unreachable'`, (() => {
    const r = classifyPreflightFailure(s, "unreachable", false);
    return r.prune === false && r.kind === "unreachable";
  })());
check("auth-required + registry + has-auth → prune + 'registry-creds-rejected'", (() => {
  const r = classifyPreflightFailure("flag-space", "auth-required", true);
  return r.prune === true && r.kind === "registry-creds-rejected";
})());
check("auth-required + registry + open → prune + 'registry-open-now-auth'", (() => {
  const r = classifyPreflightFailure("registry", "auth-required", false);
  return r.prune === true && r.kind === "registry-open-now-auth";
})());
check("auth-required + local + has-auth → NO prune + 'creds-rejected'", (() => {
  const r = classifyPreflightFailure("local-space", "auth-required", true);
  return r.prune === false && r.kind === "creds-rejected";
})());
check("auth-required + local + open → NO prune + 'open-wants-auth'", (() => {
  const r = classifyPreflightFailure("flag-server", "auth-required", false);
  return r.prune === false && r.kind === "open-wants-auth";
})());
// INFERRED auth-required (an auth greeting, then a reset handshake): no refusal was read, so it
// names the same failure as a real refusal but never prunes, whatever the source.
for (const s of REGISTRY)
  for (const hasAuth of [true, false])
    check(`inferred auth-required + ${s} / auth=${hasAuth} → NO prune + '${hasAuth ? "registry-creds-rejected" : "registry-open-now-auth"}'`, (() => {
      const r = classifyPreflightFailure(s, "auth-required", hasAuth, true);
      return r.prune === false && r.kind === (hasAuth ? "registry-creds-rejected" : "registry-open-now-auth");
    })());
// ADDRESS HELD: a broker answered and refused the credentials, and another registered space names
// this exact address, so the broker there is that space's. The entry is not stale, and the prune
// that a bare rejection earns would delete a sound record and leave its folder naming no space.
for (const s of REGISTRY)
  for (const hasAuth of [true, false])
    for (const inferred of [true, false])
      check(`auth-required + ${s} / auth=${hasAuth} / inferred=${inferred} + a holder → NO prune + 'address-held'`, (() => {
        const r = classifyPreflightFailure(s, "auth-required", hasAuth, inferred, "beta");
        return r.prune === false && r.kind === "address-held";
      })());
// A non-registry source keeps its own kinds: its endpoint was operator-supplied, and it never pruned.
for (const s of NON_REGISTRY)
  for (const hasAuth of [true, false])
    check(`auth-required + ${s} / auth=${hasAuth} + a holder keeps its own kind`, (() => {
      const r = classifyPreflightFailure(s, "auth-required", hasAuth, false, "beta");
      return r.prune === false && r.kind === (hasAuth ? "creds-rejected" : "open-wants-auth");
    })());
// No holder is the unchanged decision, so the arm above is the holder's doing and not the source's.
check("auth-required + registry + has-auth with no holder still prunes as 'registry-creds-rejected'", (() => {
  const r = classifyPreflightFailure("registry", "auth-required", true, false, undefined);
  return r.prune === true && r.kind === "registry-creds-rejected";
})());
// STALE-AUTH (D5 slice 6): a dead CREDENTIAL on a LIVE broker — never a prune, whatever the
// source (deleting a live mesh's entry for an expired cred would misdirect the repair).
for (const s of [...REGISTRY, ...NON_REGISTRY])
  for (const hasAuth of [true, false])
    check(`stale-auth + ${s} / auth=${hasAuth} → NO prune + 'stale-auth'`, (() => {
      const r = classifyPreflightFailure(s, "stale-auth", hasAuth);
      return r.prune === false && r.kind === "stale-auth";
    })());
// …and the canonical copy names the ONE repair surface, not a re-registration.
check("stale-auth preflight copy names `cotal doctor auth` (the repair surface)", (() => {
  const t = { space: "team", server: "nats://127.0.0.1:14990", root: "/tmp/p", source: "registry", mode: "auth" } as never;
  const msg = renderWorkspaceError({ kind: "preflight", failure: "stale-auth", target: t, pruned: false });
  return msg.includes("doctor auth") && msg.includes("EXPIRED");
})());
// TIMEOUT (#851 cell c): a probe that ran out of its own budget is never a stale-entry signal,
// whatever the source — a slow or jittery link is not a dead broker.
for (const s of [...REGISTRY, ...NON_REGISTRY])
  check(`timeout + ${s} → NO prune + 'slow-link'`, (() => {
    const r = classifyPreflightFailure(s, "timeout", true);
    return r.prune === false && r.kind === "slow-link";
  })());
check("stale-auth raw-probe copy names `cotal doctor auth`", (() => {
  const msg = renderWorkspaceError({ kind: "reachable", reason: "stale-auth", server: "nats://x:1", hasAuth: true });
  return msg.includes("doctor auth") && msg.includes("EXPIRED");
})());
// TLS-TRUST: live TLS-required NATS listener, failed TLS handshake (private CA / missing CA).
// Copy must name the repair, admit INFO is unauthenticated (not identity), and MUST NOT claim removal.
check("tls-trust preflight copy names NODE_EXTRA_CA_CERTS, NATS listener, unauthenticated INFO, conservatively kept", (() => {
  const t = { space: "team", server: "nats://127.0.0.1:14990", root: "/tmp/p", source: "registry", mode: "auth", tlsRequired: true } as never;
  const msg = renderWorkspaceError({ kind: "preflight", failure: "tls-trust", target: t, pruned: false });
  return msg.includes("NODE_EXTRA_CA_CERTS")
    && msg.includes("TLS-required NATS listener")
    && msg.includes("unauthenticated")
    && msg.includes("conservatively kept")
    && !msg.includes("removed");
})());

// ADDRESS HELD copy: names the space holding the address, the `space forget` that frees it and the
// address this one can move to, says the entry was kept, and never claims a removal.
check("address-held preflight copy names the holder, space forget, the move, and the kept entry", (() => {
  const t = { space: "team", server: "nats://127.0.0.1:14990", root: "/tmp/p", source: "registry", mode: "auth" } as never;
  const msg = renderWorkspaceError({ kind: "preflight", failure: "address-held", target: t, pruned: false, heldBy: "beta" });
  return msg.includes('"beta" is registered at that address')
    && msg.includes("the registry entry was kept")
    && msg.includes("`cotal space forget beta`")
    && msg.includes("`cotal up --server nats://127.0.0.1:<port>`")
    && !msg.includes("removed");
})());
// With no holder name the copy still works and names the lister instead of an undefined space.
check("address-held copy with no holder name points at `cotal space` and names no undefined space", (() => {
  const t = { space: "team", server: "nats://127.0.0.1:14990", root: "/tmp/p", source: "registry", mode: "auth" } as never;
  const msg = renderWorkspaceError({ kind: "preflight", failure: "address-held", target: t, pruned: false });
  return msg.includes("another registered space names that address") && msg.includes("`cotal space`") && !msg.includes("undefined");
})());

// `auth-required` on the RAW probe splits the same way the registry path splits it. Both cells are
// load-bearing in one direction each: collapsing them back tells a caller who sent nothing that its
// credentials were refused, and the reverse tells a caller holding a bad cred to go get one.
const rawAuthRequired = (hasAuth: boolean) =>
  renderWorkspaceError({ kind: "reachable", reason: "auth-required", server: "nats://x:1", hasAuth });
check("raw auth-required WITH creds says they were rejected", (() => {
  const msg = rawAuthRequired(true);
  return msg.includes("credentials rejected") && !msg.includes("no credentials were supplied");
})());
check("raw auth-required WITHOUT creds says none were supplied, and does not claim rejection", (() => {
  const msg = rawAuthRequired(false);
  return msg.includes("no credentials were supplied") && msg.includes("--creds") && !msg.includes("credentials rejected");
})());
check("the two raw auth-required sentences actually differ", rawAuthRequired(true) !== rawAuthRequired(false));

// The invariant, exhaustively: a non-registry source is NEVER pruned — whatever the reason/auth.
for (const s of NON_REGISTRY)
  for (const reason of ["unreachable", "auth-required", "stale-auth"] as const)
    for (const hasAuth of [true, false])
      check(
        `non-registry ${s} / ${reason} / auth=${hasAuth} never prunes`,
        classifyPreflightFailure(s, reason, hasAuth).prune === false,
      );

// ── preflightMessage: one canonical sentence per kind, surface-agnostic (plain text, no colour) ───
// The recorded root exists, as a stopped space's does; a deleted one has its own sentence (#7318).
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
check("message: unreachable keeps `no mesh running at` and names the recorded root", (() => {
  const m = preflightMessage("unreachable", T, false);
  return m.includes(`no mesh running at ${DEAD}`) && m.includes(`mesh "${T.space}" is recorded at ${T.root}`) && m.includes("cotal up") && m.includes("there to restart") && !m.includes("removed");
})(), preflightMessage("unreachable", T, false));
check("message: unreachable + pruned still names the recorded root (liveness no longer deletes)",
  preflightMessage("unreachable", T, true).includes(`recorded at ${T.root}`) && preflightMessage("unreachable", T, true).includes(`no mesh running at ${DEAD}`) && !preflightMessage("unreachable", T, true).includes("stale registry entry - removed"));
check("message: prune flag does not change the unreachable sentence (record is kept)", preflightMessage("unreachable", T, true) === preflightMessage("unreachable", T, false));
check("message: an unreachable up record whose folder is gone says so and names moving it back or space forget, never a restart there",
  preflightMessage("unreachable", { ...T, root: join(home, "deleted-proj"), origin: "up" }, false) === `✗ no mesh running at ${DEAD}; mesh "alpha" is recorded at ${join(home, "deleted-proj")}, which no longer exists - if that folder was moved or renamed, move it back and run \`cotal up\` there; otherwise forget the space with \`cotal space forget alpha\``,
  preflightMessage("unreachable", { ...T, root: join(home, "deleted-proj"), origin: "up" }, false));
// A broker address `--server` supplied that is not the recorded one says nothing about the recorded
// mesh: the sentence names that address, and the recorded broker only where one is recorded.
check("message: an unreachable overriding --server names that address and the space's recorded broker", (() => {
  const m = preflightMessage("unreachable", { ...T, source: "flag-space-override", recordedServer: "nats://127.0.0.1:14993" }, false);
  return m === `✗ nothing answered at ${DEAD}, the broker address --server named - check that address, or drop --server and retry with \`--space alpha\` to reach its recorded broker at nats://127.0.0.1:14993`;
})(), preflightMessage("unreachable", { ...T, source: "flag-space-override", recordedServer: "nats://127.0.0.1:14993" }, false));
check("message: an unreachable --server with no recorded broker names only that address, and no recorded mesh",
  preflightMessage("unreachable", { ...T, source: "flag-server" }, false) === `✗ nothing answered at ${DEAD}, the broker address --server named - check that address and that a broker runs there`,
  preflightMessage("unreachable", { ...T, source: "flag-server" }, false));
check("message: a --server that is the recorded broker still names the recorded mesh as not running",
  preflightMessage("unreachable", { ...T, source: "flag-server", recordedServer: DEAD }, false) === preflightMessage("unreachable", T, false));
// Credentials rejected at a `--server` that is not the recorded broker: that space still runs where it
// is recorded, so the step is that address, never `cotal up` (#7320).
check("message: credentials rejected at an overriding --server name that address and the space's recorded broker", (() => {
  const m = preflightMessage("creds-rejected", { ...T, source: "flag-space-override", recordedServer: "nats://127.0.0.1:14993" }, false);
  return m === `✗ credentials for "alpha" were rejected at ${DEAD}, the broker address --server named; a different mesh may be running there - check that address, or drop --server and retry with \`--space alpha\` to reach its recorded broker at nats://127.0.0.1:14993`;
})(), preflightMessage("creds-rejected", { ...T, source: "flag-space-override", recordedServer: "nats://127.0.0.1:14993" }, false));
check("message: credentials rejected at a --server recorded elsewhere for this folder name the recorded broker too",
  preflightMessage("creds-rejected", { ...T, source: "flag-server", recordedServer: "nats://127.0.0.1:14993" }, false).includes("drop --server and retry with `--space alpha`"));
check("message: credentials rejected with no other recorded broker keep the meshes-or-up step",
  preflightMessage("creds-rejected", { ...T, source: "flag-server" }, false).endsWith("run `cotal meshes` to check, or `cotal up` here to start yours")
    && preflightMessage("creds-rejected", { ...T, source: "flag-server", recordedServer: DEAD }, false) === preflightMessage("creds-rejected", T, false));
for (const source of ["flag-server", "flag-space-override"] as const) {
  const target = { ...T, source, recordedServer: "nats://127.0.0.1:14993" };
  const message = preflightMessage("open-wants-auth", target, false);
  check(`message: open space at an overriding ${source} names both brokers without prescribing up`,
    message === `✗ broker at ${DEAD}, the address --server named, requires auth, but "alpha" is recorded as an open mesh at nats://127.0.0.1:14993 - check that address, or drop --server and retry with \`--space alpha\` to reach its recorded broker at nats://127.0.0.1:14993`, message);
}
check("message: open space at the recorded broker keeps the original auth guidance",
  preflightMessage("open-wants-auth", { ...T, source: "flag-server", recordedServer: DEAD }, false) === preflightMessage("open-wants-auth", T, false));
for (const kind of ["registry-creds-rejected", "registry-open-now-auth", "creds-rejected", "open-wants-auth"] as const)
  check(`message: ${kind} names the server + leads with ✗`, (() => {
    const m = preflightMessage(kind, T, true);
    return m.includes(DEAD) && m.startsWith("✗");
  })());
// The space-named kinds carry the mesh name; open-wants-auth is about a nameless open broker, so it
// names the server only — assert the distinction rather than blur it.
for (const kind of ["registry-creds-rejected", "registry-open-now-auth", "creds-rejected"] as const)
  check(`message: ${kind} also names the space`, preflightMessage(kind, T, true).includes("alpha"));
check("message: open-wants-auth does NOT claim a space name", !preflightMessage("open-wants-auth", T, true).includes("alpha"));

// A folder whose `.cotal/` holds records but names no space, as after `space forget` of a prepared
// space, is not resolved to the default space. The refusal names the folder and the step that
// prepares a space in it.
{
  const forgotten = mkdtempSync(join(home, "forgotten-"));
  mkdirSync(join(forgotten, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(forgotten, ".cotal", "agents", "default.md"), "---\nname: default\n---\n");
  const empty = mkdtempSync(join(home, "empty-"));
  mkdirSync(join(empty, ".cotal"));
  const refused = (() => { try { return resolveMeshTarget(forgotten); } catch (e) { return e; } })();
  check("a folder whose records name no space refuses, naming the folder and no assumed space",
    isWorkspaceTargetError(refused) && refused.code === "no-meshes" && refused.details.root === forgotten && refused.details.manifest === undefined, refused);
  const emptyRefused = (() => { try { return resolveMeshTarget(empty); } catch (e) { return e; } })();
  check("an empty .cotal/ refuses without assuming a space",
    isWorkspaceTargetError(emptyRefused) && emptyRefused.code === "no-meshes" && emptyRefused.details.root === empty && emptyRefused.details.space === undefined, emptyRefused);
  const declared = mkdtempSync(join(home, "declared-"));
  mkdirSync(join(declared, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(declared, ".cotal", "agents", "default.md"), "---\nname: default\n---\n");
  writeFileSync(join(declared, "cotal.yaml"), "apiVersion: cotal/v1\nkind: Mesh\nspace: declared\nchannels:\n  general: {}\n");
  const named = (() => { try { return resolveMeshTarget(declared); } catch (e) { return e; } })();
  check("a cotal.yaml in that folder is named with the space it declares, and nothing is launched",
    isWorkspaceTargetError(named) && named.details.manifest?.path === join(declared, "cotal.yaml") && named.details.manifest.space === "declared", named);
}

// ── preflightTarget: probe a dead broker, classify, but DO NOT mutate the registry ────────────────
recordMesh({ space: "probe-victim", server: DEAD, root: "/tmp/proj", mode: "open", ts: new Date(0).toISOString() });
const reg: MeshTarget = { ...T, space: "probe-victim", source: "registry" };
const rReg = await preflightTarget(reg);
check("preflightTarget(dead, registry) → not-ok, unreachable, prune", !rReg.ok && rReg.kind === "unreachable" && rReg.prune === true, rReg);
check("preflightTarget did NOT itself prune (caller owns the mutation)", loadMeshes().some((m) => m.space === "probe-victim"), loadMeshes());
const rFlag = await preflightTarget({ ...T, space: "probe-victim", source: "flag-server" });
check("preflightTarget(dead, flag-server) → not-ok, unreachable, NO prune", !rFlag.ok && rFlag.kind === "unreachable" && rFlag.prune === false, rFlag);

// ── B1: `--space` + a `--server` that OVERRIDES the recorded broker. The probe hits the operator's
//    endpoint, so resolveMeshTarget marks it `flag-space-override` and a failure must NOT prune the
//    recorded entry — a dead override can't delete a live registered mesh, and pre-prune can't block
//    a live-override recovery. ──────────────────────────────────────────────────────────────────────
recordMesh({ space: "team-ov", server: "nats://127.0.0.1:14993", root: "/tmp/proj", mode: "open", ts: new Date(0).toISOString() });
check("resolveMeshTarget: --space + overriding --server → source 'flag-space-override' + override server", (() => {
  const t = resolveMeshTarget("/nonexistent/cwd", { space: "team-ov", server: "nats://127.0.0.1:19998" });
  return t.source === "flag-space-override" && t.server === "nats://127.0.0.1:19998";
})());
check("resolveMeshTarget: an overriding --server carries the space's recorded broker as recordedServer",
  resolveMeshTarget("/nonexistent/cwd", { space: "team-ov", server: "nats://127.0.0.1:19998" }).recordedServer === "nats://127.0.0.1:14993");
check("resolveMeshTarget: --space + --server EQUAL to recorded → still 'flag-space' (registry-owned)",
  resolveMeshTarget("/nonexistent/cwd", { space: "team-ov", server: "nats://127.0.0.1:14993" }).source === "flag-space");
check("resolveMeshTarget: --space without --server → 'flag-space'",
  resolveMeshTarget("/nonexistent/cwd", { space: "team-ov" }).source === "flag-space");
// The decisive B1 assertion: a dead OVERRIDE endpoint classifies no-prune, so the wrapper never
// removes the recorded entry — and the entry is indeed still there afterward.
const ovDead = await preflightTarget({ ...T, space: "team-ov", source: "flag-space-override" });
check("preflightTarget(dead override) → not-ok, NO prune (recorded entry is safe)", !ovDead.ok && ovDead.prune === false, ovDead);
check("team-ov registry entry survives the override preflight", loadMeshes().some((m) => m.space === "team-ov"), loadMeshes());

// ── pruneStaleMeshes: an explicit sweep keeps dead entries as offline ────────────────────────────
// Isolate this cell: earlier probes left other dead records, and they stay too.
for (const m of loadMeshes()) removeMesh(m.space);
recordMesh({ space: "ghost-2", server: "nats://127.0.0.1:14992", root: "/tmp/p2", mode: "open", ts: new Date(0).toISOString() });
await pruneStaleMeshes();
check("pruneStaleMeshes keeps every dead entry as offline", loadMeshes().length === 1 && loadMeshes()[0]!.space === "ghost-2", loadMeshes());
// Given the `--server` a command resolves with, the sweep probes only the records at that address,
// so a record's broker at another address is not dialed. The control sweep, with no address, dials it.
{
  const { createServer } = await import("node:net");
  let dials = 0;
  const srv = createServer((sock) => {
    dials++;
    sock.on("error", () => { /* the probe tears its own sockets down */ });
    sock.end('INFO {"server_id":"recorded","version":"2.12.12","proto":1,"max_payload":1048576}\r\n');
  });
  const recorded = await new Promise<string>((resolve) => srv.listen(0, "127.0.0.1", () => resolve(`nats://127.0.0.1:${(srv.address() as { port: number }).port}`)));
  recordMesh({ space: "recorded-elsewhere", server: recorded, root: "/tmp/p-rec", mode: "open", ts: new Date(0).toISOString() });
  const named = await pruneStaleMeshes("nats://127.0.0.1:14992");
  check("a sweep given --server dials no record at another address", dials === 0 && named.offline.join(",") === "ghost-2", { dials, named });
  const control = await pruneStaleMeshes();
  check("CONTROL: a sweep with no --server dials that record", dials > 0 && control.offline.join(",") === "ghost-2", { dials, control });
  removeMesh("recorded-elsewhere");
  await new Promise<void>((r) => srv.close(() => r()));
}

// ── ORIGIN: a liveness prune never deletes; a mismatch prune still drops `up` ────────────────────
// REVERSAL of the previous design (test-locked at preflight.smoke.ts:206-212): an `up` record whose
// broker is dead used to be deleted, a `manual` one kept. Redness of those old assertions is
// expected and intended. Mismatch (creds / mode / stale-auth-root) still deletes `up`.
const DEAD_2 = "nats://127.0.0.1:14989";
recordMesh({ space: "ours", server: DEAD_2, root: "/tmp/p3", mode: "open", origin: "up", ts: new Date(0).toISOString() });
recordMesh({ space: "theirs", server: DEAD_2, root: "/tmp/p3", mode: "open", origin: "manual", ts: new Date(0).toISOString() });
const listingControl = await registryListings(async () => loadMeshes());
check("registry listing counter observes a real registry load", listingControl.listings === 1, listingControl);
const swept = await registryListings(() => pruneStaleMeshes());
const sweep = swept.value;
check("liveness sweep lists the registry once, without a no-op prune read per offline record", swept.listings === 1, swept);
check("sweep KEEPS the `up` record", findMesh("ours") !== undefined, loadMeshes());
check("sweep KEEPS the operator-registered record", findMesh("theirs") !== undefined, loadMeshes());
check("sweep reports only offline state", Object.keys(sweep).join(",") === "offline" && sweep.offline.includes("ours") && sweep.offline.includes("theirs"), sweep);
assert.throws(() => resolveMeshTarget("/nonexistent/cwd", { offline: sweep.offline }), /no mesh running/);
check("all-offline is still no-meshes; both records remain", findMesh("ours") !== undefined && findMesh("theirs") !== undefined);
check("pruneMesh reports refusing to delete a manual record", pruneMesh("theirs") === false && findMesh("theirs") !== undefined);
const offlinePreflight = await registryListings(() => preflightOrThrow({ ...T, space: "ours", source: "registry" }).then(() => undefined, (e: unknown) => e));
check("unreachable preflight refuses without reading the registry for a no-op prune", offlinePreflight.listings === 0 && offlinePreflight.value instanceof ConnectRefusal && offlinePreflight.value.code === "TARGET_UNAVAILABLE", offlinePreflight);
check("unreachable preflight keeps the `up` record", findMesh("ours") !== undefined);
check("pruneMesh reports nothing removed for an absent record", pruneMesh("never-recorded") === false);
check("pruneMesh mismatch still drops an `up` record", pruneMesh("ours") === true && findMesh("ours") === undefined);
recordMesh({ space: "pre-origin", server: DEAD_2, root: "/tmp/p3", mode: "open", ts: new Date(0).toISOString() });
check("pruneMesh mismatch drops a pre-origin record", pruneMesh("pre-origin") === true && findMesh("pre-origin") === undefined);
recordMesh({ space: "catalog-kept", server: DEAD_2, root: "/tmp/p3", mode: "open", origin: "catalog", catalogOwner: "test-account", ts: new Date(0).toISOString() });
check("pruneMesh mismatch refuses a catalog record", pruneMesh("catalog-kept") === false && findMesh("catalog-kept") !== undefined);
removeMesh("catalog-kept");
// …and the copy stops telling the operator to `cotal up` a mesh that runs somewhere else.
const manualT = { ...T, space: "theirs", origin: "manual" as const };
check("unreachable copy for a registered mesh names `cotal space forget`, not legacy removal or `cotal up`", (() => {
  const m = preflightMessage("unreachable", manualT, false);
  return m.includes("from this machine") && !m.includes("mesh is not up") && m.includes("cotal space forget theirs") && !m.includes("cotal meshes rm") && !m.includes("cotal up");
})(), preflightMessage("unreachable", manualT, false));
check("unreachable catalog copy names provider removal and sync, not locally refused forget", (() => {
  const m = preflightMessage("unreachable", { ...manualT, origin: "catalog" }, false);
  return m.includes("remove it from the provider's catalog") && m.includes("cotal sync") && !m.includes("cotal space forget") && !m.includes("cotal meshes rm") && !m.includes("cotal up");
})());
// A user-mode target never reaches preflightTarget, so this arm has to throw the same refusal.
{
  const userBase = { ...T, mode: "user" as const, space: "hosted", root: projRoot };
  const manualUser = await preflightOrThrow({ ...userBase, origin: "manual" }).then(() => undefined, (e: unknown) => e);
  check("user-mode preflight of a hand-registered mesh refuses through the shared unreachable sentence",
    manualUser instanceof ConnectRefusal && manualUser.kind === "transient" && manualUser.code === "TARGET_UNAVAILABLE"
      && manualUser.rendered === preflightMessage("unreachable", { ...userBase, origin: "manual" }, false)
      && manualUser.rendered.includes("cotal space forget hosted") && !manualUser.rendered.includes("cotal meshes rm") && !manualUser.rendered.includes("cotal up"),
    manualUser instanceof ConnectRefusal ? manualUser.rendered : String(manualUser));
  const upUser = await preflightOrThrow({ ...userBase, origin: "up" }).then(() => undefined, (e: unknown) => e);
  check("user-mode preflight of an up record still names `cotal up` at the recorded root",
    upUser instanceof ConnectRefusal && upUser.rendered === preflightMessage("unreachable", { ...userBase, origin: "up" }, false)
      && upUser.rendered.includes(`no mesh running at ${DEAD}`) && upUser.rendered.includes("run `cotal up` there to restart"),
    upUser instanceof ConnectRefusal ? upUser.rendered : String(upUser));
  const { createServer } = await import("node:net");
  const live = createServer((sock) => {
    sock.on("error", () => { /* the probe closes its own socket */ });
    sock.end('INFO {"server_id":"live-user","version":"2.12.12","proto":1,"max_payload":1048576,"auth_required":true}\r\n');
  });
  const liveServer = await new Promise<string>((resolve) => live.listen(0, "127.0.0.1", () => resolve(`nats://127.0.0.1:${(live.address() as { port: number }).port}`)));
  const reached = await preflightOrThrow({ ...userBase, origin: "manual", server: liveServer }).then(() => "ok", (e: unknown) => e);
  check("control: a user-mode broker that answers the liveness probe is not refused", reached === "ok", String(reached));
  await new Promise<void>((r) => live.close(() => r()));
}
check("stale-auth-root copy claims a removal only when one happened", (() => {
  const kept = renderWorkspaceError({ kind: "target", error: new MeshTargetError("stale-auth-root", "x", { space: "theirs", root: "/tmp/p3", found: "other", removed: false }) });
  const gone = renderWorkspaceError({ kind: "target", error: new MeshTargetError("stale-auth-root", "x", { space: "ours", root: "/tmp/p3", found: "other", removed: true }) });
  return !kept.includes("removed") && kept.includes("cotal meshes add") && gone.includes("stale entry removed");
})());

// ── INFERRED auth: a reset after an auth greeting names the failure but never deletes a record ───
// A listener that greets like an auth broker and resets the handshake gives the client what Windows
// gives it when the reset discards the broker's `-ERR`. The control greets the same way, reads the
// whole handshake, refuses with the real `-ERR` and closes cleanly. That refusal still drops its
// `up` record, which is what shows these cells can see a deletion.
{
  const { createServer } = await import("node:net");
  const listen = (onConnect: (sock: import("node:net").Socket) => void) =>
    new Promise<{ server: string; close: () => Promise<void> }>((resolve) => {
      const srv = createServer((sock) => {
        sock.on("error", () => { /* the probe tears its own sockets down */ });
        sock.write('INFO {"server_id":"inferred","version":"2.12.12","proto":1,"max_payload":1048576,"auth_required":true}\r\n');
        onConnect(sock);
      });
      srv.listen(0, "127.0.0.1", () =>
        resolve({ server: `nats://127.0.0.1:${(srv.address() as { port: number }).port}`, close: () => new Promise((r) => srv.close(() => r())) }));
    });
  const reset = await listen((sock) => sock.once("data", () => sock.resetAndDestroy()));
  const refuse = await listen((sock) => {
    let seen = "";
    sock.on("data", (chunk: Buffer) => {
      seen += chunk.toString("utf8");
      if (seen.includes("PING\r\n")) sock.end("-ERR 'Authorization Violation'\r\n");
    });
  });
  for (const [space, server] of [["inferred-auth", reset.server], ["refused-auth", refuse.server]] as const)
    recordMesh({ space, server, root: `/tmp/${space}`, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  const inferredT: MeshTarget = { ...T, space: "inferred-auth", server: reset.server, root: "/tmp/inferred-auth", origin: "up" };
  const classified = await preflightTarget(inferredT);
  check("an inferred auth-required classifies registry-open-now-auth with NO prune", !classified.ok && classified.kind === "registry-open-now-auth" && classified.prune === false, classified);
  const before = readFileSync(meshFile("inferred-auth"));
  const inferredRefusal = await preflightOrThrow(inferredT).then(() => undefined, (e: unknown) => e);
  check("preflightOrThrow refuses the command on it as AUTH_REQUIRED", inferredRefusal instanceof ConnectRefusal && inferredRefusal.code === "AUTH_REQUIRED", String(inferredRefusal));
  check("…and the `up` record's registry bytes survive unchanged", Buffer.compare(before, readFileSync(meshFile("inferred-auth"))) === 0);
  const refusedT: MeshTarget = { ...T, space: "refused-auth", server: refuse.server, root: "/tmp/refused-auth", origin: "up" };
  const refused = await preflightOrThrow(refusedT).then(() => undefined, (e: unknown) => e);
  check("CONTROL: a real auth refusal behind the same greeting is AUTH_REQUIRED and drops the `up` record", refused instanceof ConnectRefusal && refused.code === "AUTH_REQUIRED" && findMesh("refused-auth") === undefined, { refused: String(refused), meshes: loadMeshes() });
  await reset.close();
  await refuse.close();
}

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

// ── S10 delayed-INFO confirm: first 1s INFO read misses; second longer read must still save. ─────
// A TCP peer that greets with INFO {tls_required:true} only after 1.5s and then answers the TLS
// client hello with a non-TLS byte string, so the handshake fails CONCLUSIVELY (a protocol error,
// not a timeout). probeConnect → unreachable; without the confirm budget on the INFO read this
// would prune. A peer that never answers the hello is a pure timeout, which #851 routes to
// slow-link before INFO is consulted at all (S11 below); this peer must not be that shape.
{
  const { createServer } = await import("node:net");
  const delayed = await new Promise<{ port: number; close: () => void }>((resolve) => {
    const srv = createServer((sock) => {
      sock.on("error", () => { /* client tears down on its own error; not a test failure */ });
      setTimeout(() => {
        try {
          sock.write('INFO {"server_id":"s10","tls_required":true,"version":"2"}\r\n');
        } catch { /* client gone */ }
      }, 1_500);
      sock.once("data", () => {
        try { sock.write("-ERR not a tls record\r\n"); } catch { /* client gone */ }
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      resolve({ port, close: () => srv.close() });
    });
  });
  const slowServer = `nats://127.0.0.1:${delayed.port}`;
  recordMesh({
    space: "s10-slow",
    server: slowServer,
    root: "/tmp/s10-slow",
    mode: "open",
    tlsRequired: true,
    origin: "up",
    ts: new Date(0).toISOString(),
  });
  const slowT: MeshTarget = {
    ...T,
    space: "s10-slow",
    server: slowServer,
    root: "/tmp/s10-slow",
    mode: "open",
    tlsRequired: true,
    source: "registry",
    origin: "up",
  };
  const t0 = Date.now();
  const slowR = await preflightTarget(slowT);
  const elapsed = Date.now() - t0;
  check(
    "S10 delayed-INFO: preflightTarget → tls-trust, prune:false (confirm path, not 1s miss)",
    !slowR.ok && slowR.kind === "tls-trust" && slowR.prune === false,
    slowR,
  );
  check(
    "S10 delayed-INFO: took >1s (second confirm read engaged)",
    elapsed >= 1_400,
    { elapsed },
  );
  check(
    "S10 delayed-INFO: registry entry still present (caller would not prune)",
    loadMeshes().some((m) => m.space === "s10-slow"),
    loadMeshes(),
  );
  delayed.close();
}

// ── S11 held-open TLS peer (#851 cell a): accepts TCP, greets INFO {tls_required:true}, then never
// answers the TLS client hello. This is the issue's exact shape — the earlier collapse to
// `unreachable` made the classifier re-read the same INFO and misreport `tls-trust` (a CA hint) for
// a pure timeout. The fix must discriminate the timeout and never consult INFO for it. ──────────
{
  const { createServer } = await import("node:net");
  const held = await new Promise<{ port: number; close: () => void }>((resolve) => {
    const srv = createServer((sock) => {
      sock.on("error", () => { /* client resets when its own probe budget expires; not a test failure */ });
      sock.write('INFO {"server_id":"s11","tls_required":true,"version":"2"}\r\n');
      // Hold the socket open; never answer the TLS client hello, never close.
    });
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      resolve({ port, close: () => srv.close() });
    });
  });
  const heldServer = `nats://127.0.0.1:${held.port}`;
  recordMesh({
    space: "s11-held",
    server: heldServer,
    root: "/tmp/s11-held",
    mode: "open",
    tlsRequired: true,
    origin: "up",
    ts: new Date(0).toISOString(),
  });
  const heldT: MeshTarget = {
    ...T,
    space: "s11-held",
    server: heldServer,
    root: "/tmp/s11-held",
    mode: "open",
    tlsRequired: true,
    source: "registry",
    origin: "up",
  };
  const heldR = await preflightTarget(heldT);
  check(
    "S11 held-open TLS peer: preflightTarget → slow-link, prune:false (#851 cell a)",
    !heldR.ok && heldR.kind === "slow-link" && heldR.prune === false,
    heldR,
  );
  check(
    "S11 held-open TLS peer: registry entry still present (#851 cell a)",
    loadMeshes().some((m) => m.space === "s11-held"),
    loadMeshes(),
  );
  check(
    "S11 held-open TLS peer: rendered sentence names no CA (#851 cell d)",
    (() => {
      const msg = preflightMessage("slow-link", heldT, false);
      return !/CA|certificate|trust/i.test(msg) && msg.includes("registry entry was kept");
    })(),
    preflightMessage("slow-link", heldT, false),
  );
  held.close();
}

// ── S12 raw off-registry preflight (#709): reachableOrThrow re-probes at the confirm budget ────────
// before condemning a slow-but-live broker, and the timeout sentence names a budget actually spent.
{
  const { createServer } = await import("node:net");
  const slowRawSrv = createServer((sock) => {
    sock.on("error", () => { /* client tears down on its own error; not a test failure */ });
    setTimeout(() => {
      try {
        sock.write('INFO {"server_id":"s12","version":"2.12.0","proto":1,"headers":true,"max_payload":1048576}\r\n');
      } catch { /* client gone */ }
    }, 1_500);
    sock.on("data", (chunk: Buffer) => {
      if (chunk.includes("PING")) {
        try { sock.write("PONG\r\n"); } catch { /* client gone */ }
      }
    });
  });
  const slowRawPort = await new Promise<number>((resolve) => {
    slowRawSrv.listen(0, "127.0.0.1", () => resolve((slowRawSrv.address() as { port: number }).port));
  });
  const slowRaw = `nats://127.0.0.1:${slowRawPort}`;

  const t12a0 = Date.now();
  let s12aOk = false;
  try {
    await reachableOrThrow(slowRaw, {});
    s12aOk = true;
  } catch { /* checked below */ }
  const s12aElapsed = Date.now() - t12a0;
  check(
    "S12 delayed-INFO plain peer: reachableOrThrow resolves through the confirm probe (#709)",
    s12aOk,
  );
  check(
    "S12 delayed-INFO plain peer: took >1s (the confirm probe engaged, #709)",
    s12aElapsed >= 1_400,
    { s12aElapsed },
  );
  slowRawSrv.close();

  const heldRawSrv = createServer((sock) => {
    sock.on("error", () => { /* client resets when its own probe budget expires; not a test failure */ });
    // Accept TCP; never write, never close.
  });
  const heldRawPort = await new Promise<number>((resolve) => {
    heldRawSrv.listen(0, "127.0.0.1", () => resolve((heldRawSrv.address() as { port: number }).port));
  });
  const heldRaw = `nats://127.0.0.1:${heldRawPort}`;

  const t12b0 = Date.now();
  let s12bMsg: string | undefined;
  try {
    await reachableOrThrow(heldRaw, {});
  } catch (e) {
    s12bMsg = e instanceof ConnectRefusal ? e.message : undefined;
  }
  const s12bElapsed = Date.now() - t12b0;
  check(
    "S12 held-open plain peer: a peer that took the connection and never greets is not answering, not unreachable (the gate still requires the greeting on a socket it owns, #2156)",
    s12bMsg !== undefined && s12bMsg.includes("is not answering") && s12bMsg.includes("did not complete within") && !s12bMsg.includes("can't reach a broker"),
    s12bMsg,
  );
  check(
    "S12 held-open plain peer: elapsed at least 8s (the confirm budget was spent inside the gate, #709)",
    s12bElapsed >= 8_000,
    { s12bElapsed },
  );
  heldRawSrv.close();

  const t12c0 = Date.now();
  let s12cMsg: string | undefined;
  try {
    await reachableOrThrow(DEAD, {});
  } catch (e) {
    s12cMsg = e instanceof ConnectRefusal ? e.message : undefined;
  }
  const s12cElapsed = Date.now() - t12c0;
  check(
    "S12 dead port: the raw refusal still says the broker can't be reached at that address and spends no confirm budget (#709)",
    s12cMsg !== undefined && s12cMsg.includes(`can't reach a broker at ${DEAD}`) && s12cMsg.includes("check that address and that a broker runs there"),
    s12cMsg,
  );
  check(
    "S12 dead port: elapsed under 2s (#709)",
    s12cElapsed < 2_000,
    { s12cElapsed },
  );

  // A broker still accepts a credential until the last second of its life ends, so a credential
  // that has passed its own expiry is refused without a dial. A peer that takes any CONNECT stands
  // in for that broker.
  let lenientDials = 0;
  const lenientSrv = createServer((sock) => {
    lenientDials++;
    sock.on("error", () => { /* client tears down after its probe; not a test failure */ });
    sock.write('INFO {"server_id":"s12d","version":"2.12.0","proto":1,"headers":true,"max_payload":1048576,"auth_required":true,"nonce":"bm9uY2U"}\r\n');
    sock.on("data", (d: Buffer) => {
      if (d.includes("PING")) {
        try { sock.write("PONG\r\n"); } catch { /* client gone */ }
      }
    });
  });
  const lenientPort = await new Promise<number>((resolve) => {
    lenientSrv.listen(0, "127.0.0.1", () => resolve((lenientSrv.address() as { port: number }).port));
  });
  const lenient = `nats://127.0.0.1:${lenientPort}`;
  const { createSpaceAuth, mintCreds, newIdentity } = await import("@cotal-ai/core");
  const s12dAuth = await createSpaceAuth("s12d");
  const current = await mintCreds(s12dAuth, newIdentity(), "observer", { expiresInSeconds: 600 });
  const brief = await mintCreds(s12dAuth, newIdentity(), "observer", { expiresInSeconds: 1 });
  let s12dControl = true;
  try { await reachableOrThrow(lenient, { creds: current }); } catch { s12dControl = false; }
  check("S12 control: a peer that takes any CONNECT accepts a current credential", s12dControl && lenientDials > 0, { lenientDials });
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  const dialsBefore = lenientDials;
  let s12d: InstanceType<typeof ConnectRefusal> | undefined;
  try { await reachableOrThrow(lenient, { creds: brief }); } catch (e) { s12d = e instanceof ConnectRefusal ? e : undefined; }
  check(
    "S12 expired credential: refused AUTH_REQUIRED as credential death before any dial, where the broker would still take it",
    s12d?.code === "AUTH_REQUIRED" && s12d.message.includes("credential EXPIRED at") && lenientDials === dialsBefore,
    { code: s12d?.code, message: s12d?.message, dials: lenientDials - dialsBefore },
  );
  lenientSrv.close();
}

// ── One sweep per control resolve (#3872) ────────────────────────────────────────────────────────
// `beta` is a bystander that only a registry sweep dials, so its dial count is the sweep count. The
// selected space and a named `--space` read none, a sweep the caller already took is the verdict the
// whole chain reads, and with nothing selected the mode peek and the connect read one sweep. The cwd
// is `/` so the walk-up can never select a real project once `current` is skipped.
{
  const { createServer } = await import("node:net");
  const greeter = () => new Promise<{ server: string; dials: () => number; close: () => void }>((resolve) => {
    let dials = 0;
    const srv = createServer((sock) => {
      dials++;
      sock.on("error", () => { /* client tears down after its probe; not a test failure */ });
      sock.write('INFO {"server_id":"s3872","version":"2.10.0","proto":1,"headers":true,"jetstream":true,"max_payload":1048576}\r\n');
      sock.on("data", (d) => {
        if (d.toString().includes("PING")) sock.write("PONG\r\n");
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      resolve({ server: `nats://127.0.0.1:${port}`, dials: () => dials, close: () => srv.close() });
    });
  });
  const alpha = await greeter();
  const beta = await greeter();
  for (const m of loadMeshes()) removeMesh(m.space);
  for (const [space, peer] of [["alpha", alpha], ["beta", beta]] as const)
    recordMesh({ space, server: peer.server, root: `/tmp/s3872-${space}`, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  setCurrent("alpha");
  const cwd = process.cwd();
  process.chdir("/");
  const control = (flags: { space?: string; offline?: string[] }) =>
    resolveControlTarget(flags, "control-caller-privileged", undefined, { onRefusal: "throw" });

  let before = beta.dials();
  const spaceless = await control({});
  check(
    "a space-less control resolve of the selected space dials no other recorded broker",
    spaceless.space === "alpha" && beta.dials() - before === 0,
    { space: spaceless.space, sweeps: beta.dials() - before },
  );
  before = beta.dials();
  const command = await resolveTargetOrThrow({});
  check(
    "...and so does a command's space-less resolve of it",
    command.space === "alpha" && beta.dials() - before === 0,
    { space: command.space, sweeps: beta.dials() - before },
  );
  before = beta.dials();
  const named = await control({ space: "alpha" });
  check(
    "a named --space control resolve sweeps nothing",
    named.space === "alpha" && beta.dials() - before === 0,
    { space: named.space, sweeps: beta.dials() - before },
  );
  // A selected space stays the target while its broker is down, so the handed-in sweep is read with
  // nothing selected.
  clearCurrent();
  before = alpha.dials();
  const handed = await control({ offline: ["alpha"] });
  check(
    "a control resolve reads the sweep its caller handed in: the mesh it marks offline is skipped and never dialed",
    handed.space === "beta" && alpha.dials() - before === 0,
    { space: handed.space, alphaDials: alpha.dials() - before },
  );
  // With nothing selected the resolve picks among the running meshes, so it sweeps. `gamma` takes
  // every connection and drops it, so it is offline and alpha is the one running mesh; its dials for
  // one explicit sweep are counted first.
  let gammaDials = 0;
  const dropper = createServer((sock) => { gammaDials++; sock.on("error", () => { /* the probe sees the drop */ }); sock.destroy(); });
  const gamma = await new Promise<string>((resolve) => dropper.listen(0, "127.0.0.1", () => resolve(`nats://127.0.0.1:${(dropper.address() as { port: number }).port}`)));
  removeMesh("beta");
  recordMesh({ space: "gamma", server: gamma, root: "/tmp/s3872-gamma", mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  before = gammaDials;
  await pruneStaleMeshes();
  const perSweep = gammaDials - before;
  before = gammaDials;
  const picked = await control({});
  check(
    "with nothing selected, a space-less control resolve sweeps the registry once: its mode peek and its connect read one sweep (#3872)",
    picked.space === "alpha" && perSweep > 0 && gammaDials - before === perSweep,
    { space: picked.space, perSweep, dials: gammaDials - before },
  );
  removeMesh("gamma");
  process.chdir(cwd);
  alpha.close();
  beta.close();
  dropper.close();
}

rmSync(home, { recursive: true, force: true });
console.log(`\npreflight (workspace) smoke: ${pass} checks passed`);
process.exit(0);
