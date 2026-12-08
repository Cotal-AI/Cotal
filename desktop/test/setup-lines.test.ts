import { test } from "node:test";
import assert from "node:assert/strict";
import { forTerminal, setupDetailLine } from "../src/model.ts";

const waiting = [
  ["discover: asking the sign-in provider for your spaces", "Asking the sign-in provider for your spaces."],
  ["discover: still waiting for the sign-in provider (10 s)", "Still waiting for the sign-in provider (10 s)."],
  ["sign-in: still waiting for the sign-in provider (30 s)", "Still waiting for the sign-in provider (30 s)."],
  ["connect: still starting the agent host (20 s)", "Still starting the agent host (20 s)."],
] as const;

test("the lines setup prints while it waits read as sentences in the details list", () => {
  for (const [line, shown] of waiting) {
    assert.equal(forTerminal(line), false, `${line} must not be hidden from the window`);
    assert.equal(setupDetailLine(line), shown);
  }
});

test("every other setup line is shown as the daemon wrote it", () => {
  for (const line of [
    "service: the daemon answers at /run/user/1000/cotal/daemon.sock",
    "discover: the requested space is registered on this machine",
    "connect: starting the agent host",
    "manager: answering, instance abc",
    "opaque diagnostic 0",
    "discover: still waiting for the sign-in provider (soon)",
    "connect: still starting the agent host (10 s) and more",
  ]) assert.equal(setupDetailLine(line), line);
});
