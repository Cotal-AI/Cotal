import { once } from "node:events";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { configFromEnv, controlFromEnv, cotalToolSpecs, MeshAgent, parseToolArgs } from "../../../../extensions/connector-core/dist/index.js";
import { serverExchange } from "../../../../packages/core/dist/control-exchange.js";

const home = process.argv[2];
const config = configFromEnv();
let server;
// Model only Claude's terminal confirmation and wake status. The connector, auth and broker are real.
if (process.env.COTAL_SEAT_CWD) {
  const control = controlFromEnv();
  if (!control) throw new Error("managed fixture has no control endpoint");
  let channelActive = false;
  server = createServer(socket => {
    socket.on("error", () => {});
    serverExchange(socket, control, ({ request, seal }) => {
      const { op, active } = JSON.parse(request);
      if (op === "wake-channel") channelActive = active;
      const reply = op === "wake-status"
        ? { ok: true, connectorVersion: "smoke", channelActive, commandReaderAttached: true, commandReaderAwaiting: true }
        : op === "wake-channel" ? { ok: true, active: channelActive } : { ok: false };
      socket.end(seal(JSON.stringify(reply)).line);
    });
  });
  server.listen(control.path);
  await once(server, "listening");
  process.stdout.write("WARNING: Loading development channels\r\n");
  process.stdin.setRawMode?.(true);
  await new Promise(resolve => process.stdin.on("data", chunk => { if (String(chunk).includes("\r")) resolve(); }));
  process.stdin.pause();
  process.stdout.write("? for shortcuts\r\n");
}
const agent = new MeshAgent(config);
agent.on("error", error => console.error(error.message));
await agent.start();
for (let i = 0; i < 150 && !agent.connected; i++) await new Promise(resolve => setTimeout(resolve, 100));
if (!agent.connected) throw new Error("launch witness did not connect");

function report(name, value) {
  const file = join(home, name);
  writeFileSync(`${file}.next`, JSON.stringify(value));
  renameSync(`${file}.next`, file);
}
const { subscribe, allowSubscribe, allowPublish, capabilities } = config;
report(`${config.name}.channels.json`, { subscribe, allowSubscribe, allowPublish, capabilities });
if (["foreground_default", "full_default", "local_default", "legacy_full_fg"].includes(config.name) || config.name.startsWith("files_fg_")) {
  await agent.stop();
  process.exit(0);
}

const stop = () => { server?.close(); void agent.stop().finally(() => process.exit(0)); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
if (config.name === "launch_parent") {
  while (!existsSync(join(home, "spawn.request"))) await new Promise(resolve => setTimeout(resolve, 100));
  const tool = cotalToolSpecs(config).find(spec => spec.name === "cotal_spawn");
  if (!tool) throw new Error("the parent was not offered cotal_spawn");
  const result = await tool.run(agent, config, parseToolArgs(tool, { name: "default", events: false }));
  report("spawn.result.json", result);
}
setInterval(() => {}, 1000);
