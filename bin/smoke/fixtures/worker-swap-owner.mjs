// Subprocess fixture only: serves the real daemon owner against the scripted worker and stand-in tools.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const config = JSON.parse(readFileSync(process.env.SWAP_CONFIG, "utf8"));
const load = async name => await import(pathToFileURL(`${config.dist}/${name}.js`).href);
const { daemonPaths } = await load("endpoint");
const { serveDaemon } = await load("server");
const { createWorkerOwner } = await load("worker-owner");

const running = await serveDaemon({
  paths: daemonPaths({ XDG_RUNTIME_DIR: config.runtime }, config.home), sessionDir: config.home, version: config.versions.from,
  independentManagerUnits: true, log: line => appendFileSync(config.ownerLog, `${line}\n`),
  ...(config.scenario === "retain-stop" ? { stopAllowed: async () => ({ state: "owned" }) } : {}),
  worker: (opts, machineHome, services, notify) => createWorkerOwner({
    opts, machineHome, services, notify, ownerUnit: config.ownerUnit, logicalEntry: config.entry,
  }),
});
process.once("SIGTERM", () => void running.close(true));
await running.workerReady;
console.log("swap owner ready");
await running.stopped;
