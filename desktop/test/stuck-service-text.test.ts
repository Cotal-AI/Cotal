import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STUCK_SERVICE_REASON } from "./render/stuck-service-reason.mjs";

test("the render fixture's stuck-service reason is the sentence the background service sends", () => {
  const source = readFileSync(new URL("../../bin/daemon/command.ts", import.meta.url), "utf8");
  const sent = /if \(!owned\) throw new Error\(("(?:[^"\\]|\\.)*")\)/.exec(source)?.[1];
  assert.ok(sent, "bin/daemon/command.ts still sends the reason from its activation check");
  assert.equal(STUCK_SERVICE_REASON, JSON.parse(sent));
});
