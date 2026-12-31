import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatSessionAliasPresent, listChatSessionRowNames, parseChatParentPin, readChatSessionRow } from "../src/chat-session-row.js";

const root = mkdtempSync(join(tmpdir(), "cotal-chat-row-"));
const owner = `u_${"a".repeat(26)}`;
const actor = `chat_${"b".repeat(26)}`;
let passed = 0, failed = 0;
function check(name: string, run: () => void): void {
  try { run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}`, error); }
}

try {
  for (const kind of ["absent", "empty", "dangling-link", "directory-link", "file"] as const) {
    const dir = join(root, kind);
    mkdirSync(dir, { mode: 0o700 });
    const path = join(dir, "chat-sessions");
    if (kind === "empty") mkdirSync(path, { mode: 0o700 });
    if (kind === "file") writeFileSync(path, "not a row directory", { mode: 0o600 });
    if (kind === "dangling-link" || kind === "directory-link") {
      const target = join(dir, "target");
      if (kind === "directory-link") mkdirSync(target, { mode: 0o700 });
      symlinkSync(target, path, "junction");
      check(`${kind}: fixture is a link, not an absent entry`, () => assert.equal(lstatSync(path).isSymbolicLink(), true));
    }
    const readers = [
      ["read", () => readChatSessionRow(dir, owner, actor), undefined],
      ["alias", () => chatSessionAliasPresent(dir, owner, actor), false],
      ["list", () => listChatSessionRowNames(dir, "", 16), []],
    ] as const;
    for (const [name, read, empty] of readers) {
      check(`${kind}: ${name}`, () => {
        if (kind === "absent" || kind === "empty") assert.deepEqual(read(), empty);
        else assert.throws(read, { code: "failed-precondition" });
      });
    }
  }
  // A refused row keeps its error's name, code and message, byte for byte.
  const refusedDir = join(root, "not-an-object");
  mkdirSync(join(refusedDir, "chat-sessions"), { recursive: true, mode: 0o700 });
  const refusedPath = join(refusedDir, "chat-sessions", `${owner}.${actor}.json`);
  writeFileSync(refusedPath, "null", { mode: 0o600 });
  check("a row that is not an object refuses with its name, code and message unchanged", () => assert.throws(
    () => readChatSessionRow(refusedDir, owner, actor),
    { name: "EpEnvelopeError", code: "failed-precondition",
      message: `${refusedPath}: chat-session row is not an object - a chat row outside the closed contract never authorizes` },
  ));
  // N1: the closed parent pin. A legacy 4-key pin and the pins with the optional keys parse; every
  // other shape refuses, each its own line.
  const pin4 = { actor: "cli", lifecycleUid: "c".repeat(26), headRevision: 5, rowDigest: "a".repeat(64) };
  const refusesPin = (pin: unknown) => () => assert.throws(() => parseChatParentPin(pin, "parentPin"), { code: "failed-precondition" });
  check("N1 a legacy 4-key pin parses and stays 4 keys", () => assert.deepEqual(parseChatParentPin(pin4, "parentPin"), pin4));
  check("N1 a 5-key pin with a headDigest parses", () => assert.deepEqual(parseChatParentPin({ ...pin4, headDigest: "b".repeat(64) }, "parentPin"), { ...pin4, headDigest: "b".repeat(64) }));
  check("N1 a pin with a headDigest and a root credential id parses", () => {
    const full = { ...pin4, headDigest: "b".repeat(64), rootCredentialId: "d".repeat(26) };
    assert.deepEqual(parseChatParentPin(full, "parentPin"), full);
  });
  check("N1 a pin with an undefined headDigest reads as the legacy pin", () => assert.deepEqual(parseChatParentPin({ ...pin4, headDigest: undefined }, "parentPin"), pin4));
  check("N1 a headDigest that is not 64 lowercase hex refuses", refusesPin({ ...pin4, headDigest: "B".repeat(64) }));
  check("N1 a headDigest of the wrong length refuses", refusesPin({ ...pin4, headDigest: "b".repeat(63) }));
  check("N1 a headDigest that is not a string refuses", refusesPin({ ...pin4, headDigest: 7 }));
  check("N1 a headDigest of null refuses", refusesPin({ ...pin4, headDigest: null }));
  check("N1 a root credential id without a headDigest refuses", refusesPin({ ...pin4, rootCredentialId: "d".repeat(26) }));
  check("N1 a root credential id that is not a lifecycle token refuses", refusesPin({ ...pin4, headDigest: "b".repeat(64), rootCredentialId: "not a token" }));
  check("N1 a root credential id that is not a string refuses", refusesPin({ ...pin4, headDigest: "b".repeat(64), rootCredentialId: 3 }));
  check("N1 a pin with an unknown key refuses", refusesPin({ ...pin4, headDigest: "b".repeat(64), extra: 1 }));
  check("N1 a pin missing its rowDigest refuses", refusesPin({ actor: pin4.actor, lifecycleUid: pin4.lifecycleUid, headRevision: pin4.headRevision, headDigest: "b".repeat(64) }));
  check("N1 a pin whose headRevision is 0 refuses", refusesPin({ ...pin4, headRevision: 0 }));
  check("N1 a pin that is not an object refuses", refusesPin("pin"));
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
