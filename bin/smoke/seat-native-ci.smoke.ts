/**
 * The ARM load job consumes one packed tarball. Native linux-x64 and linux-arm64
 * builder jobs must stay wired into the PR pack path and the cold candidate used
 * by normal and snapshot publication. A deleted dependency or artifact download
 * silently ships one arch, and the assembler/runtime smokes cannot see that edit.
 *
 * This file reads the workflow text. It does not run GitHub's engine. Indentation
 * is the reader, because `bin/` has no YAML dependency. A job or step shape this
 * reader cannot resolve is a FAILURE, not a skip.
 *
 * Run: pnpm smoke:seat-native-ci
 * Prove: pnpm mutation-proof --config bin/smoke/mutations/seat-native-ci.json
 */
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CI = join(ROOT, ".github", "workflows", "ci.yml");
const CHANGESETS = join(ROOT, ".github", "workflows", "changesets.yml");
const PKG = join(ROOT, "package.json");

const BUILDERS = ["seat-native-linux-x64", "seat-native-linux-arm64"] as const;

const { check, finish, passed, failed } = createSuite();

function jobs(text: string): Map<string, string> {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  const out = new Map<string, string>();
  if (start < 0) return out;
  let current: string | undefined;
  const buf: string[] = [];
  const flush = (): void => {
    if (current) out.set(current, buf.join("\n"));
    buf.length = 0;
  };
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l) && l.trim() !== "") break;
    const m = l.match(/^  ([A-Za-z0-9_-]+):\s*$/);
    if (m) {
      flush();
      current = m[1];
      continue;
    }
    if (current) buf.push(l);
  }
  flush();
  return out;
}

function needsList(body: string): string[] {
  const inline = body.match(/^\s+needs:\s*\[([^\]]*)\]/m);
  if (inline) {
    return inline[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const lines = body.split("\n");
  const idx = lines.findIndex((l) => /^\s+needs:\s*$/.test(l));
  if (idx < 0) return [];
  const found: string[] = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const item = lines[i].match(/^\s+-\s+(\S+)\s*$/);
    if (!item) break;
    found.push(item[1]);
  }
  return found;
}

function downloaded(body: string): string[] {
  const names: string[] = [];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/uses:\s*actions\/download-artifact@/.test(lines[i])) continue;
    for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
      if (/^\s+-\s+uses:/.test(lines[j]) || /^\s+-\s+name:/.test(lines[j])) break;
      const n = lines[j].match(/^\s+(?:name|pattern):\s*(\S+)\s*$/);
      if (n) {
        names.push(n[1]);
        break;
      }
    }
  }
  return names;
}

function hasBoth(got: string[], label: string, extra?: unknown): void {
  check(
    label,
    BUILDERS.every((name) => got.includes(name)),
    extra ?? { got },
  );
}

const ciText = readFileSync(CI, "utf8");
const csText = readFileSync(CHANGESETS, "utf8");
const ciJobs = jobs(ciText);
const csJobs = jobs(csText);
const pack = ciJobs.get("seat-pack") ?? "";
const releasePack = csJobs.get("pack") ?? "";
const publish = csJobs.get("publish") ?? "";
const releaseNative = csJobs.get("native") ?? "";
const rootPkg = JSON.parse(readFileSync(PKG, "utf8")) as { scripts?: Record<string, string> };
const ciPublish = rootPkg.scripts?.["ci:publish"] ?? "";

console.log("A. PR pack path in ci.yml");
check("ci.yml declares job seat-pack", pack.length > 0);
hasBoth(needsList(pack), "ci.yml seat-pack needs both native linux builders");
hasBoth(downloaded(pack), "ci.yml seat-pack downloads both native linux artifacts");
check(
  "ci.yml seat-pack runs the shared seat pack assembler",
  /scripts\/ci-seat-pack\.sh/.test(pack),
  pack.slice(0, 200),
);

console.log("\nB. Native candidate before qualification");
const coldText = readFileSync(join(ROOT, ".github/workflows/cold-setup.yml"), "utf8");
const coldJobs = jobs(coldText);
const native = coldJobs.get("native") ?? "";
const candidate = coldJobs.get("candidate") ?? "";
const packer = readFileSync(join(ROOT, "scripts/pack-cold-candidate.mjs"), "utf8");
check("cold candidate needs the native builder matrix", needsList(candidate).includes("native"));
check("cold native matrix builds x64 and arm64 on native Linux", /arch: x64\s+runner: ubuntu-latest/.test(native) && /arch: arm64\s+runner: ubuntu-24.04-arm/.test(native));
check("cold candidate downloads both native artifacts", ["cold-native-x64", "cold-native-arm64"].every((name) => downloaded(candidate).includes(name)));
check("cold candidate assembles natives before packing", candidate.indexOf("seat-assemble-natives.mjs") >= 0 && candidate.indexOf("seat-assemble-natives.mjs") < candidate.indexOf("pack-cold-candidate.mjs"));
check("cold candidate runs prepublish guards before packing", packer.includes('"run", "prepublishOnly"') && packer.indexOf('"run", "prepublishOnly"') < packer.indexOf('"pack", "--pack-destination"'));
const windowsNative = coldJobs.get("workspace-native") ?? "";
const windowsRecipe = readFileSync(join(ROOT, ".github/workflows/workspace-native.yml"), "utf8");
check("cold candidate needs the Windows native builder", needsList(candidate).includes("workspace-native"));
check("cold Windows builder uses the shared dual-architecture recipe", /^\s+uses:\s*\.\/.github\/workflows\/workspace-native\.yml\s*$/m.test(windowsNative) && !/architectures:/.test(windowsNative) && /default:\s*'\["x64",\s*"arm64"\]'/.test(windowsRecipe));
check("cold candidate downloads both Windows native artifacts", ["workspace-native-x64", "workspace-native-arm64"].every((name) => downloaded(candidate).includes(name)));
check("cold candidate assembles Windows natives before packing", candidate.indexOf("workspace-assemble-natives.mjs") >= 0 && candidate.indexOf("workspace-assemble-natives.mjs") < candidate.indexOf("pack-cold-candidate.mjs"));
// The workspace prepack also requires both macOS bindings, so every caller that packs asks the shared
// recipe for them and hands both to the assembler.
check("the shared recipe builds the macOS bindings natively on Intel and Apple silicon", /darwin:\s+if: inputs\.darwin/.test(windowsRecipe) && /"x64":"macos-15-intel","arm64":"macos-15"/.test(windowsRecipe) && /name: workspace-native-darwin-\$\{\{ matrix\.arch \}\}/.test(windowsRecipe));
check("cold candidate requests, downloads and assembles both macOS native artifacts", /^\s+darwin: true\s*$/m.test(windowsNative)
  && ["workspace-native-darwin-x64", "workspace-native-darwin-arm64"].every((name) => downloaded(candidate).includes(name))
  && ["WORKSPACE_NATIVE_DARWIN_X64", "WORKSPACE_NATIVE_DARWIN_ARM64"].every((name) => candidate.includes(name)));

console.log("\nC. Standard packed publication");
check("release packing needs both native build jobs", ["native", "workspace-native"].every((name) => needsList(releasePack).includes(name)));
check("release native matrix builds x64 and arm64 on native Linux", /arch: x64\s+runner: ubuntu-latest/.test(releaseNative) && /arch: arm64\s+runner: ubuntu-24.04-arm/.test(releaseNative));
check("release packing assembles both native families before packing", ["seat-assemble-natives.mjs", "workspace-assemble-natives.mjs"].every((name) => releasePack.indexOf(name) >= 0 && releasePack.indexOf(name) < releasePack.indexOf("changesets/action/pack@")));
const nativeRun = "run-id: ${{ needs.version-pr.outputs.native-run || github.run_id }}";
const verifyNative = 'node scripts/native-artifact-source.mjs verify "$NATIVE_SOURCE" HEAD';
check("release packing downloads current or selected native artifacts", /pattern: '\*-native-\*'/.test(releasePack) && releasePack.includes(nativeRun));
check("release packing verifies the selected native source before downloading it",
  releasePack.includes("NATIVE_SOURCE: ${{ needs.version-pr.outputs.native-source }}")
    && releasePack.indexOf(verifyNative) >= 0 && releasePack.indexOf(verifyNative) < releasePack.indexOf(nativeRun));
check("release packing builds and assembles both macOS bindings", /^\s+darwin: true\s*$/m.test(csJobs.get("workspace-native") ?? "")
  && ["WORKSPACE_NATIVE_DARWIN_X64", "WORKSPACE_NATIVE_DARWIN_ARM64"].every((name) => releasePack.includes(name)));
check("publication uses the maintained Changesets publisher", /uses: changesets\/action\/publish@/.test(publish) && ciPublish === "pnpm changeset publish");
const release = csJobs.get("release") ?? "";
check("publication consumes the pack this workflow's push run on main made from the same tree",
  /gh run list --workflow changesets\.yml --event push --branch main --commit "\$parent"/.test(release)
    && /git rev-parse 'HEAD\^\{tree\}'/.test(releasePack) && /jq -r \.tree "\$candidate"\)" = "\$tree"/.test(release)
    && /^\s+needs: release\s*$/m.test(publish) && /run-id: \$\{\{ needs\.release\.outputs\.run \}\}/.test(publish)
    && /pack-dir-artifact-id:.*steps\.packed\.outputs\.artifact-id/.test(publish));
check("only publication receives npm identity", /^\s+environment:\s*npm-publish\s*$/m.test(publish) && /id-token: write/.test(publish) && !/id-token:/.test(releasePack));
check("publication does not invoke custom qualification or publication wrappers", !/release-qualification|publish-cold-candidate|direct-release|select-release-natives/.test(csText));

console.log("\nD. Desktop host artifacts");
const hostTargets = ["darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"];
const windows = ciJobs.get("workspace-native") ?? "", mac = ciJobs.get("workspace-native-mac") ?? "";
const recipe = "uses: ./.github/workflows/workspace-native.yml";
check("the shared recipe defaults to Windows only", /windows:\s+type: boolean\s+default: true/.test(windowsRecipe)
  && /darwin:\s+type: boolean\s+default: false/.test(windowsRecipe) && /build:\s+if: inputs\.windows/.test(windowsRecipe));
check("CI requests each host build once", windows.includes(recipe) && !/\bwith:/.test(windows) && mac.includes(recipe) && !/architectures:/.test(mac)
  && /^\s+windows: false\s*$/m.test(mac) && /^\s+darwin: true\s*$/m.test(mac));
check("platform suites wait only for the Windows builder", needsList(ciJobs.get("platforms") ?? "").join() === "workspace-native");
for (const name of ["smoke", "seat-pack"]) {
  const needs = needsList(ciJobs.get(name) ?? "");
  check(`${name} needs both host builders`, needs.includes("workspace-native") && needs.includes("workspace-native-mac"));
}
for (const [name, body] of [["PR", pack], ["cold", candidate]]) {
  check(`${name} pack downloads all four desktop host artifacts`, hostTargets.every((target) => downloaded(body).some((spec) => spec === `seat-native-${target}` || (spec.endsWith("*") && `seat-native-${target}`.startsWith(spec.slice(0, -1))))));
}
for (const [name, body] of [["PR", pack], ["cold", candidate], ["release", releasePack]]) {
  check(`${name} pack supplies all four host artifacts to assembly`, hostTargets.every((target) => body.includes(`SEAT_NATIVE_${target.toUpperCase().replaceAll("-", "_")}`)));
}
check("shared host builders compile and upload seat helpers", (windowsRecipe.match(/node packages\/seat\/scripts\/build-native.mjs --host/g) ?? []).length === 2
  && windowsRecipe.includes("name: seat-native-win32-${{ matrix.arch }}") && windowsRecipe.includes("name: seat-native-darwin-${{ matrix.arch }}"));

// Container-header fixtures test the packaging validator, not native loading or execution.
console.log("\nE. Native container validation fixtures");
const fixture = mkdtempSync(join(tmpdir(), "cotal-native-headers-"));
const headers = new Map<string, Buffer>();
for (const [arch, machine] of [["x64", 62], ["arm64", 183]] as const) {
  const bytes = Buffer.alloc(64); bytes.write("\x7fELF", 0, "ascii"); bytes.writeUInt16LE(machine, 18);
  headers.set(`linux-${arch}`, bytes);
}
for (const [arch, machine] of [["x64", 0x01000007], ["arm64", 0x0100000c]] as const) {
  const bytes = Buffer.alloc(32); bytes.writeUInt32LE(0xfeedfacf, 0); bytes.writeUInt32LE(machine, 4); bytes.writeUInt32LE(8, 12);
  headers.set(`darwin-${arch}`, bytes);
}
for (const [arch, machine] of [["x64", 0x8664], ["arm64", 0xaa64]] as const) {
  const bytes = Buffer.alloc(128); bytes.write("MZ"); bytes.writeUInt32LE(64, 60); bytes.write("PE\0\0", 64); bytes.writeUInt16LE(machine, 68); bytes.writeUInt16LE(0x2000, 86);
  headers.set(`win32-${arch}`, bytes);
}
const targetPath = (target: string) => join(fixture, "build", "Release", target, "peercred.node");
const validate = () => spawnSync(process.execPath, [join(ROOT, "packages/seat/scripts/assert-shipped-natives.mjs"), fixture], { encoding: "utf8", timeout: 10_000 });
try {
  for (const [target, bytes] of headers) { mkdirSync(dirname(targetPath(target)), { recursive: true }); writeFileSync(targetPath(target), bytes); }
  check("all six matching container headers pass", validate().status === 0);
  for (const target of hostTargets) {
    rmSync(targetPath(target));
    check(`missing ${target} refuses packaging`, validate().status !== 0);
    writeFileSync(targetPath(target), headers.get(target)!);
    const wrong = Buffer.from(headers.get(target)!);
    if (target.startsWith("darwin")) wrong.writeUInt32LE(0, 4); else wrong.writeUInt16LE(0, 68);
    writeFileSync(targetPath(target), wrong);
    check(`wrong ${target} architecture refuses packaging`, validate().status !== 0);
    writeFileSync(targetPath(target), headers.get(target)!);
  }
  const exe = Buffer.from(headers.get("win32-x64")!); exe.writeUInt16LE(0, 86);
  writeFileSync(targetPath("win32-x64"), exe);
  check("a PE executable cannot substitute for the addon DLL", validate().status !== 0);
  writeFileSync(targetPath("win32-x64"), headers.get("win32-x64")!);
  const macho = Buffer.from(headers.get("darwin-x64")!); macho.writeUInt32LE(2, 12);
  writeFileSync(targetPath("darwin-x64"), macho);
  check("a Mach-O executable cannot substitute for the addon bundle", validate().status !== 0);
  writeFileSync(targetPath("darwin-x64"), headers.get("darwin-x64")!);
  writeFileSync(targetPath("win32-arm64"), Buffer.alloc(0));
  check("a truncated host artifact refuses packaging", validate().status !== 0);
} finally { rmSync(fixture, { recursive: true, force: true }); }

console.log(`\n${failed() === 0 ? "SEAT NATIVE CI SMOKE OK" : "SEAT NATIVE CI SMOKE FAILED"}  (${passed()} passed, ${failed()} failed)`);
console.log(`SUITE COMPLETE: ${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() === 0 ? 0 : 1);
