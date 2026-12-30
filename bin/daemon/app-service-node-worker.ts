/** The work of `followAppNode`, off the serving thread: a copy of Node is more than 100 MB. */
import { parentPort, workerData } from "node:worker_threads";
import { broughtNode } from "./app-node.js";
import { giveServiceOwnNode, removeOldServiceNodes, type RunningService } from "./service-own-node.js";

const { root, version, state, serve, service } = workerData as { root: string; version: string; state: string; serve: readonly string[]; service: RunningService };
const brought = broughtNode(root, version), { node } = brought, running = async () => service;
let { said } = brought;
const changed = node !== undefined && await giveServiceOwnNode({ state }, line => { said = line.replace(/^machine daemon: /, ""); }, running, undefined, { node, serve });
// The service uses its older copy until its next start, and then this removes it.
await removeOldServiceNodes({ state }, running).catch(() => {});
parentPort!.postMessage({ changed, said });
