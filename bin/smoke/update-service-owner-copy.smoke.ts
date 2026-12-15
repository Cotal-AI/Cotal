import assert from "node:assert/strict";
import { updateServiceOwnerLines } from "../daemon/update-service-owner.js";

const app = { kind: "app", entry: "/fixture/desktop/dist/cotal.js" } as const;
const cli = { kind: "cli", entry: "/fixture/cli/dist/cotal.js" } as const;
const unrecorded = { kind: "unrecorded" } as const;
const action = "To update the service, update the desktop app.";
const heading = "The background service on this computer (0.189.0) belongs to the Cotal desktop app (/fixture/desktop/dist/cotal.js)";
const unchanged = "This update did not start, stop or change it, and its agents keep running.";

for (const platform of ["linux", "darwin", "win32"] as const) {
  assert.deepEqual(updateServiceOwnerLines(app, "0.199.7", "0.189.0", true, platform), [
    "Updated this command-line copy of Cotal to 0.199.7.",
    `${heading}. ${unchanged}`,
    ...(platform === "linux" ? [] : [action]),
  ]);
  assert.deepEqual(updateServiceOwnerLines(app, "0.199.7", "0.189.0", false, platform), [
    "This command-line copy of Cotal is already the newest, 0.199.7.",
    `${heading} and is not changed by this command.${platform === "linux" ? "" : ` ${action}`}`,
  ]);
  for (const first of [true, false]) {
    assert.ok(updateServiceOwnerLines(cli, "0.199.7", "0.189.0", first, platform).join("\n").includes("To update the service, update that copy."));
    assert.doesNotMatch(updateServiceOwnerLines(unrecorded, "0.199.7", "0.189.0", first, platform).join("\n"), /To update the service/);
    assert.doesNotMatch(updateServiceOwnerLines(app, "0.199.7", "0.199.7", first, platform).join("\n"), /To update the service/);
  }
}
