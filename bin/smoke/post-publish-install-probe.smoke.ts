/**
 * The post-publish install probe must catch a missing binary and run the packed one. These cells
 * exercise the probe's components against controlled inputs: tarball extraction, bin verification,
 * fake registry shape, and end-to-end good-tarball validation. The broken-tarball cells modify a
 * real `npm pack` output (remove the bin entry, mark the entry file) to prove what the probe rejects
 * and which file it runs.
 *
 * Run: pnpm smoke:post-publish-install-probe
 * Prove: pnpm mutation-proof --config bin/smoke/mutations/post-publish-install-probe.json
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readVersion,
  packPackage,
  verifyPackageTarball,
  extractTarball,
  verifyBinEntry,
  startFakeRegistry,
  runBinary,
  probe,
} from "../../scripts/post-publish-install-probe.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

let passed = 0;
let failed = 0;
function check(name: string, condition: unknown, detail?: unknown): void {
  if (condition) {
    passed++;
    console.log(`  \u2713 ${name}`);
  } else {
    failed++;
    console.log(`  \u2717 FAIL: ${name}`, detail ?? "");
  }
}

// ---------------------------------------------------------------- unit: readVersion
const version = readVersion(join(ROOT, "bin"));
check("readVersion reads the committed version from bin/package.json", typeof version === "string" && version.length > 0, version);

// ---------------------------------------------------------------- unit: packPackage
const packTmp = mkdtempSync(join(tmpdir(), "probe-pack-"));
try {
  const tarball = packPackage(join(ROOT, "bin"), packTmp);
  check("packPackage produces a tarball that exists", existsSync(tarball), tarball);
  check("the tarball filename contains the package name", tarball.includes("cotal-ai"), tarball);
} finally {
  rmSync(packTmp, { recursive: true, force: true });
}

function writeFixturePackage(dir: string, files: string[], exportsValue: unknown = undefined): void {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "index.js"), "export const fixture = true;\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: "@fixture/probe-sibling",
    version: "1.0.0",
    type: "module",
    main: "./dist/index.js",
    ...(exportsValue === undefined ? {} : { exports: exportsValue }),
    files,
  }, null, 2));
}

// ---------------------------------------------------------------- unit: sibling tarball entry points
const siblingTmp = mkdtempSync(join(tmpdir(), "probe-sibling-"));
try {
  const goodDir = join(siblingTmp, "good");
  writeFixturePackage(goodDir, ["dist"]);
  const good = verifyPackageTarball(goodDir, join(siblingTmp, "good-pack"));
  check("a sibling tarball with its main entry passes", good.pass, good);

  const missingMainDir = join(siblingTmp, "missing-main");
  writeFixturePackage(missingMainDir, []);
  const missingMain = verifyPackageTarball(missingMainDir, join(siblingTmp, "missing-main-pack"));
  check(
    "a sibling tarball missing main fails with the package and path",
    !missingMain.pass
      && missingMain.name === "@fixture/probe-sibling"
      && missingMain.missing.includes("./dist/index.js"),
    missingMain,
  );

  const missingExportDir = join(siblingTmp, "missing-export");
  writeFixturePackage(missingExportDir, ["dist"], {
    ".": { import: "./dist/index.js" },
    "./missing": { import: "./dist/missing.js" },
  });
  const missingExport = verifyPackageTarball(missingExportDir, join(siblingTmp, "missing-export-pack"));
  check(
    "a sibling tarball missing an exports target fails with the package and path",
    !missingExport.pass
      && missingExport.name === "@fixture/probe-sibling"
      && missingExport.missing.includes("./dist/missing.js"),
    missingExport,
  );
} finally {
  rmSync(siblingTmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- unit: extractTarball + verifyBinEntry
const extractTmp = mkdtempSync(join(tmpdir(), "probe-extract-"));
try {
  const tarball = packPackage(join(ROOT, "bin"), extractTmp);
  const pkgDir = extractTarball(tarball, join(extractTmp, "out"));
  check("extractTarball produces a package directory", existsSync(pkgDir));
  const binInfo = verifyBinEntry(pkgDir);
  check("verifyBinEntry finds the cotal bin entry", binInfo.binName === "cotal", binInfo);
  check("the bin entry file exists in the extracted tarball", binInfo.exists, binInfo);
} finally {
  rmSync(extractTmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- unit: startFakeRegistry
const regTmp = mkdtempSync(join(tmpdir(), "probe-reg-"));
try {
  const tarball = packPackage(join(ROOT, "bin"), regTmp);
  const reg = await startFakeRegistry(tarball, "cotal-ai", version);
  check("startFakeRegistry returns a url", reg.url.startsWith("http://"), reg.url);

  const res = await fetch(`${reg.url}/cotal-ai`);
  const packument = await res.json() as any;
  check("the fake registry serves a packument with the correct version", packument.versions?.[version] != null);
  check("the packument dist.tarball points to the local server", (packument.versions?.[version]?.dist?.tarball ?? "").startsWith(reg.url));

  const tarRes = await fetch(packument.versions[version].dist.tarball);
  check("the fake registry serves the tarball", tarRes.status === 200);

  const unknownRes = await fetch(`${reg.url}/unknown-package`);
  check("the fake registry returns 404 for unknown packages", unknownRes.status === 404);

  await reg.close();
} finally {
  rmSync(regTmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- unit: runBinary (from extracted tarball)
const runTmp = mkdtempSync(join(tmpdir(), "probe-run-"));
try {
  const tarball = packPackage(join(ROOT, "bin"), runTmp);
  const runPkgDir = extractTarball(tarball, join(runTmp, "out"));
  const runBinInfo = verifyBinEntry(runPkgDir);
  const vResult = runBinary(runBinInfo.binPath!, ["--version"]);
  check("runBinary --version exits 0", vResult.exitCode === 0, { exitCode: vResult.exitCode, stderr: vResult.stderr });
  check("runBinary --version output includes the version", vResult.stdout.includes(version), { stdout: vResult.stdout, version });
} finally {
  rmSync(runTmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- integration: good tarball
console.log("\nA. Good tarball (the happy path)");
const goodResult = await probe();
check("a good tarball passes the probe", goodResult.pass === true, goodResult.checks?.filter((c: any) => !c.pass));
check("the probe reports the correct version", goodResult.version === version, { expected: version, got: goodResult.version });

// ---------------------------------------------------------------- integration: bin removed from tarball
console.log("\nB. Tarball with bin entry removed");
const brokenTmp = mkdtempSync(join(tmpdir(), "probe-broken-"));
try {
  const tarball = packPackage(join(ROOT, "bin"), brokenTmp);
  const pkgDir = extractTarball(tarball, join(brokenTmp, "out"));
  const binInfo = verifyBinEntry(pkgDir);
  // Remove the bin entry file
  if (binInfo.exists && binInfo.binPath) unlinkSync(binInfo.binPath);
  const brokenBin = verifyBinEntry(pkgDir);
  check(
    "a tarball with the bin entry removed FAILS verifyBinEntry",
    !brokenBin.exists,
    { brokenBin },
  );
} finally {
  rmSync(brokenTmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- integration: the tarball's own entry
// runBinary links the workspace's node_modules into the extracted package, so `--version` names the
// workspace's @cotal-ai/cli whatever the tarball's package.json says. A mark in the extracted entry
// file shows that runBinary starts the file it is given and not the workspace's. The probe gives it the
// entry verifyBinEntry finds in the extracted tarball.
console.log("\nC. runBinary starts the entry file of an extracted tarball");
const entryTmp = mkdtempSync(join(tmpdir(), "probe-entry-"));
try {
  const pkgDir = extractTarball(packPackage(join(ROOT, "bin"), entryTmp), join(entryTmp, "out"));
  const entry = verifyBinEntry(pkgDir).binPath!;
  const mark = "the extracted entry file";
  writeFileSync(entry, readFileSync(entry, "utf8").replace("\n", `\nconsole.log(${JSON.stringify(mark)});\n`));
  const marked = runBinary(entry, ["--version"]);
  check("runBinary starts the extracted entry file it is given, which prints the version",
    marked.exitCode === 0 && marked.stdout.startsWith(`${mark}\n`) && marked.stdout.split(/\r?\n/).includes(`cotal-ai ${version}`), marked);
} finally {
  rmSync(entryTmp, { recursive: true, force: true });
}

const EXPECTED = 20;
check(`every cell ran (${EXPECTED} before sentinel)`, passed + failed === EXPECTED, passed + failed);
console.log(`\nPOST-PUBLISH INSTALL PROBE SMOKE ${failed === 0 ? "OK" : "FAILED"} (${passed} passed, ${failed} failed)`);
console.log("SUITE COMPLETE");
if (failed) process.exitCode = 1;
