/**
 * Re-running the installer replaces the installed package and its manifest incarnation while a
 * retained selection and its published bootstrap can remain. Selection must adopt the
 * installer-placed package (or restore the previous generation under a refreshed descriptor)
 * instead of refusing every command with "its recorded launch route changed", while tampered
 * bootstraps and changed external routes still refuse.
 *
 * Run: pnpm smoke:execution-installer-rerun
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { executionDescriptorPath, executionLaunchBinding, executionRecord, selectExecutionProgram, type ExecutionDescriptor } from "../cotal.js";
import { retainExecutionGeneration, writeExecutionDescriptor } from "../execution-store.js";
import { journalExecutionTransaction, publishExecutionTransaction, retireSupersededExecutionDescriptor } from "../execution-transaction.js";

const { check, finish } = createSuite();

if (!["linux", "darwin"].includes(process.platform)) {
  console.log("execution installer rerun: retained execution is unsupported on this platform");
  finish();
} else {
  process.umask(0o022);
  const repo = join(import.meta.dirname, "../..");
  const { engines } = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8"));
  const scratch = mkdtempSync(join(tmpdir(), "execution-installer-rerun-"));
  const packageAt = (directory: string, version: string): void => {
    mkdirSync(join(directory, "dist"), { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" }, engines }));
    cpSync(join(repo, "bin/dist/cotal.js"), join(directory, "dist/cotal.js"));
    chmodSync(join(directory, "dist/cotal.js"), 0o644);
    writeFileSync(join(directory, "dist/cotal-program.js"), `console.log("cotal-ai ${version}");\n`);
  };
  const layout = (name: string) => {
    const prefix = join(scratch, name, "prefix"), root = join(prefix, "lib/node_modules/cotal-ai");
    mkdirSync(join(prefix, "bin"), { recursive: true, mode: 0o700 });
    symlinkSync("../lib/node_modules/cotal-ai/dist/cotal.js", join(prefix, "bin/cotal"));
    packageAt(root, "0.1.0");
    return { root, entry: join(prefix, "bin/cotal") };
  };
  const sourceAt = (name: string, version: string) => {
    const source = join(scratch, name, "source/cotal-ai");
    packageAt(source, version);
    return source;
  };
  const run = (entry: string) => spawnSync(process.execPath, [entry, "--version"], { env: process.env, cwd: scratch, encoding: "utf8", timeout: 10_000 });
  const marker = /\n\/\/ cotal execution publication [a-f0-9]{32}\n$/;
  const attempt = (run: () => unknown): { value?: unknown; error?: Error } => {
    try { return { value: run() }; } catch (error) { return { error: error as Error }; }
  };
  const selectedRoot = (value: unknown) => (value as { root?: string } | undefined)?.root;
  const selectedRetained = (value: unknown) => (value as { retained?: boolean } | undefined)?.retained;
  try {
    {
      const { root, entry } = layout("restore");
      const generation = retainExecutionGeneration(root, sourceAt("restore", "0.2.0"));
      const journal = journalExecutionTransaction(root, generation, entry);
      publishExecutionTransaction(root, journal);
      const published = readFileSync(join(root, "dist/cotal.js"), "utf8");
      check("1 publication selects the retained generation under a published bootstrap",
        marker.test(published) && selectExecutionProgram(root).root === generation.root && run(entry).stdout === "cotal-ai 0.2.0\n");

      const next = retainExecutionGeneration(root, sourceAt("restore-next", "0.5.0"));
      const interrupted = journalExecutionTransaction(root, next, entry);
      rmSync(root, { recursive: true, force: true });
      packageAt(root, "0.4.0");
      const restored = attempt(() => publishExecutionTransaction(root, interrupted, true));
      check("2 restoring an interrupted update after an installer replacement adopts the package",
        restored.error === undefined && selectExecutionProgram(root).root === generation.root &&
        (executionRecord(executionDescriptorPath(root)) as ExecutionDescriptor).binding.version === "0.4.0" &&
        run(entry).stdout === "cotal-ai 0.2.0\n", { error: restored.error?.message });
      check("3 the refreshed descriptor keeps selecting the restored generation on the next invocation",
        selectExecutionProgram(root).root === generation.root && run(entry).status === 0);
    }
    {
      const { root, entry } = layout("replacement");
      const generation = retainExecutionGeneration(root, sourceAt("replacement", "0.2.0"));
      publishExecutionTransaction(root, journalExecutionTransaction(root, generation, entry));
      const published = readFileSync(join(root, "dist/cotal.js"));
      rmSync(root, { recursive: true, force: true });
      packageAt(root, "0.4.0");
      writeFileSync(join(root, "dist/cotal.js"), published);
      const selected = attempt(() => selectExecutionProgram(root));
      check("4 a published selection under an installer-replaced package runs the installed program",
        selected.error === undefined && selectedRoot(selected.value) === realpathSync.native(root) && selectedRetained(selected.value) === false &&
        run(entry).stdout === "cotal-ai 0.4.0\n", { error: selected.error?.message });
      check("5 retirement removes the stale descriptor and publication marker",
        retireSupersededExecutionDescriptor(root) === true && !existsSync(executionDescriptorPath(root)) &&
        !marker.test(readFileSync(join(root, "dist/cotal.js"), "utf8")));
      const next = attempt(() => selectExecutionProgram(root));
      check("6 the next invocation starts the installer package without a missing selection",
        next.error === undefined && run(entry).status === 0 && run(entry).stdout === "cotal-ai 0.4.0\n", { error: next.error?.message });
    }
    {
      const { root, entry } = layout("same-release");
      const generation = retainExecutionGeneration(root, sourceAt("same-release", "0.2.0"));
      publishExecutionTransaction(root, journalExecutionTransaction(root, generation, entry));
      const published = readFileSync(join(root, "dist/cotal.js"));
      const before = readFileSync(join(root, "package.json"), "utf8");
      rmSync(root, { recursive: true, force: true });
      packageAt(root, "0.1.0");
      writeFileSync(join(root, "dist/cotal.js"), published);
      const selected = attempt(() => selectExecutionProgram(root));
      check("7 a same-release installer replacement runs the installed program",
        readFileSync(join(root, "package.json"), "utf8") === before && selected.error === undefined &&
        selectedRetained(selected.value) === false && run(entry).stdout === "cotal-ai 0.1.0\n", { error: selected.error?.message });
    }
    {
      const { root, entry } = layout("tampered");
      const generation = retainExecutionGeneration(root, sourceAt("tampered", "0.2.0"));
      publishExecutionTransaction(root, journalExecutionTransaction(root, generation, entry));
      rmSync(root, { recursive: true, force: true });
      packageAt(root, "0.4.0");
      writeFileSync(join(root, "dist/cotal.js"), `${readFileSync(join(repo, "bin/dist/cotal.js"), "utf8")}\n// cotal execution publication ${"b".repeat(32)}\n`);
      const selected = attempt(() => selectExecutionProgram(root));
      check("8 an installer replacement with tampered published bootstrap bytes still refuses",
        selected.error !== undefined && /cannot select the published Cotal program: its recorded launch route changed/.test(selected.error.message), { error: selected.error?.message });
    }
    {
      const { root, entry } = layout("external");
      const generation = retainExecutionGeneration(root, sourceAt("external", "0.2.0"));
      publishExecutionTransaction(root, journalExecutionTransaction(root, generation, entry));
      const route = join(scratch, "external-route");
      symlinkSync(root, route);
      const descriptor = executionRecord(executionDescriptorPath(root)) as ExecutionDescriptor;
      writeExecutionDescriptor(root, { ...descriptor, launch: executionLaunchBinding(root, join(route, "dist/cotal.js")) });
      check("9 an external route selects the retained generation", selectExecutionProgram(root).root === generation.root);
      rmSync(route);
      const selected = attempt(() => selectExecutionProgram(root));
      check("10 a removed external route still refuses under a published bootstrap",
        selected.error !== undefined && /cannot select the published Cotal program: its recorded launch route is missing/.test(selected.error.message), { error: selected.error?.message });
    }
  } catch (error) {
    check(`scenario threw: ${(error as Error).stack ?? (error as Error).message}`, false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    finish();
  }
}
