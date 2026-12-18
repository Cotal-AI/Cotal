import { readFileSync } from "node:fs";
import { DOCS_VERSION } from "@cotal-ai/connector-core/docs";
import { serveConnected } from "./connected.js";

const record = process.argv[2];
const home = process.argv[3];
const journalDir = process.argv[4];
if (!record || !home || !journalDir) throw new Error("Run Cotal setup to connect a Hermes chat");
const config = JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; release: string };
if (config.release !== DOCS_VERSION) throw new Error("The Hermes plugin and setup record differ. Run Cotal setup again.");
await serveConnected({ ...config, home, journalDir });
