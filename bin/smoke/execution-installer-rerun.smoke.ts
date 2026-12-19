/**
 * Re-running the installer replaces the installed package with a fresh unmarked bootstrap while
 * a retained selection and its published bootstrap can remain for an interrupted update's
 * restore. Restoring that update after a package replacement must keep the previous retained
 * generation selected under a refreshed descriptor instead of refusing with "its recorded
 * launch route changed", while an incomplete manifest-only replacement or a tampered bootstrap
 * still refuses.
 *
 * Run: pnpm smoke:execution-generations, the gated chain whose first step is this file. It also
 * had a single-file script of its own that nothing ran, which is how the chain of thirteen came
 * to have one suite with a second name.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  const real = (path: string) => realpathSync.native(path);
  try {
    {
      const { root, entry } = layout("restore");
      const generation = retainExecutionGeneration(root, sourceAt("restore", "0.2.0"));
      const journal = journalExecutionTransaction(root, generation, entry);
      publishExecutionTransaction(root, journal);
      const published = readFileSync(join(root, "dist/cotal.js"), "utf8");
      check("1 publication selects the retained generation under a published bootstrap",
        marker.test(published) && selectedRoot(selectExecutionProgram(root)) === real(generation.root) && run(entry).stdout === "cotal-ai 0.2.0\n");

      const next = retainExecutionGeneration(root, sourceAt("restore-next", "0.5.0"));
      const interrupted = journalExecutionTransaction(root, next, entry);
      rmSync(root, { recursive: true, force: true });
      packageAt(root, "0.4.0");
      const restored = attempt(() => publishExecutionTransaction(root, interrupted, true));
      check("2 restoring an interrupted update after an installer replacement adopts the package",
        restored.error === undefined && selectedRoot(selectExecutionProgram(root)) === real(generation.root) &&
        (executionRecord(executionDescriptorPath(root)) as ExecutionDescriptor).binding.version === "0.4.0" &&
        run(entry).stdout === "cotal-ai 0.2.0\n", { error: restored.error?.message });
      check("3 the refreshed descriptor keeps selecting the restored generation on the next invocation",
        selectedRoot(selectExecutionProgram(root)) === real(generation.root) && run(entry).status === 0);
    }
    {
      const { root, entry } = layout("replacement");
      const generation = retainExecutionGeneration(root, sourceAt("replacement", "0.2.0"));
      publishExecutionTransaction(root, journalExecutionTransaction(root, generation, entry));
      rmSync(root, { recursive: true, force: true });
      packageAt(root, "0.4.0");
      const selected = attempt(() => selectExecutionProgram(root));
      check("4 a real installer replacement with an unmarked bootstrap runs the installed program",
        selected.error === undefined && selectedRoot(selected.value) === real(root) && selectedRetained(selected.value) === false &&
        run(entry).stdout === "cotal-ai 0.4.0\n", { error: selected.error?.message });
      check("5 retirement removes the stale descriptor for the unmarked install",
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
      rmSync(root, { recursive: true, force: true });
      packageAt(root, "0.1.0");
      const selected = attempt(() => selectExecutionProgram(root));
      check("7 a same-release installer replacement runs the installed program",
        selected.error === undefined && selectedRoot(selected.value) === real(root) &&
        selectedRetained(selected.value) === false && run(entry).stdout === "cotal-ai 0.1.0\n", { error: selected.error?.message });
    }
    {
      const { root, entry } = layout("manifest-only");
      const generation = retainExecutionGeneration(root, sourceAt("manifest-only", "0.2.0"));
      publishExecutionTransaction(root, journalExecutionTransaction(root, generation, entry));
      const descriptorPath = executionDescriptorPath(root), descriptor = readFileSync(descriptorPath);
      const bootstrap = readFileSync(join(root, "dist/cotal.js"));
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
      writeFileSync(join(root, "package.json.new"), JSON.stringify({ ...manifest, version: "0.1.1" }));
      renameSync(join(root, "package.json.new"), join(root, "package.json"));
      const selected = attempt(() => selectExecutionProgram(root));
      check("8 a manifest-only replacement under a published bootstrap still refuses",
        selected.error !== undefined && /cannot select the published Cotal program: its recorded launch route changed/.test(selected.error.message), { error: selected.error?.message });
      const retired = attempt(() => retireSupersededExecutionDescriptor(root));
      check("9 retirement does not retire or strip a manifest-only published replacement",
        retired.error !== undefined && readFileSync(descriptorPath).equals(descriptor) &&
        readFileSync(join(root, "dist/cotal.js")).equals(bootstrap) && marker.test(bootstrap.toString("utf8")), { error: retired.error?.message });
    }
    {
      const { root, entry } = layout("tampered");
      const generation = retainExecutionGeneration(root, sourceAt("tampered", "0.2.0"));
      publishExecutionTransaction(root, journalExecutionTransaction(root, generation, entry));
      writeFileSync(join(root, "dist/cotal.js"), `${readFileSync(join(root, "dist/cotal.js"), "utf8")}\n// cotal execution publication ${"b".repeat(32)}\n`);
      const selected = attempt(() => selectExecutionProgram(root));
      check("10 tampering the published bootstrap bytes still refuses",
        selected.error !== undefined && /cannot select the published Cotal program: it does not match the installed bootstrap and package manifest/.test(selected.error.message), { error: selected.error?.message });
    }
    {
      const { root, entry } = layout("external");
      const generation = retainExecutionGeneration(root, sourceAt("external", "0.2.0"));
      publishExecutionTransaction(root, journalExecutionTransaction(root, generation, entry));
      const route = join(scratch, "external-route");
      symlinkSync(root, route);
      const descriptor = executionRecord(executionDescriptorPath(root)) as ExecutionDescriptor;
      writeExecutionDescriptor(root, { ...descriptor, launch: executionLaunchBinding(root, join(route, "dist/cotal.js")) });
      check("11 an external route selects the retained generation", selectedRoot(selectExecutionProgram(root)) === real(generation.root));
      rmSync(route);
      const selected = attempt(() => selectExecutionProgram(root));
      check("12 a removed external route still refuses under a published bootstrap",
        selected.error !== undefined && /cannot select the published Cotal program: its recorded launch route is missing/.test(selected.error.message), { error: selected.error?.message });
    }
  } catch (error) {
    check(`scenario threw: ${(error as Error).stack ?? (error as Error).message}`, false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    finish();
  }
}
