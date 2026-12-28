/** Validate the real `POST /api/channel/delete` 200 reply against the published ChannelDeleted schema,
 * with and without a display label store, and check the schema lists every display label receipt.
 * Needs nats-server on PATH. Run: pnpm smoke:web-channel-delete-schema */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validator } from "@exodus/schemasafe";
import { CotalEndpoint, dialerFor, isReachable, mintLifecycleUid, newIdentity, openDisplayLabelBucket,
  readDisplayLabels, setupSpaceStreams, writeDisplayLabels } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { bootWeb } from "./boot-web.js";

const suite = createSuite();
const spec = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
const schema = spec.components.schemas.ChannelDeleted;
const valid = validator({ $schema: "http://json-schema.org/draft-07/schema#", ...schema }, { includeErrors: true });
const conforms = (body: unknown): boolean => valid(JSON.parse(JSON.stringify(body)));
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
  const remove = async (channel: string) => {
    const response = await fetch(`http://127.0.0.1:${web!.port}/api/channel/delete`, {
      method: "POST", headers: { cookie: web!.cookie!, "content-type": "application/json" }, body: JSON.stringify({ channel }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  for (const [name, expectedPurged] of [["a channel with a retained message", 1], ["a channel that is already gone", 0]] as const) {
    const { status, body } = await remove("doomed");
    suite.check(`${name}: the 200 reply reports not-present and conforms to ChannelDeleted`,
      status === 200 && body.purged === expectedPurged && body.displayLabels === "not-present" && conforms(body),
      { status, body, errors: valid.errors });
  }

  const nc = await dialerFor(server)({ servers: server, reconnect: false });
  try {
    const labels = await openDisplayLabelBucket(nc, space, true);
    const unknownChannel = "never-existed";
    const unknown = await remove(unknownChannel);
    const missing = await readDisplayLabels(labels, space, unknownChannel);
    suite.check("an unknown channel reports checked and leaves no label row",
      unknown.status === 200 && unknown.body.purged === 0 && unknown.body.removed === false &&
      unknown.body.displayLabels === "checked" && conforms(unknown.body) && typeof missing !== "string" && missing.revision === 0,
      { ...unknown, labelRow: missing, errors: valid.errors });

    const labelledChannel = "labels-only";
    assert.equal(await writeDisplayLabels(labels, {
      kind: "channel-display-labels", v: 1, space, channel: labelledChannel, version: 1, labels: ["team:ops"],
      audit: { operation: "add", tag: "team:ops", principal: { kind: "person", owner: `u_${"a".repeat(26)}`, actor: "cli", uid: mintLifecycleUid() } },
    }, 0), "stored");
    const labelled = await remove(labelledChannel);
    const cleared = await readDisplayLabels(labels, space, labelledChannel);
    suite.check("a channel with saved labels reports cleared and keeps an empty label row",
      labelled.status === 200 && labelled.body.displayLabels === "cleared" && conforms(labelled.body) &&
      typeof cleared !== "string" && cleared.revision > 0 && cleared.labels.length === 0,
      { ...labelled, labelRow: cleared, errors: valid.errors });
  } finally { await nc.close(); }

  const listed = schema.properties.displayLabels?.enum;
  suite.check("ChannelDeleted lists exactly the display label states a delete can report",
    JSON.stringify(listed) === JSON.stringify(labelStates) && schema.required.includes("displayLabels"), schema);
  assert.equal(suite.passed() + suite.failed(), 5);
} finally {
  if (web) await killAndAwaitExit(web.child, "SIGTERM");
  release();
}
suite.finish();
