import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel } from "../../../bin/smoke/sentinel.mjs";
import { copyVerifiedBinding } from "../src/win32-binding-copy.js";

const root = mkdtempSync(join(tmpdir(), "win32-binding-copy-"));
let failures = 0, checks = 0;
const check = (name: string, condition: boolean): void => {
  checks++;
  if (!condition) { failures++; console.error(`FAIL ${name}`); } else console.log(`PASS ${name}`);
};
const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const refused = (run: () => unknown, pattern: RegExp): boolean => { try { run(); return false; } catch (error) { return pattern.test((error as Error).message); } };

function install(name: string, bytes: Buffer, receipt: unknown): { installed: string; parent: string } {
  const dir = join(root, name, "build", "Release", "win32-x64");
  const parent = join(root, name, "cache");
  mkdirSync(dir, { recursive: true });
  mkdirSync(parent);
  writeFileSync(join(dir, "creation.node"), bytes);
  if (receipt !== undefined) writeFileSync(join(dir, "build.json"), typeof receipt === "string" ? receipt : JSON.stringify(receipt));
  return { installed: join(dir, "creation.node"), parent };
}

try {
  const bytes = Buffer.from("MZ pretend native addon bytes");

  const good = install("good", bytes, { sha256: sha(bytes) });
  const copy = copyVerifiedBinding(good.installed, good.parent);
  check("B1 a binding that matches its receipt is copied byte for byte", readFileSync(copy).equals(bytes));
  check("B2 the copy is outside the installed tree and inside a new folder of the given parent", !copy.startsWith(join(root, "good", "build")) && copy.startsWith(good.parent) && readdirSync(good.parent).length === 1);
  check("B3 the copy keeps the addon's file name", copy.endsWith("creation.node"));
  check("B4 the installed file is untouched", readFileSync(good.installed).equals(bytes));
  if (process.platform !== "win32") check("B5 the folder and the file are private to this account", (statSync(join(copy, "..")).mode & 0o077) === 0 && (statSync(copy).mode & 0o077) === 0);

  const again = copyVerifiedBinding(good.installed, good.parent);
  check("B6 a second copy is a new folder and never reuses the first", again !== copy && readdirSync(good.parent).length === 2);
  writeFileSync(copy, "tampered after the first run");
  check("B7 a tampered earlier copy is never loaded or reused", readFileSync(again).equals(bytes));

  const wrong = install("wrong", bytes, { sha256: "0".repeat(64) });
  check("B8 an installed file that differs from its receipt stops the update", refused(() => copyVerifiedBinding(wrong.installed, wrong.parent), /does not match its build receipt/) && readdirSync(wrong.parent).length === 0);
  const noReceipt = install("no-receipt", bytes, undefined);
  check("B9 a missing receipt stops the update", refused(() => copyVerifiedBinding(noReceipt.installed, noReceipt.parent), /could not read the installed identity helper or its build receipt/) && readdirSync(noReceipt.parent).length === 0);
  const broken = install("broken", bytes, "{not json");
  check("B10 a damaged receipt stops the update", refused(() => copyVerifiedBinding(broken.installed, broken.parent), /build receipt/));
  const noHash = install("no-hash", bytes, { version: 1 });
  check("B11 a receipt without a digest stops the update", refused(() => copyVerifiedBinding(noHash.installed, noHash.parent), /does not match its build receipt/));
  const absent = install("absent", bytes, { sha256: sha(bytes) });
  rmSync(absent.installed);
  check("B12 a missing installed file stops the update", refused(() => copyVerifiedBinding(absent.installed, absent.parent), /could not read the installed identity helper/));
  const noParent = install("no-parent", bytes, { sha256: sha(bytes) });
  check("B13 a parent that cannot hold the folder stops the update and loads nothing", refused(() => copyVerifiedBinding(noParent.installed, join(noParent.parent, "missing", "deeper")), /could not make a private folder/));
  check("B14 every refusal names what to do and says the update stopped", refused(() => copyVerifiedBinding(wrong.installed, wrong.parent), /^The Windows update stopped: .*Reinstall cotal-ai, then run `cotal update --self` again\.$/));
  check("B15 no copy exists after any refusal", !existsSync(join(wrong.parent, ".binding-")) && readdirSync(wrong.parent).length === 0);
  const worker = readFileSync(new URL("../../../implementations/cli/src/commands/update-windows-install.ts", import.meta.url), "utf8");
  check("B16 the npm job worker loads the helper from its private copy", /win32ProcessBindingFromCopy\(dirname\(job\.log\)\)/.test(worker));
  check("B17 the npm job worker never loads the helper from the installed tree", !/\bwin32ProcessBinding\(/.test(worker) && !/import \{[^}]*\bwin32ProcessBinding\b[^}]*\} from/.test(worker));
} finally { rmSync(root, { recursive: true, force: true }); }

emitSentinel({ passed: checks - failures, failed: failures });
if (failures > 0) process.exit(1);
