import assert from "node:assert/strict";
import { test } from "node:test";
import { assertNoBridgeSurvivors } from "./codex-windows-process-census.js";

const bridge = { pid: 1484, parentPid: 4012, name: "node.exe", path: null, startedAt: 100 };

test("an exited bridge can still appear in the Windows census without an image path", () => {
  assert.doesNotThrow(() => assertNoBridgeSurvivors("replacement", [bridge], bridge.pid, true));
  assert.throws(() => assertNoBridgeSurvivors("replacement", [bridge], bridge.pid, false), /left processes running/);
  assert.throws(() => assertNoBridgeSurvivors("replacement", [{ ...bridge, path: "node.exe" }], bridge.pid, true), /left processes running/);
});

test("an exited bridge does not excuse a surviving helper without an image path", () => {
  const helper = { ...bridge, pid: 1485, parentPid: bridge.pid, name: "OpenConsole.exe" };
  assert.throws(() => assertNoBridgeSurvivors("replacement", [bridge, helper], bridge.pid, true), /left processes running/);
});
