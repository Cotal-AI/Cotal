import assert from "node:assert/strict";
import { ownCreatedFolder } from "../src/windows-created-folder-owner.js";
import { emitSentinel } from "@cotal-ai/smoke-kit";

const SELF = "S-1-5-21-1-2-3-1001", ADMINISTRATORS = "S-1-5-32-544";
let passed = 0;
const check = (name: string, run: () => void): void => { run(); console.log(`PASS ${name}`); passed++; };
const world = (owner: string, effect: "applies" | "ignored" | "fails" = "applies") => {
  const calls: string[] = [];
  let current = owner;
  return { calls, dependencies: {
    read: () => ({ owner: current, self: SELF }),
    setOwner: (path: string, sid: string) => { calls.push(`${path}=${sid}`); if (effect === "fails") throw new Error("denied"); if (effect === "applies") current = sid; },
  } };
};

check("a folder the account already owns is left alone", () => {
  const w = world(SELF);
  ownCreatedFolder("f", w.dependencies);
  assert.deepEqual(w.calls, []);
});
check("a folder an elevated token made is given to the account", () => {
  const w = world(ADMINISTRATORS);
  ownCreatedFolder("f", w.dependencies);
  assert.deepEqual(w.calls, [`f=${SELF}`]);
});
check("a refused change of owner is an error, not a pass", () => {
  assert.throws(() => ownCreatedFolder("f", world(ADMINISTRATORS, "fails").dependencies), /denied/);
});
check("an owner that did not change is an error", () => {
  assert.throws(() => ownCreatedFolder("f", world(ADMINISTRATORS, "ignored").dependencies), /not owned by this account/);
});
emitSentinel({ passed, failed: 0 });
