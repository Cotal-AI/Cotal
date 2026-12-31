/** What a start says when the folder for local inbox claims can't be used. Both owners and modes are stand-ins,
 *  because a folder of another user needs a second account. Run: `pnpm smoke:consumer-claim-folder`. */
import assertBase from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { userInfo } from "node:os";
import { mock } from "node:test";
import { countedAssert, emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert as typeof assertBase;

if (process.platform !== "linux") {
  skipSuite("consumer-claim-folder covers the folder Linux keeps in /tmp");
} else {
  const { localConsumerClaimPath } = await import("../dist/index.js");
  const { uid } = userInfo();
  const folder = `/tmp/cotal-consumers-${uid}`;
  let found = { uid, mode: 0o700 };
  const realLstat = fs.lstatSync, realMkdir = fs.mkdirSync;
  const lstat = mock.method(fs, "lstatSync", (path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path) === folder) return { uid: found.uid, mode: 0o040000 | found.mode, isDirectory: () => true, isSymbolicLink: () => false };
    // The stand-in folder is empty, whatever this computer's real one holds.
    if (String(path).startsWith(`${folder}/`)) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    return Reflect.apply(realLstat, fs, [path, ...rest]);
  });
  const mkdir = mock.method(fs, "mkdirSync", (path: fs.PathLike, ...rest: unknown[]) => String(path) === folder
    ? undefined : Reflect.apply(realMkdir, fs, [path, ...rest]));
  syncBuiltinESMExports();
  const claim = () => localConsumerClaimPath("nats://127.0.0.1:4222", "claim-folder", "local", "agent", "claim-folder-smoke");
  try {
    assert.ok(claim().startsWith(`${folder}/`));
    found = { uid: uid + 1, mode: 0o700 };
    assert.throws(claim, { message: `${folder} belongs to another user of this computer (uid ${uid + 1}), so Cotal can't keep the claim on this agent's inbox there; ` +
      "ask that user or an administrator to check that no agent uses the folder and to remove it, then start the agent again" });
    console.log("PASS another user's folder: the refusal names the folder, its owner and the way out");
    found = { uid, mode: 0o755 };
    assert.throws(claim, { message: `${folder} must be a folder that only you can open (mode 700), because Cotal keeps the claim on this agent's inbox there; correct it, then start the agent again` });
    console.log("PASS an own folder that others can open: the refusal names the folder and the mode");
    emitSentinel({ passed: counted.cells(), failed: 0 });
  } finally {
    lstat.mock.restore();
    mkdir.mock.restore();
    syncBuiltinESMExports();
  }
}
