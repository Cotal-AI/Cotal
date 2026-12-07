/** Validate the real `POST /api/channel/delete` 200 reply against the published ChannelDeleted schema,
 * for a channel that holds a message and for one that is already gone, and check the schema lists
 * every value `displayLabels` can take. Needs nats-server on PATH. Run: pnpm smoke:web-channel-delete-schema */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validator } from "@exodus/schemasafe";
import { CotalEndpoint, isReachable, newIdentity, setupSpaceStreams } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { bootWeb } from "./boot-web.js";

const suite = createSuite();
const spec = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
const schema = spec.components.schemas.ChannelDeleted;
const valid = validator({ $schema: "http://json-schema.org/draft-07/schema#", ...schema }, { includeErrors: true });
const labelStates = ["cleared", "not-present", "checked", "restored-empty"];

const port = await freePort();
const server = `nats://127.0.0.1:${port}`;
const space = "deleteschema";
const store = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-p", String(port), "-js", "-sd", store, "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, store);
let web: Awaited<ReturnType<typeof bootWeb>> | undefined;
try {
  for (let i = 0; !(await isReachable(server)); i++) {
    assert(i < 80, "Private broker did not start");
    await new Promise(done => setTimeout(done, 100));
  }
  await setupSpaceStreams({ servers: server, space });
  const seed = new CotalEndpoint({ space, servers: server, channels: ["doomed"], consume: false, registerPresence: false,
    card: { id: newIdentity().id, name: "seed", kind: "endpoint" } });
  seed.on("error", () => {});
  await seed.start();
  await seed.multicast("to be purged", { channel: "doomed" });
  await seed.stop();
  web = await bootWeb({ server, space });
  assert(web.served, web.output());
  const remove = async () => {
    const response = await fetch(`http://127.0.0.1:${web!.port}/api/channel/delete`, {
      method: "POST", headers: { cookie: web!.cookie!, "content-type": "application/json" }, body: JSON.stringify({ channel: "doomed" }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  for (const [name, expectedPurged] of [["a channel with a retained message", 1], ["a channel that is already gone", 0]] as const) {
    const { status, body } = await remove();
    suite.check(`${name}: the 200 reply conforms to ChannelDeleted`, status === 200 && body.purged === expectedPurged && valid(JSON.parse(JSON.stringify(body))),
      { status, body, errors: valid.errors });
  }
  const listed = schema.properties.displayLabels?.enum;
  suite.check("ChannelDeleted lists exactly the display label states a delete can report",
    JSON.stringify(listed) === JSON.stringify(labelStates) && schema.required.includes("displayLabels"), schema);
  assert.equal(suite.passed() + suite.failed(), 3);
} finally {
  if (web) await killAndAwaitExit(web.child, "SIGTERM");
  release();
}
suite.finish();
