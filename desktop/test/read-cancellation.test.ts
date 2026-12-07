import assert from "node:assert/strict";
import { test } from "node:test";
import { cancelledWatchRecovery, reportReadFailure, requireResult } from "../src/model.ts";

for (const timing of ["in flight", "after admission closed"]) {
  for (const kind of ["plain listing", "status watch"]) {
    test(`${kind} cancelled ${timing} preserves the window state and shows no error`, async () => {
      const previous = { apps: ["installed"], status: "ready", tray: "Connected", presence: true, refusal: undefined };
      const state = { ...previous };
      const frame = { v: 1, event: "result", ok: false, error: { code: "APP_READ_CANCELLED" } } as const;
      const reply = timing === "in flight" ? Promise.resolve().then(() => frame) : Promise.resolve(frame);
      try { requireResult(await reply); }
      catch (error) {
        reportReadFailure(error, () => {
          state.refusal = undefined;
          if (kind === "plain listing") state.apps = [];
          else Object.assign(state, { status: "unavailable", tray: "Unavailable", presence: false });
          assert.fail("the ordinary error handler must not run for read cancellation");
        });
      }
      assert.deepEqual(state, previous);
    });
  }
}

test("a cancelled watch restarts once the apply returns, in either completion order", () => {
  for (const applyFirst of [true, false]) {
    let restarts = 0;
    const watch = cancelledWatchRecovery(() => { restarts++; });
    if (applyFirst) {
      watch.applyFinished();
      assert.equal(restarts, 0);
      watch.cancelled(false);
    } else {
      watch.cancelled(true);
      assert.equal(restarts, 0);
      watch.applyFinished();
    }
    watch.applyFinished();
    assert.equal(restarts, 1);
  }
});
