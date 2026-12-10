/**
 * LIVE: a folder an earlier release started keeps its own launcher after a normal `down`, and a
 * refused controller `up` leaves its folder unchanged.
 *
 *  1. Legacy root. An unprepared folder started with `up --server` takes the retained launcher and
 *     writes no stack journal. After `down` removes its registration, `space create` refuses
 *     CONFLICT and names `cotal up`, and plain `up` starts it again at its own address with the same
 *     store and account identity, still with no stack journal.
 *  2. Controller root without its registration. After `down` and `space forget`, `up` refuses
 *     TARGET_UNAVAILABLE (exit 2), and after `space add --force` it refuses CONFLICT (exit 2, not 3).
 *     Neither writes the stack journal, `server.conf` or a new service instance record.
 *  3. Open legacy root deployed from a manifest. It holds no account, so after `down` its plain `up`
 *     starts it again as the manifest's space, not as `main`. With a broker configuration that names
 *     no space, as an earlier release rendered, its fresh team summary names it. A later plain open
 *     start of another space there names that one, and the next plain `up` starts it.
 *  4. Open legacy root started with `up --open --space`. After `down` its plain `up` starts it again
 *     as that space, at its own address, and starts no `main`, and so does a restart that names that
 *     address with `--server`, which says the mode it started in. The named reset previews that
 *     cannot select the stopped root point to the matching cleanup previews, not deletion.
 *
 * Sandboxes COTAL_HOME and the project roots. Run: pnpm smoke:legacy-root-upgrade:live
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox, type SmokeSandboxAnchor } from "@cotal-ai/smoke-kit";

const WT = resolve(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
const TSX_IMPORT = import.meta.resolve("tsx");
const home = mkdtempSync(join(tmpdir(), "cotal-legacy-root-"));
const configDir = join(home, "xdg");
// The CLI children must not inherit a managed session's mesh identity from whatever runs this
// suite; they get only the private home and the values set below.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
// Set before the stores are imported; they read COTAL_HOME on each call.
process.env.COTAL_HOME = home;
const env = { ...process.env, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" };
const { serviceInstances } = await import("../src/lib/service-instances.js");
const { findMesh, loadManagerInstanceIdentity, loadManagerSiblingIdentities } = await import("@cotal-ai/workspace");

const { check, finish } = createSuite();
const anchors = new Map<string, SmokeSandboxAnchor>();
const roots: string[] = [];

type Envelope = { outcome: string; target?: { space?: string; root?: string }; error?: { code: string; message: string; remedy?: string }; result?: Record<string, unknown> };
type Run = { status: number | null; stdout: string; stderr: string; env?: Envelope };
const cli = (cwd: string, ...args: string[]): Run => {
  const options = { cwd, env, encoding: "utf8" as const, timeout: 180_000 };
  assertSmokeSandboxDown(anchors.get(cwd), args, options);
  const run = spawnSync(process.execPath, ["--import", TSX_IMPORT, CLI, ...args], options);
  let parsed: Envelope | undefined;
  try { parsed = JSON.parse(run.stdout) as Envelope; } catch { parsed = undefined; }
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, env: parsed };
};
const shown = (run: Run) => ({ status: run.status, error: run.env?.error, out: run.stdout.slice(-1000), err: run.stderr.slice(-1500) });
const digest = (path: string) => existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "absent";
const accountFiles = (root: string) => readdirSync(join(root, ".cotal", "auth")).filter((name) => name.startsWith("account.")).sort();
type AccountRecord = { space: string; account: { pub: string; seed: string; jwt: string; signingPub: string; signingSeed: string } };
type AccountClaim = { sub: string; iss: string; iat?: number; jti?: string; nats: { signing_keys?: unknown; revocations?: Record<string, number> } & Record<string, unknown> } & Record<string, unknown>;
const accountRecords = (root: string) => new Map(accountFiles(root).map((name) => [name, JSON.parse(readFileSync(join(root, ".cotal", "auth", name), "utf8")) as AccountRecord]));
const claimOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")) as AccountClaim;
/** The claim without what a takeover's broker revocation re-signs: its revocations, issue time and id. */
const withoutRevocations = (claim: AccountClaim) => {
  const rest = structuredClone(claim);
  delete rest.iat;
  delete rest.jti;
  delete rest.nats.revocations;
  return rest;
};
/** Every account record keeps its identity, and its claim differs only by revocations of `persisted` keys, at most
 *  three, as a Manager takeover adds them at the broker (SPEC 13.1). */
const accountIdentityKept = (before: Map<string, AccountRecord>, after: Map<string, AccountRecord>, persisted: readonly string[]) =>
  JSON.stringify([...after.keys()]) === JSON.stringify([...before.keys()]) && [...before].every(([name, b]) => {
    const a = after.get(name)!;
    const bc = claimOf(b.account.jwt), ac = claimOf(a.account.jwt);
    const added = Object.keys(ac.nats.revocations ?? {}).filter((k) => !(k in (bc.nats.revocations ?? {})));
    return a.space === b.space && a.account.pub === b.account.pub && a.account.seed === b.account.seed
      && a.account.signingPub === b.account.signingPub && a.account.signingSeed === b.account.signingSeed
      && ac.sub === bc.sub && ac.iss === bc.iss && JSON.stringify(ac.nats.signing_keys) === JSON.stringify(bc.nats.signing_keys)
      && JSON.stringify(withoutRevocations(ac)) === JSON.stringify(withoutRevocations(bc))
      && Object.entries(bc.nats.revocations ?? {}).every(([k, at]) => (ac.nats.revocations ?? {})[k] !== undefined && ac.nats.revocations![k]! >= at)
      && added.length <= 3 && added.every((k) => persisted.includes(k));
  });
// Project roots sit beside COTAL_HOME, never inside it.
const folder = (name: string) => {
  const root = mkdtempSync(join(tmpdir(), `cotal-legacy-root-${name}-`));
  // An empty marker keeps root discovery inside the fixture without preparing a space.
  mkdirSync(join(root, ".cotal"), { mode: 0o700 });
  roots.push(root);
  return root;
};
const anchor = (root: string) => anchors.set(root, recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir }));

process.on("exit", () => { for (const path of [home, ...roots]) rmSync(path, { recursive: true, force: true }); });

try {
  // 1. A legacy root after a normal down, and the `space create` remedy there.
  {
    const space = "legacy1";
    const root = folder(space);
    const server = `nats://127.0.0.1:${await freePort()}`;
    const first = cli(root, "up", "--server", server, "--space", space);
    anchor(root);
    check("an unprepared folder starts on the retained launcher", first.status === 0, shown(first));
    check("the retained launcher writes no stack journal", !existsSync(join(root, ".cotal", "stack-controller.json")));
    const store = digest(join(root, ".cotal", "store.id"));
    const accounts = accountRecords(root);
    const persisted = [loadManagerInstanceIdentity(root, space)?.serveIdentity.id, loadManagerSiblingIdentities(root, space)?.goalWriter.id, loadManagerSiblingIdentities(root, space)?.sessionLedger.id]
      .filter((k): k is string => k !== undefined);
    const stopped = cli(root, "down", "--yes");
    check("down stops it and removes its registration", stopped.status === 0 && findMesh(space) === undefined, shown(stopped));

    const create = cli(home, "space", "create", space, "--root", root, "--json");
    check("space create refuses CONFLICT and names cotal up", create.status === 2 && create.env?.error?.code === "CONFLICT" && Boolean(create.env.error.remedy?.includes("cotal up")), shown(create));
    const again = cli(root, "up", "--space", space);
    check("plain up starts the stopped legacy root again", again.status === 0, shown(again));
    // Its registration went with the down, so the address comes from the broker configuration it
    // rendered, never the default one.
    check("it starts again at its own address", findMesh(space)?.server === server && again.stdout.includes(`as it last ran: ${server}`), shown(again));
    check("it still has no stack journal", !existsSync(join(root, ".cotal", "stack-controller.json")));
    check("its store identity is unchanged", digest(join(root, ".cotal", "store.id")) === store);
    check("its account identity is unchanged; only the takeover's revocations were added", accountIdentityKept(accounts, accountRecords(root), persisted), { persisted });
    const last = cli(root, "down", "--yes");
    check("down stops it again", last.status === 0, shown(last));
  }

  // 2. A controller root whose registration is gone, then hand-added.
  {
    const space = "ctl1";
    const root = folder(space);
    const server = `nats://127.0.0.1:${await freePort()}`;
    const created = cli(home, "space", "create", space, "--root", root, "--json");
    check("space create prepares the controller root", created.status === 0, shown(created));
    anchor(root);
    const started = cli(root, "up", "--server", server, "--no-manager", "--json");
    check("up starts the controller stack", started.status === 0, shown(started));
    const stopped = cli(root, "down", "--yes", "--json");
    check("down --yes stops it", stopped.status === 0, shown(stopped));
    const forgot = cli(home, "space", "forget", space, "--json");
    check("space forget removes its prepared record", forgot.status === 0, shown(forgot));

    const journal = join(root, ".cotal", "stack-controller.json"), conf = join(root, ".cotal", "auth", "server.conf");
    const snapshot = () => JSON.stringify({ journal: digest(journal), conf: digest(conf), instances: serviceInstances(space).map((row) => `${row.name}:${row.record.revision}`).sort() });
    const before = snapshot();
    const unregistered = cli(root, "up", "--json");
    check("up without a registration refuses TARGET_UNAVAILABLE, exit 2", unregistered.status === 2 && unregistered.env?.error?.code === "TARGET_UNAVAILABLE", shown(unregistered));
    check("that refusal wrote no journal, server.conf or instance record", snapshot() === before, { before, after: snapshot() });

    const added = cli(home, "space", "add", space, "--server", server, "--root", root, "--force", "--yes", "--json");
    check("space add --force records a manual registration", added.status === 0, shown(added));
    const manual = cli(root, "up", "--json");
    check("up over a manual registration refuses CONFLICT, exit 2, not an unknown outcome", manual.status === 2 && manual.env?.error?.code === "CONFLICT", shown(manual));
    check("that refusal wrote nothing either", snapshot() === before, { before, after: snapshot() });
    cli(home, "space", "forget", space, "--json");
  }

  // 3. An open root deployed from a manifest, after a normal down.
  {
    const space = "openmf1";
    const root = folder(space);
    const server = `nats://127.0.0.1:${await freePort()}`;
    writeFileSync(join(root, "cotal.yaml"), `apiVersion: cotal/v1\nkind: Mesh\nspace: ${space}\nbroker: { servers: "${server}" }\nchannels:\n  general: {}\n`);
    const first = cli(root, "up", "-f", "cotal.yaml", "--open", "--no-manager");
    anchor(root);
    check("an unprepared folder deploys an open manifest on the retained launcher", first.status === 0 && findMesh(space)?.mode === "open", shown(first));
    const stopped = cli(root, "down", "--yes");
    check("down stops the open root and removes its registration", stopped.status === 0 && findMesh(space) === undefined, shown(stopped));
    const conf = join(root, ".cotal", "server-open.conf");
    const named = readFileSync(conf, "utf8");
    check("the open broker configuration names its space", named.includes(`# space key: ${Buffer.from(space).toString("hex")}\n`), named);
    writeFileSync(conf, named.replace(/^# space key: .*\n/m, ""), { mode: 0o600 });
    const again = cli(root, "up", "--no-manager");
    check("with a configuration that names no space, plain up starts the manifest's space, open, at its own address, and starts no main",
      again.status === 0 && findMesh(space)?.server === server && findMesh(space)?.mode === "open" && findMesh("main") === undefined && again.stdout.includes(`Mesh: ${space}`), shown(again));
    check("down stops the manifest's space", cli(root, "down", "--yes").status === 0);
    const other = "openmf2";
    const plain = cli(root, "up", "--open", "--space", other, "--server", server, "--no-manager");
    check("a plain open start of another space at that root starts it", plain.status === 0 && findMesh(other)?.mode === "open", shown(plain));
    check("down stops it", cli(root, "down", "--yes").status === 0);
    const latest = cli(root, "up", "--no-manager");
    check("plain up starts the space that last ran there, over the older manifest's summary",
      latest.status === 0 && findMesh(other)?.server === server && findMesh(space) === undefined && latest.stdout.includes(`Mesh: ${other}`), shown(latest));
    const last = cli(root, "down", "--yes");
    check("down stops the open root again", last.status === 0, shown(last));
  }

  // 4. An open root started with --space and no manifest, after a normal down.
  {
    const space = "openplain1";
    const root = folder(space);
    const server = `nats://127.0.0.1:${await freePort()}`;
    const first = cli(root, "up", "--open", "--space", space, "--server", server, "--no-manager");
    anchor(root);
    check("an unprepared folder starts an open space on the retained launcher", first.status === 0 && findMesh(space)?.mode === "open", shown(first));
    const stopped = cli(root, "down", "--yes");
    check("down stops it and removes its registration", stopped.status === 0 && findMesh(space) === undefined, shown(stopped));
    const store = join(root, ".cotal", "nats", "jetstream");
    for (const [kind, target] of [["store", "store"], ["space", "all"]] as const) {
      const preview = cli(root, "reset", kind, space, "--dry-run", "--plain");
      const command = `cotal clean ${target} --dry-run`;
      const text = preview.stdout + preview.stderr;
      const suggested = /run `([^`]+)` from that root/.exec(text)?.[1];
      check(`reset ${kind} preview refuses and names ${command} from the legacy root`,
        preview.status === 2 && text.includes("TARGET_NOT_FOUND") && suggested === command
          && text.includes("adding --store-dir <dir> if it used a custom store") && !text.includes("--force") && existsSync(store), shown(preview));
      if (suggested === command) {
        const clean = cli(root, ...suggested.split(" ").slice(1));
        check(`${command} lists the store and leaves it intact`,
          clean.status === 0 && /would remove \.cotal\/nats \(JetStream store: .*\bjetstream\b/.test(clean.stdout) && existsSync(store), shown(clean));
      }
      const apply = cli(root, "reset", kind, space, "--yes", "--json");
      check(`reset ${kind} apply still refuses with the force cleanup for the legacy root`,
        apply.status === 2 && apply.env?.error?.code === "TARGET_NOT_FOUND"
          && Boolean(apply.env.error.remedy?.includes(`run \`cotal clean ${target} --force\` from that root`)) && existsSync(store), shown(apply));
    }
    const again = cli(root, "up", "--no-manager");
    check("plain up starts that space again, open, at its own address, and starts no main",
      again.status === 0 && findMesh(space)?.server === server && findMesh(space)?.mode === "open" && findMesh("main") === undefined && again.stdout.includes(`Mesh: ${space}`), shown(again));
    check("down stops it again", cli(root, "down", "--yes").status === 0);
    // NAMING THE ADDRESS DOES NOT CHANGE THE MODE. `--server` says where the broker listens, not
    // whether it authenticates, and reading the two off one condition brought this root back in
    // static auth, with a delivery daemon and no line about it, whenever a restart pinned the
    // address it already ran on.
    const pinned = cli(root, "up", "--server", server, "--no-manager");
    check("a restart naming the address it already ran on starts it open again, and says the mode it started in",
      pinned.status === 0 && findMesh(space)?.mode === "open" && pinned.stdout.includes("starting this folder's stopped stack in the mode it last ran: open"), shown(pinned));
    const last = cli(root, "down", "--yes");
    check("down stops the restarted open root", last.status === 0, shown(last));
  }
  // A folder-named open space keeps its registration after a clean down.
  {
    const parent = folder("retained");
    const space = "gamma";
    const root = join(parent, space);
    mkdirSync(join(root, ".cotal"), { recursive: true, mode: 0o700 });
    roots.push(root);
    const server = `nats://127.0.0.1:${await freePort()}`;
    anchor(root);
    const started = cli(root, "up", "--detach", "--open", "--space", space, "--server", server);
    check("the folder-named open space starts", started.status === 0, shown(started));
    const stopped = cli(root, "down", "--yes");
    check("down leaves the folder-named registration", stopped.status === 0 && findMesh(space)?.root === root, shown(stopped));
    for (const args of [[space, "--plain"], ["--plain"]]) {
      const selected = cli(parent, "use", ...args);
      check(`use ${args.join(" ")} shows the completed stop and restart root`, selected.status === 0 && selected.stdout.includes("stopped; its last operation, `cotal down`, completed") && selected.stdout.includes(`start it again with \`cotal up\` in ${root}`), shown(selected));
    }
    const selection = cli(parent, "use", "--json");
    check("use JSON reports both the retained registration and the completed stop", selection.status === 0 && selection.env?.result?.currentRecorded === true && selection.env.result.preparedRoot === root && selection.env.result.preparedState === "stopped" && selection.env.result.lastOperation === "`cotal down`, completed", shown(selection));
    for (const address of [server, `${server}/`]) {
      const who = cli(parent, "who", "--server", address, "--json");
      check(`who retains the stopped registration for ${address}`, who.status === 2 && who.env?.target?.space === space && who.env.target.root === root && who.env.error?.code === "TARGET_UNAVAILABLE" && who.env.error.message.includes(`recorded at ${root} but not running`) && who.env.error.remedy === "run `cotal up` there to restart", shown(who));
    }
    const restart = cli(root, "up", "--detach");
    const running = cli(parent, "use", "--json");
    check("up restarts the recorded space and clears the completed stop", restart.status === 0 && running.status === 0 && running.env?.result?.currentRecorded === true && running.env.result.preparedState === null, { restart: shown(restart), running: shown(running) });
    const sent = cli(root, "send", "-c", "audit", "retained-history");
    check("the open space stores history before down", sent.status === 0, shown(sent));
    const stoppedAgain = cli(root, "down", "--yes");
    check("down stops the restarted folder-named space", stoppedAgain.status === 0, shown(stoppedAgain));
    if (process.platform === "linux") {
      const store = join(root, ".cotal", "nats", "jetstream");
      const preview = cli(root, "reset", "space", space, "--dry-run", "--json");
      check("reset space previews the stopped open space without removing its store or registration", preview.status === 0 && preview.env?.result?.applyVerdict !== undefined && existsSync(store) && findMesh(space) !== undefined, shown(preview));
      const applied = cli(root, "reset", "space", space, "--yes", "--json");
      check("named reset removes the stopped open store and registration", applied.status === 0 && applied.env?.result?.localIdentityRemoved === true && applied.env.result.registrationRemoved === true && !existsSync(store) && findMesh(space) === undefined, shown(applied));
    }
  }
} finally {
  for (const root of roots) if (anchors.has(root) && !existsSync(join(root, ".cotal", "stack-controller.json"))) cli(root, "down", "--yes");
}
finish();
