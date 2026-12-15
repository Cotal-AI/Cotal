/**
 * The installer records, beside each retained generation it selects, the runtime the generation was
 * retained for: platform, architecture and the Node module ABI. The record is information only.
 * Selection does not read it: a person who upgrades Node, or a descriptor written before these fields
 * existed, still starts the generation the descriptor names, as before. What a mismatch means for
 * loading native code is decided where native code is loaded, not here.
 *
 * Run: pnpm smoke:execution-descriptor-runtime
 */
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { executionDescriptorPath, selectExecutionProgram } from "../cotal.js";
import { describeExecutionGeneration, retainExecutionGeneration, writeExecutionDescriptor } from "../execution-store.js";

const { check, finish } = createSuite();

if (!["linux", "darwin"].includes(process.platform)) {
  console.log("execution descriptor runtime: retained execution is unsupported on this platform");
  finish();
} else {
  process.umask(0o022);
  const repo = join(import.meta.dirname, "../..");
  const { engines } = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8"));
  const scratch = mkdtempSync(join(tmpdir(), "execution-runtime-"));
  const root = join(scratch, "prefix/lib/node_modules/cotal-ai"), source = join(scratch, "source/cotal-ai");
  const packageAt = (directory: string, version: string): void => {
    mkdirSync(join(directory, "dist"), { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" }, engines }));
    cpSync(join(repo, "bin/dist/cotal.js"), join(directory, "dist/cotal.js"));
    chmodSync(join(directory, "dist/cotal.js"), 0o644);
    writeFileSync(join(directory, "dist/cotal-program.js"), "console.log(\"retained\");");
  };
  const attempt = (run: () => unknown): { value?: unknown; error?: Error } => {
    try { return { value: run() }; } catch (e) { return { error: e as Error }; }
  };
  try {
    packageAt(root, "0.1.0");
    packageAt(source, "0.2.0");
    const generation = retainExecutionGeneration(root, source);
    const descriptor = describeExecutionGeneration(root, generation) as ReturnType<typeof describeExecutionGeneration> & {
      generation: { platform?: unknown; arch?: unknown; abi?: unknown };
    };

    check("1 a new descriptor names the runtime it was retained for",
      descriptor.generation.platform === process.platform && descriptor.generation.arch === process.arch && descriptor.generation.abi === process.versions.modules,
      descriptor.generation);

    writeExecutionDescriptor(root, descriptor);
    const current = attempt(() => selectExecutionProgram(root));
    check("2 a descriptor for this runtime selects its generation", current.error === undefined && (current.value as { root?: string }).root === generation.root, { error: String(current.error) });

    const { platform: _p, arch: _a, abi: _b, ...older } = descriptor.generation;
    writeFileSync(executionDescriptorPath(root), JSON.stringify({ ...descriptor, generation: older }));
    const legacy = attempt(() => selectExecutionProgram(root));
    check("3 a descriptor written before the runtime fields existed still selects its generation", legacy.error === undefined && (legacy.value as { root?: string }).root === generation.root, { error: String(legacy.error) });

    for (const [field, value] of [["platform", process.platform === "linux" ? "darwin" : "linux"], ["arch", process.arch === "x64" ? "arm64" : "x64"], ["abi", "1"]] as const) {
      writeFileSync(executionDescriptorPath(root), JSON.stringify({ ...descriptor, generation: { ...descriptor.generation, [field]: value } }));
      const other = attempt(() => selectExecutionProgram(root));
      check(`4 a descriptor recorded for another ${field} still selects its generation`, other.error === undefined && (other.value as { root?: string }).root === generation.root, { error: String(other.error) });
    }

    writeFileSync(executionDescriptorPath(root), JSON.stringify({ ...descriptor, generation: { ...descriptor.generation, platform: 7, arch: null, abi: 137 } }));
    const malformed = attempt(() => selectExecutionProgram(root));
    check("5 malformed runtime fields are ignored by selection", malformed.error === undefined && (malformed.value as { root?: string }).root === generation.root, { error: String(malformed.error) });
  } catch (e) {
    check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    finish();
  }
}
