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
const SENTENCE = "Cotal could not make its recovery folder private to this account, so nothing was replaced and the installed version is unchanged. Cause: ";
check("a refused change of owner says what happened and what is unchanged, then the raw cause", () => {
  assert.throws(() => ownCreatedFolder("f", world(ADMINISTRATORS, "fails").dependencies), error => (error as Error).message === `${SENTENCE}denied`);
});
check("an owner that did not change says what happened and what is unchanged, then the raw cause", () => {
  assert.throws(() => ownCreatedFolder("f", world(ADMINISTRATORS, "ignored").dependencies),
    error => (error as Error).message === `${SENTENCE}the folder is not owned by this account after setting its owner`);
});
check("an owner that cannot be read says the same, then the raw cause", () => {
  const dependencies = { read: () => { throw new Error("could not read Windows identity through the update helper"); }, setOwner: () => {} };
  assert.throws(() => ownCreatedFolder("f", dependencies), error => (error as Error).message === `${SENTENCE}could not read Windows identity through the update helper`);
});
emitSentinel({ passed, failed: 0 });
