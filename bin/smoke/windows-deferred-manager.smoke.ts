import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveIdpSession } from "@cotal-ai/auth";
import { mkSecretDir, writeSecretFile } from "@cotal-ai/core";
import { createSuite, skipSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { pinConnectorConfig, recordMesh, retainConnectorConfig } from "@cotal-ai/workspace";
import { createHostedManagers } from "../daemon/manager.js";
privateUserHome();

if (process.platform !== "win32") skipSuite("Windows deferred Manager refusal requires Windows");

const { check, finish } = createSuite();
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "win-deferred-manager-")));
const oldHome = process.env.COTAL_HOME;
const oldConfig = process.env.XDG_CONFIG_HOME;
const identityKey = Symbol.for("cotal.execution.identity");
const previousIdentity = Object.getOwnPropertyDescriptor(globalThis, identityKey);
const source = "0.0.1", target = "0.0.2";
const space = "deferred-manager-fixture", idp = "http://127.0.0.1:1";
let managers: ReturnType<typeof createHostedManagers> | undefined;
try {
  const home = join(root, "home"), pkg = join(root, "node_modules", "cotal-ai");
  mkSecretDir(home);
  process.env.COTAL_HOME = home;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  const metadata = join(pkg, "package.json");
  const install = (version: string) => writeFileSync(metadata, JSON.stringify({ name: "cotal-ai", version, bin: { cotal: "./dist/cotal.js" } }));
  install(source);
  const entry = join(pkg, "dist", "cotal.js");
  writeFileSync(entry, "");
  Object.defineProperty(globalThis, identityKey, { configurable: true, value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
  const pinned = retainConnectorConfig();
  assert.equal(pinConnectorConfig(), pinned);
  install(target);
  writeSecretFile(join(home, "update-windows-activation.json"), JSON.stringify({ v: 1, nonce: "a".repeat(32), source, target, activation: "deferred", observedAt: Date.now() }));
  recordMesh({ space, server: "nats://127.0.0.1:1", root: home, mode: "user", origin: "manual", ts: new Date().toISOString(), userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: idp } } });
  saveIdpSession(home, idp, { token: "synthetic-fixture-session", sub: "fixture", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  managers = createHostedManagers(home, source);
  const view = await managers.start(space);
  assert.equal(view.state, "refused", "fixture must reach the Manager launch refusal");
  assert.equal(view.startupFailure, "update-pending", "fixture must reach the generation mismatch rather than another refusal");
  check("a replaced daemon keeps its connector pin and reports update pending for a hosted Manager", pinConnectorConfig() === pinned && view.pid === undefined, view);
  check("a Windows Manager launch blocked by deferred activation names the next start and the confirmed restart", view.pid === undefined
    && view.reason?.includes("The installed release takes effect the next time the background service starts.") === true
    && view.next?.includes("Restart") === true
    && view.next?.includes("`cotal daemon stop`") === true && view.next?.includes("`cotal daemon start`") === true
    && !view.next?.includes("automatically"), view);
  check("the deferred refusal carries a local Restart signal", view.windowsActivationDeferred === true, view);
  for (const [activation, version] of [["pending", target], ["deferred", "0.0.3"]] as const) {
    writeSecretFile(join(home, "update-windows-activation.json"), JSON.stringify({ v: 1, nonce: "a".repeat(32), source, target: version, activation, observedAt: Date.now() }));
    const latest = await managers.start(space);
    check(`${activation} activation for ${version} does not offer a local Restart signal`, latest.startupFailure === "update-pending" && latest.windowsActivationDeferred === undefined, latest);
  }
} catch (error) {
  check("Windows deferred Manager refusal (fixture/setup error)", false, error instanceof Error ? error.message : String(error));
} finally {
  await managers?.close();
  if (oldHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = oldHome;
  if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = oldConfig;
  if (previousIdentity) Object.defineProperty(globalThis, identityKey, previousIdentity);
  else Reflect.deleteProperty(globalThis, identityKey);
  rmSync(root, { recursive: true, force: true });
}
finish();
