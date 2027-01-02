import { appendFileSync } from "node:fs";
import { runAgentBearerEntry } from "../src/agent-bearer.js";

const [, , counter, ...args] = process.argv;
if (!counter) throw new Error("Missing bearer smoke counter");
appendFileSync(counter, "start\n");
if (!await runAgentBearerEntry(args)) throw new Error("Invalid bearer smoke arguments");
