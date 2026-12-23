/** `cotal artifacts store` and a direct store as an operator meets them, through the real CLI against a
 * real stack and the reference direct store (a test double) on loopback.
 *
 * The install: before the store is installed, a space bound to it stops the delivery daemon with the
 * named refusal, and `show` still checks the stored bytes against the bind record; `cotal ext add` of the package records what it provides; `cotal up --serve artifacts`
 * loads it from the extension manifest and binds; an agent puts and another fetches by link; the bytes
 * sit in the store.
 *
 * Then `show` and `unbind`: show with no binding; show of a bound store with its settings, the bind
 * record's kinds and the daemon serving; unbind refused while the direct store holds live artifacts
 * (CONFLICT) and while jetstream does, on the way back; unbind with nothing live, after which show names
 * the kept material from the retained record alone; `adopt` on an index whose rows carry no tag, which the
 * next start acts on; the lock (R10); the mesh down and a silent daemon
 * (R6); an open space (R11); a never-started space; and the `--json` envelope.
 *
 * The binding is written through `writeArtifactStoreBound`, as a provisioner writes it. Uses a private
 * home and root on allocated loopback ports and starts no agents (`--no-manager`). Needs nats-server on
 * PATH. Run: pnpm smoke:artifacts-store-cli:live */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Kvm } from "@nats-io/kv";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, CotalEndpoint, DEV_OWNER, artifactAttachBucket, artifactPossessBucket, artifactReserveBucket, confirmAttach, fetchArtifact, idFromCreds, mintCreds,
  mintLifecycleUid, newIdentity, provisionAgentDurables, putArtifact, scanKvEntries,
} from "@cotal-ai/core";
import {
  ARTIFACT_STORE_BINDING_KIND, DELIVERY_PIDFILE, acquireMaintenanceLock, artifactStoreMaterialKey, canonicalLocalProcessPath, daemonEndpointKey, directMaterialFingerprint, getSpaceAuth, parsePid,
  releaseMaintenanceLock, workspaceSecretStore, writeArtifactStoreBound,
} from "@cotal-ai/workspace";
import { REFERENCE_DIRECT_STORE, REFERENCE_MATERIAL_KIND, ReferenceObjectServer, referenceConfigId, referenceMaterial } from "@cotal-ai/reference-direct-store";
import { assertSmokeSandboxDown, emitSentinel, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { foregroundCliProbe } from "./_foreground-cli-probe.js";

const EXPECTED = 22;
let passed = 0, failed = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`, detail ?? ""); }
};

const wt = resolve(import.meta.dirname, "../../..");
const cliEntry = join(wt, "bin/cotal.ts");
const tsx = import.meta.resolve("tsx");
const base = realpathSync(mkdtempSync(join(tmpdir(), "cotal-store-cli-")));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COTAL_|CLAUDE_|ANTHROPIC_|OPENAI_|JCODE_)/i.test(k)));
const home = join(base, "home"), mesh = join(base, "mesh"), objects = join(base, "objects");
for (const p of [home, mesh, objects, join(mesh, ".cotal"), join(home, "xdg"), join(home, "runtime"), join(home, "machine")]) mkdirSync(p, { recursive: true, mode: 0o700 });
const sandbox = recordSmokeSandbox({ root: mesh, cotalHome: join(home, "machine"), xdgConfigHome: join(home, "xdg") });
const env = { ...cleanEnv, HOME: home, COTAL_HOME: join(home, "machine"), XDG_CONFIG_HOME: join(home, "xdg"), XDG_RUNTIME_DIR: join(home, "runtime"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", npm_config_cache: join(base, "npm-cache"), COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1" };
// No run of this suite reports usage: not the CLI it spawns, nor the agents it runs in this process.
process.env.COTAL_TELEMETRY = "off";
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_HOME = env.COTAL_HOME;
process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
process.env.HOME = env.HOME;
const space = "store-cli";
const server = `nats://127.0.0.1:${await freePort()}`;
const settings = { root: objects, port: await freePort() };
/** The object server's view of the store's folder, for reading what is stored. The daemon runs its own. */
const view = new ReferenceObjectServer(objects);
const cli = (args: string[], ms = 120_000, cwd = mesh) => foregroundCliProbe(cliEntry, tsx, cwd, env, args, ms);
const json = (r: { out: string }) => { try { return JSON.parse(r.out) as Record<string, any>; } catch { return undefined; } };
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let started = false;
const endpoints: CotalEndpoint[] = [];
const printed: string[] = [];
const run = async (args: string[], ms?: number, cwd?: string) => { const r = await cli(args, ms, cwd); printed.push(r.out, r.err); return r; };
const store = () => workspaceSecretStore(mesh);
const entry = (kind: string) => store().get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, kind));
const entries = async () => JSON.stringify(await Promise.all([ARTIFACT_STORE_BINDING_KIND, "store-proof.json", "store-retained.json"].map(entry)));
/** Bind the space as a provisioner does: the bind record, the material, the binding last. */
const bind = async (root = mesh, name = space) => {
  const kinds = [REFERENCE_MATERIAL_KIND];
  const entriesOf = { [REFERENCE_MATERIAL_KIND]: referenceMaterial(settings) };
  await writeArtifactStoreBound(workspaceSecretStore(root), name, { store: REFERENCE_DIRECT_STORE, entries: entriesOf,
    proof: { at: new Date().toISOString(), store: REFERENCE_DIRECT_STORE, configId: referenceConfigId(settings), kinds, fingerprint: directMaterialFingerprint({ kinds, entries: entriesOf })!, level: "bind", outcome: "passed" } });
};
const restart = async (serve = true, clean = false) => {
  assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
  await run(["down", "--yes"], 60_000);
  // A fresh store, so nothing is live: the index and the objects of the space go with the mesh down.
  if (clean) await run(["clean", "store", "--force"], 60_000);
  return run(["up", "--detach", "--server", server, "--space", space, "--no-manager", ...(serve ? ["--serve", "artifacts"] : [])], 240_000);
};

try {
  // ---- the install ----
  const plain = await run(["up", "--detach", "--server", server, "--space", space, "--no-manager"], 180_000);
  started = plain.code === 0;
  await bind();
  const before = await restart();
  check("before the install, a space bound to the direct store stops the delivery daemon with the named refusal",
    started && before.code !== 0 && new RegExp(`no artifact store "${REFERENCE_DIRECT_STORE}" is registered`).test(before.out + before.err), { code: before.code, err: before.err.slice(-600) });

  // Without the store installed, show still checks the stored bytes against the bind record, from the
  // record's own kinds; changed bytes read as not matching. The location needs the store's inspection.
  const materialKey = artifactStoreMaterialKey(space, REFERENCE_DIRECT_STORE, REFERENCE_MATERIAL_KIND);
  const preShow = json(await run(["artifacts", "store", "--json"]))?.result;
  const kept = await store().get(materialKey);
  await store().put(materialKey, JSON.stringify({ root: settings.root, port: settings.port }, null, 1));
  const changedShow = json(await run(["artifacts", "store", "--json"]))?.result;
  await store().put(materialKey, kept!);
  check("without the store installed, show checks the stored bytes from the record's kinds: they match, and other bytes do not; the location is reported unchecked",
    preShow?.lastBindProof?.matchesStored === true && preShow?.lastBindProof?.locationChecked === false && /not installed here/.test(preShow?.settings?.unread ?? "")
      && changedShow?.lastBindProof?.matchesStored === false, { preShow: preShow?.lastBindProof, changed: changedShow?.lastBindProof });

  const built = spawnSync("pnpm", ["--filter", "@cotal-ai/reference-direct-store", "build"], { cwd: wt, encoding: "utf8", shell: process.platform === "win32" });
  const added = await run(["ext", "add", join(wt, "packages", "reference-direct-store")], 300_000);
  check("cotal ext add installs the store's package and records that it provides artifact-store reference-direct",
    built.status === 0 && added.code === 0 && new RegExp(`artifact-store:${REFERENCE_DIRECT_STORE}`).test(added.out + added.err), { build: built.stderr.slice(-300), add: (added.out + added.err).slice(-800) });

  const up = await restart();
  check("cotal up --serve artifacts loads the installed store and binds the endpoint",
    up.code === 0 && /artifacts: registered, bound by the delivery daemon at epoch \d+, ready/.test(up.err), up.err.slice(-800));

  const auth = (await getSpaceAuth(store(), space))!;
  const channel = "work.cli";
  const agent = async (actor: string) => {
    const uid = mintLifecycleUid();
    const provId = newIdentity();
    const prov = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, provId, "provisioner"), channels: [], consume: false, registerPresence: false, watchPresence: false, card: { id: provId.id, name: "prov", role: "provisioner", kind: "agent" } });
    prov.on("error", () => {}); await prov.start(); endpoints.push(prov);
    await provisionAgentDurables(prov, { owner: DEV_OWNER, actor, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const id = newIdentity();
    const creds = await mintCreds(auth, id, "agent", { principal: { owner: DEV_OWNER, actor }, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers: server, creds, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false, card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {}); await ep.start(); endpoints.push(ep);
    return ep;
  };
  const share = async (ep: CotalEndpoint, bytes: Uint8Array) => {
    const put = await putArtifact(ep, bytes, { name: "f.bin", mediaType: "application/octet-stream" });
    const post = await ep.multicastWithAck("f", { channel, parts: [{ kind: "artifact", name: "f.bin", mediaType: "application/octet-stream", digest: put.digest, size: put.size }] });
    await confirmAttach(ep, { digest: put.digest, channel, seq: post.seq });
    return put;
  };
  const alice = await agent("alice"), bob = await agent("bob");
  const bytes = randomBytes(200_000);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const put = await share(alice, bytes);
  const got = await fetchArtifact(bob, digest, channel);
  check("an agent puts and another fetches through the installed store, and the digest verifies",
    put.digest === digest && createHash("sha256").update(got.bytes).digest("hex") === digest.slice(7));
  const stored = view.list("objects/").map((o) => o.key).filter((k) => !k.includes("=proof"));
  check("the bytes sit in the store", stored.length === 1 && stored[0]!.includes(digest.slice(7)), stored);

  // ---- show and unbind on the bound store ----
  const shown = await run(["artifacts", "store", "--json"]);
  const r = json(shown)?.result;
  check("show reports the bound store, its settings, the bind record's kinds matching the stored material, and the daemon serving",
    shown.code === 0 && r?.store === REFERENCE_DIRECT_STORE && r?.settings?.settings?.root === objects && r?.settings?.configId === referenceConfigId(settings)
      && JSON.stringify(r?.lastBindProof?.kinds) === JSON.stringify([REFERENCE_MATERIAL_KIND]) && r?.lastBindProof?.matchesStored === true && r?.daemon?.serveState?.bound === true,
    shown.out.slice(0, 1200));
  check("the --json envelope of show is schema version 1, and carries the store's settings as it reports them but never the stored entry or the record's fingerprint",
    json(shown)?.schemaVersion === 1 && !shown.out.includes(JSON.stringify(referenceMaterial(settings)).slice(1, -1)) && !/"fingerprint"/.test(shown.out), shown.out.slice(0, 400));
  const unbLive = await run(["artifacts", "store", "unbind", "--yes", "--json"]);
  check("unbind while the direct store holds a live artifact is refused, CONFLICT, naming it by configId, and the binding stays",
    unbLive.code === 2 && json(unbLive)?.error?.code === "CONFLICT" && /in a direct store \(configId [0-9a-f]{12}\)/.test(json(unbLive)?.error?.message ?? "")
      && (await entry(ARTIFACT_STORE_BINDING_KIND)) === REFERENCE_DIRECT_STORE, json(unbLive)?.error ?? unbLive.err.slice(-300));
  const noYes = await run(["artifacts", "store", "unbind", "--json"]);
  check("without --yes and with --json, unbind refuses before it asks anything", noYes.code !== 0 && /requires --yes/.test(noYes.out + noYes.err), (noYes.out + noYes.err).slice(-300));

  // R10: another operation holds the root's lock.
  for (const ep of endpoints.splice(0)) await ep.stop().catch(() => {});
  const fresh = await restart(true, true);
  const beforeLocked = await entries();
  const held = acquireMaintenanceLock(mesh, { operation: "smoke" });
  let locked: Awaited<ReturnType<typeof run>>;
  try { locked = await run(["artifacts", "store", "unbind", "--yes", "--json"]); } finally { releaseMaintenanceLock(held); }
  check("with the root's lock held by another operation, an unbind that passed its checks refuses LIFECYCLE_BLOCKED and writes nothing",
    fresh.code === 0 && locked.code === 2 && json(locked)?.error?.code === "LIFECYCLE_BLOCKED" && /holds this root/.test(json(locked)?.error?.message ?? "") && (await entries()) === beforeLocked,
    json(locked)?.error ?? locked.err.slice(-300));

  // Nothing live: unbind passes, and show names the kept material from the retained record alone.
  const unbound = await run(["artifacts", "store", "unbind", "--yes"]);
  const after = json(await run(["artifacts", "store", "--json"]))?.result;
  check("unbind with nothing live passes and prints how to apply it; show then reports jetstream and the store's material as kept, from the retained record",
    unbound.code === 0 && /Apply it|next `cotal up`/.test(unbound.out + unbound.err) && after?.store === "jetstream" && after?.kept?.store === REFERENCE_DIRECT_STORE
      && JSON.stringify(after?.kept?.kinds) === JSON.stringify([REFERENCE_MATERIAL_KIND]) && after?.kept?.inUse === false && (await entry(ARTIFACT_STORE_BINDING_KIND)) === undefined,
    { out: (unbound.out + unbound.err).slice(-300), after });
  const again = await run(["artifacts", "store", "unbind", "--yes", "--json"]);
  check("unbind with no binding reports a no-op", again.code === 0 && json(again)?.outcome === "no-op", json(again) ?? again.err.slice(-300));

  // On jetstream with a live artifact, a direct binding restarts refused, and unbind (back) is a no-op
  // on the binding but the daemon names the fix.
  const js = await restart();
  const carol = await agent("carol");
  const before2 = await share(carol, randomBytes(5000));

  // An index from a release that did not tag its rows: each row stored again without its tag.
  const sweeper = await mintCreds(auth, newIdentity(), "artifact-sweeper");
  const nc = await connect({ servers: server, authenticator: credsAuthenticator(new TextEncoder().encode(sweeper)), inboxPrefix: `_INBOX_${idFromCreds(sweeper)}` });
  try {
    for (const name of [artifactPossessBucket(space), artifactReserveBucket(space), artifactAttachBucket(space)]) {
      const kv = await new Kvm(nc).open(name);
      for (const e of (await scanKvEntries(kv)).entries) {
        if (e.operation !== "PUT") continue;
        const { auth: _tag, ...row } = e.json<Record<string, unknown>>();
        await kv.put(e.key, JSON.stringify(row));
      }
    }
  } finally { await nc.close(); }
  const unread = await fetchArtifact(carol, before2.digest, channel).then(() => "ok", (e: Error) => e.message);
  const adoptNoYes = await run(["artifacts", "store", "adopt", "--json"]);
  const unasked = await entry("index-adopt.json");
  const asked = await run(["artifacts", "store", "adopt", "--yes", "--json"]);
  const waiting = json(await run(["artifacts", "store", "--json"]))?.result;
  check("adopt needs --yes with --json and writes nothing without it; with it, it records the request, and show says the next start acts on it",
    /unknown digest/.test(unread) && adoptNoYes.code !== 0 && /requires --yes/.test(adoptNoYes.out + adoptNoYes.err) && unasked === undefined
      && asked.code === 0 && json(asked)?.result?.requested === true && waiting?.adoption?.state === "requested",
    { unread, adoptNoYes: (adoptNoYes.out + adoptNoYes.err).slice(-300), unasked, asked: json(asked) ?? asked.err.slice(-300), waiting: waiting?.adoption });
  for (const ep of endpoints.splice(0)) await ep.stop().catch(() => {});
  const adoptedUp = await restart();
  const dave = await agent("dave");
  const readAgain = await fetchArtifact(dave, before2.digest, channel).then(() => "ok", (e: Error) => e.message);
  const adoptedShow = await run(["artifacts", "store", "--plain"]);
  check("after a restart the older file opens, and show reports how many rows were adopted",
    adoptedUp.code === 0 && readAgain === "ok" && /Older index rows adopted \S+: [1-9]\d*\./.test(adoptedShow.out), { up: adoptedUp.err.slice(-300), readAgain, show: adoptedShow.out.slice(-600) });
  await bind();
  const refusedUp = await restart();
  check("a binding to the direct store while jetstream holds a live artifact: the daemon refuses artifacts and names `cotal artifacts store unbind`",
    js.code === 0 && refusedUp.code !== 0 && /cotal artifacts store unbind --space/.test(refusedUp.out + refusedUp.err), (refusedUp.out + refusedUp.err).slice(-600));
  for (const ep of endpoints.splice(0)) await ep.stop().catch(() => {});

  // A daemon up and not serving artifacts gives no answer: unbind refuses rather than skipping the check.
  const noServe = await restart(false);
  const beforeAnswered = await entries();
  const answered = await run(["artifacts", "store", "unbind", "--yes", "--json"]);
  check("with the daemon up but not serving artifacts, unbind refuses LIFECYCLE_BLOCKED and writes nothing; an unanswered check is never an empty index",
    noServe.code === 0 && answered.code === 2 && json(answered)?.error?.code === "LIFECYCLE_BLOCKED" && (await entries()) === beforeAnswered,
    { up: noServe.err.slice(-300), out: json(answered)?.error ?? answered.err.slice(-300) });

  // R6: the broker up and the delivery daemon gone (killed, as a crash leaves it).
  const deliveryPid = (() => { try { return parsePid(readFileSync(canonicalLocalProcessPath(DELIVERY_PIDFILE, { root: mesh, space }), "utf8")); } catch { return undefined; } })();
  if (deliveryPid !== undefined) process.kill(deliveryPid, "SIGKILL");
  for (let i = 0; i < 100 && deliveryPid !== undefined; i++) { try { process.kill(deliveryPid, 0); await wait(50); } catch { break; } }
  const beforeSilent = await entries();
  const silent = await run(["artifacts", "store", "unbind", "--yes", "--json"], 180_000);
  check("with the broker up and the delivery daemon not answering, unbind refuses LIFECYCLE_BLOCKED and writes nothing",
    deliveryPid !== undefined && silent.code === 2 && json(silent)?.error?.code === "LIFECYCLE_BLOCKED" && /does not answer/.test(json(silent)?.error?.message ?? "") && (await entries()) === beforeSilent,
    { deliveryPid, out: json(silent)?.error ?? silent.err.slice(-300) });

  // R6: the mesh down.
  assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
  await run(["down", "--yes"], 60_000);
  const down = await run(["artifacts", "store", "unbind", "--yes", "--json"]);
  check("with the mesh down, unbind refuses LIFECYCLE_BLOCKED (the index cannot be asked) and writes nothing",
    down.code === 2 && json(down)?.error?.code === "LIFECYCLE_BLOCKED" && /cannot say what/.test(json(down)?.error?.message ?? ""), json(down)?.error ?? down.err.slice(-300));

  // A space prepared and never started: show and unbind work with no daemon.
  const freshRoot = join(base, "fresh");
  mkdirSync(freshRoot, { recursive: true, mode: 0o700 });
  const created = await run(["space", "create", "store-fresh", "--root", freshRoot], 60_000, freshRoot);
  await bind(freshRoot, "store-fresh");
  const freshShow = json(await run(["artifacts", "store", "--json"], 60_000, freshRoot))?.result;
  const freshUnbind = await run(["artifacts", "store", "unbind", "--yes", "--json"], 60_000, freshRoot);
  check("a never-started space: show reports the binding and its record, and unbind takes it back with no daemon",
    created.code === 0 && freshShow?.store === REFERENCE_DIRECT_STORE && JSON.stringify(freshShow?.lastBindProof?.kinds) === JSON.stringify([REFERENCE_MATERIAL_KIND]) && freshUnbind.code === 0,
    { created: created.err.slice(-300), freshShow, unbind: (freshUnbind.out + freshUnbind.err).slice(-300) });

  // R11: an open space has no artifact store.
  const openRoot = join(base, "open");
  mkdirSync(openRoot, { recursive: true, mode: 0o700 });
  const openUp = await run(["up", "--open", "--detach", "--server", `nats://127.0.0.1:${await freePort()}`, "--space", "store-open", "--no-manager"], 180_000, openRoot);
  const openShow = await run(["artifacts", "store", "--json"], 60_000, openRoot);
  await run(["down", "--yes"], 60_000, openRoot);
  check("an open space is refused UNSUPPORTED", openUp.code === 0 && openShow.code === 2 && json(openShow)?.error?.code === "UNSUPPORTED", { up: openUp.err.slice(-300), show: json(openShow)?.error ?? openShow.err.slice(-300) });

  const bindWord = await run(["artifacts", "store", "bind", "--json"]);
  const everything = printed.join("\n");
  check("the CLI has no bind subcommand, and nothing it printed carries a signed link",
    bindWord.code === 1 && json(bindWord)?.error?.code === "USAGE_INVALID" && /no subcommand "bind"; it takes show, unbind or adopt/.test(json(bindWord)?.error?.message ?? "") && !/[?&]s=[A-Za-z0-9_-]{20}/.test(everything),
    { code: bindWord.code, bind: (bindWord.out + bindWord.err).slice(-300), link: /.{0,80}[?&]s=[A-Za-z0-9_-]{20}.{0,20}/.exec(everything)?.[0] });
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  if (started) {
    assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
    await cli(["down", "--yes"], 60_000).catch(() => undefined);
  }
}
console.log(`artifacts-store-cli: ${passed} passed, ${failed} failed`);
emitSentinel({ cells: passed + failed, passed, failed });
if (failed > 0 || passed !== EXPECTED) { if (passed + failed !== EXPECTED) console.error(`expected ${EXPECTED} cells, ran ${passed + failed}`); process.exitCode = 1; }
