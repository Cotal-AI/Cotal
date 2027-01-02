import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import type { Win32ProcessBinding } from "../src/win32-process.js";

const native = process.platform === "win32";
const root = mkdtempSync(join(homedir(), "connector-retention-win32-"));
const entry = join(realpathSync.native(root), "node_modules", "cotal-ai", "dist", "cotal.js");
const start = "134098765432100000";
const boot = 42;
let passed = 0;
let failed = 0;

async function cell(name: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); console.log(`PASS ${name}`); passed++; }
  catch (error) { console.error(`FAIL ${name}`, error); failed++; }
}

try {
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, "// installed fixture\n");
  const metadata = join(dirname(dirname(entry)), "package.json");
  writeFileSync(metadata, '{"name":"cotal-ai","version":"1.0.0","bin":{"cotal":"./dist/cotal.js"}}');
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  process.env.COTAL_HOME = join(root, "home");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });

  let unreadable: "boot" | "start" | "list" | undefined, listed = [process.pid];
  let writable: string | undefined;
  if (native) {
    // Windows itself answers, except where a cell makes one of its answers fail.
    const Module = (await import("node:module")).default as unknown as { _load(id: string, ...args: unknown[]): unknown };
    const load = Module._load, fails = (what: typeof unreadable): void => { if (unreadable === what) throw new Error(`unreadable ${what}`); };
    Module._load = function (id, ...args) {
      const loaded = load.call(this, id, ...args);
      if (!id.endsWith("creation.node")) return loaded;
      const real = loaded as Win32ProcessBinding;
      return {
        ...real,
        bootId: () => { fails("boot"); return real.bootId(); },
        processes: () => { fails("list"); return real.processes(); },
        pinProcess: (pid: number) => { if (pid !== process.pid) fails("start"); return real.pinProcess(pid); },
      };
    };
  } else {
    // Keep the installed workspace entry points, locks, copies, and child process real on Linux.
    // Substitute the Windows system queries and leave the ACL walk itself in production code.
    const Module = (await import("node:module")).default as unknown as { _load(id: string, ...args: unknown[]): unknown };
    const load = Module._load;
    Module._load = function (id, ...args) {
      // The terminal library loads its program for the named platform, and no cell here opens a terminal.
      if (id.startsWith("@lydell/node-pty-win32-")) return {};
      if (!id.endsWith("creation.node")) return load.call(this, id, ...args);
      return {
        bootId: () => { if (unreadable === "boot") throw new Error("unreadable boot"); return boot; },
        creationToken: (pid: number) => unreadable === "start" && pid !== process.pid ? undefined : start,
        pinProcess: (pid: number) => {
          if (unreadable === "start" && pid !== process.pid) throw new Error("unreadable process");
          return { token: start, exited: () => false, close() {} };
        },
        userSid: () => "self",
        securityInfo: (path: string) => ({ owner: "self", directory: true, reparse: false, dacl: path === writable ? [{ sid: "S-1-5-32-545", type: 0, flags: 0, mask: 2 }] : [] }),
        processes: () => {
          if (unreadable === "list") throw new Error("unreadable list");
          return listed.map((pid) => ({ pid, parent: 0, name: "node.exe" }));
        },
        processTree() {}, accountPath() {}, systemId() {}, scheduledTask() {}, accounting() {}, drain() {}, launch() {}, rootExit() {}, jobProcesses() {}, inJob() {}, terminate() {},
      };
    };
    Object.defineProperty(process, "platform", { value: "win32" });
  }
  const workspace = await import("@cotal-ai/workspace");
  const { claimSnapshotLocks, snapshotUpdateClosure } = await import("../../../implementations/cli/src/lib/update-snapshot.js");
  const { stageExtensions } = await import("../../../implementations/cli/src/lib/extension-stage.js");
  const { runSeed } = await import("../../../implementations/cli/src/seed/reconcile.js");
  const { win32ProcessBinding } = await import("../src/win32-process.js");
  const { processStartToken } = await import("../src/advisory-lock.js");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const exited = once(child, "exit");
  try {
    await once(child, "spawn");
    const pid = child.pid!;
    listed = [process.pid, pid];
    await cell("a fresh Windows process pins the previous connector selection before reconciliation", () => {
      const previousConfig = process.env.XDG_CONFIG_HOME!;
      process.env.XDG_CONFIG_HOME = join(root, "previous-pin");
      try {
        const key = createHash("sha256").update(entry).digest("hex").slice(0, 24);
        const sets = join(process.env.XDG_CONFIG_HOME, "cotal", "installs", key, "sets");
        const prior = join(sets, "0.9.0", "cotal");
        mkdirSync(join(prior, "extensions"), { recursive: true, mode: 0o700 });
        writeFileSync(join(sets, "current.json"), JSON.stringify({ v: 1, entry, version: "0.9.0", root: prior }));
        assert.deepEqual(workspace.connectorInventoryOrigin(), { version: "0.9.0", target: "1.0.0" });
        assert.equal(workspace.pinConnectorConfig(), prior);
        assert.equal(workspace.connectorConfigDir(), prior);
        const holder = join(dirname(prior), "holders");
        assert.ok(readdirSync(holder).some(file => JSON.parse(readFileSync(join(holder, file), "utf8")).root === prior));
      } finally { process.env.XDG_CONFIG_HOME = previousConfig; }
    });
    await cell("W14 legacy Windows selections migrate without moving a held root", () => {
      const previousConfig = process.env.XDG_CONFIG_HOME!;
      process.env.XDG_CONFIG_HOME = join(root, "migration");
      try {
        const key = createHash("sha256").update(entry).digest("hex");
        const sets = join(process.env.XDG_CONFIG_HOME, "cotal", "installs", key, "sets");
        const prior = join(sets, "1.0.0", "cotal");
        mkdirSync(join(prior, "extensions"), { recursive: true, mode: 0o700 });
        writeFileSync(join(prior, "extensions", "proof"), "held legacy graph");
        const record = JSON.stringify({ v: 1, entry, version: "1.0.0", root: prior });
        writeFileSync(join(sets, "current.json"), record);
        writeFileSync(join(dirname(prior), "selection.json"), record);
        assert.equal(workspace.connectorConfigDir(), prior);
        const migrated = workspace.retainConnectorConfig();
        assert.equal(basename(dirname(dirname(dirname(migrated)))), key.slice(0, 24));
        assert.equal(readFileSync(join(migrated, "extensions", "proof"), "utf8"), "held legacy graph");
        assert.equal(readFileSync(join(sets, "current.json"), "utf8"), record);
        assert.equal(readFileSync(join(prior, "extensions", "proof"), "utf8"), "held legacy graph");
      } finally { process.env.XDG_CONFIG_HOME = previousConfig; }
    });
    await cell("W10 initial selection refusal removes the uncommitted lineage", () => {
      const rename = fs.renameSync;
      let directory: string | undefined;
      fs.renameSync = (source, destination) => {
        if (typeof destination === "string" && basename(destination) === "selection.json" && basename(dirname(destination)) === "1.0.0") {
          directory = dirname(destination);
          throw new Error("injected initial selection refusal");
        }
        rename(source, destination);
      };
      syncBuiltinESMExports();
      try { assert.throws(workspace.retainConnectorConfig, /injected initial selection refusal/); }
      finally { fs.renameSync = rename; syncBuiltinESMExports(); }
      assert.ok(directory);
      assert.equal(existsSync(join(dirname(directory), "current.json")), false);
    });
    const seed = () => {
      const selected = workspace.retainConnectorConfig();
      mkdirSync(join(selected, "extensions"), { recursive: true });
      writeFileSync(join(selected, "extensions", "proof"), "original");
      return selected;
    };
    const mutate = () => workspace.withConnectorWrite(async () => {
      const copy = workspace.connectorConfigDir();
      writeFileSync(join(copy, "extensions", "proof"), "new");
      return copy;
    });
    const contents = (path: string) => readFileSync(join(path, "extensions", "proof"), "utf8");
    const reserve = async (name: string, selected: string) => {
      const hold = await workspace.retainConnectorSeat("smoke", name);
      assert.equal(hold.active, true);
      hold.launched(pid);
      const directory = join(dirname(selected), "holders");
      for (const file of readdirSync(directory)) {
        const path = join(directory, file);
        const record = JSON.parse(readFileSync(path, "utf8"));
        if (record.agent === name) return { hold, record, path };
      }
      throw new Error("seat holder was not recorded");
    };
    await cell("W1 repair publishes a sibling and keeps the live seat's original", async () => {
      const selected = seed();
      const { record, hold } = await reserve("live", selected);
      const binding = win32ProcessBinding();
      assert.deepEqual(record.custody, { pid, start: binding.creationToken(pid), boot: String(binding.bootId()) });
      const copy = await mutate();
      assert.equal(dirname(copy), dirname(selected));
      assert.notEqual(copy, selected);
      assert.equal(contents(selected), "original");
      assert.equal(contents(copy), "new");
      assert.equal(workspace.connectorConfigDir(), copy);
      hold.ended();
      await mutate();
      assert.equal(existsSync(selected), false);
    });
    await cell("W2 known PID reuse and a process that Windows doesn't list permit prune", async () => {
      for (const field of ["start", "pid"] as const) {
        const selected = seed();
        const { record, path } = await reserve(field, selected);
        if (field === "pid") record.custody.pid = 2147483647;
        else record.custody.start = String(BigInt(record.custody.start) - 1n);
        writeFileSync(path, JSON.stringify(record));
        await mutate();
        assert.equal(existsSync(selected), false, field);
      }
    });
    await cell("W3 missing custody, another boot number and an unreadable list, process or boot keep the root", async () => {
      for (const missing of ["record", "other boot", "start", "list", "boot"]) {
        const selected = seed();
        const { record, path, hold } = await reserve(String(missing), selected);
        if (missing === "record") delete record.custody.boot;
        else record.custody.boot = String(BigInt(record.custody.boot) - 1n);
        // "start": Windows lists the process, and it can't be opened.
        if (missing === "start" || missing === "list" || missing === "boot") unreadable = missing;
        writeFileSync(path, JSON.stringify(record));
        try { await mutate(); assert.equal(contents(selected), "original", String(missing)); }
        finally { unreadable = undefined; hold.ended(); }
      }
    });
    await cell("W4 inherited update gets a new set and keeps live predecessor", async () => {
      const selected = seed();
      const { hold } = await reserve("predecessor", selected);
      writeFileSync(metadata, '{"name":"cotal-ai","version":"1.0.1","bin":{"cotal":"./dist/cotal.js"}}');
      try {
        await cell("W10 inherited selection refusal preserves earlier lineage", () => {
          const lineage = join(dirname(dirname(selected)), "current.json");
          const previous = readFileSync(lineage, "utf8");
          const rename = fs.renameSync;
          fs.renameSync = (source, destination) => {
            if (destination === join(dirname(lineage), "1.0.1", "selection.json")) throw new Error("injected inheritance refusal");
            rename(source, destination);
          };
          syncBuiltinESMExports();
          try { assert.throws(workspace.inheritConnectorConfig, /injected inheritance refusal/); }
          finally { fs.renameSync = rename; syncBuiltinESMExports(); }
          assert.deepEqual(JSON.parse(readFileSync(lineage, "utf8")), JSON.parse(previous));
        });
        workspace.prepareConnectorConfigForUpdate();
        workspace.inheritConnectorConfig();
        const next = workspace.connectorConfigDir();
        assert.equal(dirname(next), join(dirname(dirname(selected)), "1.0.1"));
        assert.equal(contents(next), "original");
        workspace.pruneRetainedConnectorConfig([]);
        assert.equal(contents(selected), "original");
      } finally { hold.ended(); }
      writeFileSync(metadata, '{"name":"cotal-ai","version":"1.0.0","bin":{"cotal":"./dist/cotal.js"}}');
    });
    await cell("W5 a writable retained root is refused before a write", () => {
      const selected = seed();
      const users = "*S-1-5-32-545";
      if (native) execFileSync("icacls", [selected, "/grant", `${users}:(M)`]);
      else writable = selected;
      try { assert.throws(() => workspace.beginConnectorWrite(), /lets another account write/); }
      finally {
        writable = undefined;
        if (native) execFileSync("icacls", [selected, "/remove:g", users]);
      }
      assert.equal(contents(selected), "original");
    });
    await cell("W6 the Windows advisory lock token is still undefined", () => {
      assert.equal(processStartToken(pid), undefined);
    });
    await cell("W15 Windows connector pin and write locks refuse a foreign writer ACE", () => {
      const selected = seed();
      for (const name of [".connector-pin.lock", ".connector-write.lock"]) {
        const path = join(dirname(selected), name), users = "*S-1-5-32-545";
        writeFileSync(path, JSON.stringify({ pid: process.pid, nonce: "fixture" }));
        if (native) execFileSync("icacls", [path, "/grant", `${users}:(M)`]);
        else writable = path;
        try { assert.throws(() => workspace.beginConnectorWrite(), /connector-(pin|write)\.lock.*lets another account write/); }
        finally { writable = undefined; rmSync(path); }
      }
      assert.equal(workspace.connectorConfigDir(), selected);
    });
    // The file gates read the file's stat before the owner rule is asked, so they hold whoever owns the file: a lock or a
    // record that is a folder (the lock) or has a second link is refused here and never reaches the owner or access list.
    await cell("W16 a connector set lock that is a folder or has a second link is refused", () => {
      const selected = seed();
      const lock = join(dirname(selected), ".connector-pin.lock");
      mkdirSync(lock);
      try { assert.throws(() => workspace.beginConnectorWrite(), /connector set lock is not a private file/); }
      finally { rmSync(lock, { recursive: true }); }
      writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: "fixture" }));
      linkSync(lock, `${lock}.second`);
      try { assert.throws(() => workspace.beginConnectorWrite(), /connector set lock is not a private file/); }
      finally { rmSync(`${lock}.second`); rmSync(lock); }
      assert.equal(workspace.connectorConfigDir(), selected);
    });
    await cell("W17 a connector selection record that has a second link is refused", () => {
      const selected = seed();
      const record = join(dirname(selected), "selection.json");
      const kept = readFileSync(record);
      linkSync(record, `${record}.second`);
      try { assert.throws(() => workspace.beginConnectorWrite(), /connector retention record is not a private file/); }
      finally { rmSync(`${record}.second`); }
      assert.deepEqual(readFileSync(record), kept);
      assert.equal(workspace.connectorConfigDir(), selected);
    });
    await cell("W18 a saved snapshot is not restored when another account can write it or a file in it", () => {
      const previousConfig = process.env.XDG_CONFIG_HOME!;
      process.env.XDG_CONFIG_HOME = join(root, "restore");
      const config = join(process.env.XDG_CONFIG_HOME, "cotal"), saved = join(config, ".update-snapshot-W18"), users = "*S-1-5-32-545";
      const stamps = (from: string) => ["seed", "extensions"].map(name => readFileSync(join(from, name, "stamp"), "utf8"));
      const restore = () => snapshotUpdateClosure(claimSnapshotLocks(saved)).restore();
      let release = () => {};
      try {
        for (const [from, text] of [[config, "live"], [saved, "saved"]] as const) for (const name of ["seed", "extensions"]) {
          mkdirSync(join(from, name), { recursive: true, mode: 0o700 });
          writeFileSync(join(from, name, "stamp"), text);
        }
        workspace.writeUpdateRecovery({ previous: "1.0.0", target: "2.0.0", installed: "2.0.0", phase: "paused", snapshot: saved, reason: "smoke" });
        release = workspace.claimUpdateClosureAccess(true);
        for (const open of [saved, ...["seed", "extensions"].flatMap(name => [join(saved, name), join(saved, name, "stamp")])]) {
          if (native) execFileSync("icacls", [open, "/grant", `${users}:(M)`]);
          else writable = open;
          try { assert.throws(restore, /not private: .*lets another account write/, open); }
          finally {
            writable = undefined;
            if (native && existsSync(open)) execFileSync("icacls", [open, "/remove:g", users]);
          }
          assert.deepEqual([stamps(config), stamps(saved)], [["live", "live"], ["saved", "saved"]], open);
          assert.equal(workspace.readUpdateRecovery()?.renames, undefined, open);
        }
        restore();
        assert.deepEqual(stamps(config), ["saved", "saved"]);
      } finally { release(); workspace.clearUpdateRecovery(); process.env.XDG_CONFIG_HOME = previousConfig; }
    });
    await cell("W8 copy preserves an extension peer junction without symlink privilege", async () => {
      const selected = seed();
      const target = join(root, "peer"), link = join(selected, "extensions", "peer");
      mkdirSync(target);
      symlinkSync(target, link, "junction");
      const binding = (process as unknown as { binding(name: string): { symlink(...args: unknown[]): unknown } }).binding("fs");
      const symlink = binding.symlink;
      const junction = (constants as unknown as { UV_FS_SYMLINK_JUNCTION: number }).UV_FS_SYMLINK_JUNCTION;
      assert.equal(typeof junction, "number");
      binding.symlink = function (...args) {
        if (typeof args[1] === "string" && basename(args[1]) === "peer" && args[2] !== junction)
          throw Object.assign(new Error("creating an ordinary symlink requires privilege"), { code: "EPERM" });
        return symlink.apply(this, args);
      };
      try {
        const copy = await mutate();
        assert.equal(realpathSync.native(join(copy, "extensions", "peer")), realpathSync.native(target));
        await cell("W8 snapshot preserves the peer junction", () => {
          const snapshot = snapshotUpdateClosure(claimSnapshotLocks());
          try { assert.equal(realpathSync.native(join(snapshot.path, "extensions", "peer")), realpathSync.native(target)); }
          finally { snapshot.discard(); }
        });
        await cell("W8 extension staging preserves the peer junction", () => {
          const stage = stageExtensions();
          try { assert.equal(realpathSync.native(join(stage.prefix, "peer")), realpathSync.native(target)); }
          finally { stage.discard(); }
        });
      } finally { binding.symlink = symlink; }
    });
    await cell("W10 lineage publication failure does not move the selection", async () => {
      const selected = seed();
      const lineage = join(dirname(dirname(selected)), "current.json");
      const before = readFileSync(lineage);
      for (const blocked of [lineage, join(dirname(selected), "selection.json")]) {
        const rename = fs.renameSync;
        fs.renameSync = (source, destination) => {
          if (destination === blocked) throw Object.assign(new Error("injected pointer refusal"), { code: "EPERM" });
          rename(source, destination);
        };
        syncBuiltinESMExports();
        try { await assert.rejects(mutate, /injected pointer refusal/); }
        finally { fs.renameSync = rename; syncBuiltinESMExports(); }
        assert.deepEqual(JSON.parse(readFileSync(lineage, "utf8")), JSON.parse(before.toString("utf8")));
        assert.equal(workspace.connectorConfigDir(), selected);
        assert.equal(contents(selected), "original");
      }
    });
    await cell("W19 a config folder open to Users is refused by name, before and after it keeps connectors, and staging passes once the right is gone", () => {
      const previous = process.env.XDG_CONFIG_HOME!;
      process.env.XDG_CONFIG_HOME = join(root, "shared");
      const config = join(process.env.XDG_CONFIG_HOME, "cotal"), users = "*S-1-5-32-545";
      const entries = () => readdirSync(config, { recursive: true }).map(String).sort();
      mkdirSync(config, { recursive: true });
      try {
        for (const [refusing, kept] of [["extension stage", false], ["connector retention path", true]] as const) {
          assert.equal(existsSync(join(config, "installs")), kept);
          const before = entries();
          if (native) execFileSync("icacls", [config, "/grant", `${users}:(WD)`]);
          else writable = config;
          assert.throws(stageExtensions, { message: `${refusing} is not private: ${config} lets another account write. Take that right away from Users (S-1-5-32-545) there and on the folders above it, then try again` });
          if (kept) assert.deepEqual(entries(), before);
          else assert.deepEqual(readdirSync(config), ["installs"], "no scratch folder is left");
          if (native) execFileSync("icacls", [config, "/remove:g", users]);
          else writable = undefined;
          stageExtensions().discard();
        }
      } finally { writable = undefined; process.env.XDG_CONFIG_HOME = previous; }
    });
    await cell("W11 an explicitly writable descendant refuses the copy", async () => {
      const selected = seed();
      const nested = join(selected, "extensions", "dependency"), proof = join(nested, "entry.js");
      mkdirSync(nested);
      writeFileSync(proof, "fixture");
      const users = "*S-1-5-32-545";
      if (native) execFileSync("icacls", [proof, "/grant", `${users}:(M)`]);
      else writable = proof;
      try {
        assert.throws(() => workspace.beginConnectorWrite(), /entry\.js.*lets another account write/);
        assert.throws(() => snapshotUpdateClosure(claimSnapshotLocks()).discard(), /entry\.js.*lets another account write/);
        await cell("W11 extension staging also refuses a writable descendant", () => {
          assert.throws(() => stageExtensions().discard(), /entry\.js.*lets another account write/);
        });
      }
      finally {
        writable = undefined;
        if (native) execFileSync("icacls", [proof, "/remove:g", users]);
        workspace.abandonConnectorWrite();
      }
      assert.equal(workspace.connectorConfigDir(), selected);
    });
    await cell("W7 same-Manager launch stays on the original root", async () => {
      const selected = seed();
      assert.equal(workspace.pinConnectorConfig(), selected);
      const original = await reserve("original-seat", selected);
      const copy = await mutate();
      assert.notEqual(copy, selected);
      assert.equal(workspace.connectorConfigDir(), selected);
      assert.equal(contents(selected), "original");
      assert.equal(contents(copy), "new");
      const later = await reserve("same-manager-seat", selected);
      assert.equal(later.record.root, selected);
      await cell("W9 an in-place package version change does not lose the Manager pin", async () => {
        const previous = readFileSync(metadata);
        writeFileSync(metadata, '{"name":"cotal-ai","version":"1.0.1","bin":{"cotal":"./dist/cotal.js"}}');
        try {
          assert.equal(workspace.connectorConfigDir(), selected);
          const next = await reserve("seat-after-package-replacement", selected);
          try { assert.equal(next.record.root, selected); } finally { next.hold.ended(); }
        } finally { writeFileSync(metadata, previous); }
      });
      await cell("W12 a pinned old process gets actionable repair refusal after package replacement", async () => {
        const previous = readFileSync(metadata);
        const lineage = join(dirname(dirname(selected)), "current.json");
        const selection = readFileSync(lineage, "utf8");
        writeFileSync(metadata, '{"name":"cotal-ai","version":"1.0.1","bin":{"cotal":"./dist/cotal.js"}}');
        try {
          await assert.rejects(runSeed({ repair: true }), (error: unknown) => {
            assert.ok(error instanceof Error && "native" in error);
            assert.equal((error.native as { code?: string }).code, "GENERATION_PENDING");
            assert.doesNotMatch(error.message, /cotal ext seed/);
            return true;
          });
          assert.equal(readFileSync(lineage, "utf8"), selection, "repair cannot publish a new-version lineage before refusal");
          assert.equal(workspace.connectorConfigDir(), selected);
          assert.equal(contents(selected), "original");
        } finally { writeFileSync(metadata, previous); }
      });
      await cell("W13 pinned reads survive a missing installed manifest", async () => {
        const aside = `${metadata}.aside`;
        renameSync(metadata, aside);
        try {
          assert.equal(workspace.connectorConfigDir(), selected);
          assert.equal(workspace.pinConnectorConfig(), selected);
          const next = await reserve("seat-without-installed-manifest", selected);
          try { assert.equal(next.record.root, selected); } finally { next.hold.ended(); }
        } finally { renameSync(aside, metadata); }
      });
      if (native) {
        const module = new URL("../src/connector-retention.ts", import.meta.url).href;
        const fresh = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
          Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), {
            value: Object.freeze({ logicalEntry: ${JSON.stringify(entry)}, loadedEntry: ${JSON.stringify(entry)} }),
          });
          const workspace = await import(${JSON.stringify(module)});
          const root = workspace.pinConnectorConfig();
          const holder = await workspace.retainConnectorSeat("fresh-manager", "fresh-seat");
          if (!holder.active) throw new Error("fresh seat did not reserve a holder");
          console.log(JSON.stringify(root));
          holder.ended();
        `], { encoding: "utf8", timeout: 30_000, windowsHide: true });
        assert.equal(fresh.status, 0, fresh.stderr);
        assert.equal(JSON.parse(fresh.stdout), copy);
        assert.equal(contents(selected), "original");
        console.log("PASS W7 native fresh-Manager launch selected the repaired root (1 check)");
      } else {
        console.log("UNRUN W7 native fresh-Manager launch: Windows required");
      }
      original.hold.ended();
      later.hold.ended();
    });
  } finally { child.kill(); await exited; }
} finally {
  if (!native) Object.defineProperty(process, "platform", { value: "linux" });
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
