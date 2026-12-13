import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STUCK_SERVICE_REASON } from "../src/stuck-service.ts";

test("the app's stuck-service reason is the sentence the background service sends", () => {
  const source = readFileSync(new URL("../../bin/daemon/command.ts", import.meta.url), "utf8");
  assert.ok(source.includes(JSON.stringify(STUCK_SERVICE_REASON)), "bin/daemon/command.ts sends the same sentence");
});
