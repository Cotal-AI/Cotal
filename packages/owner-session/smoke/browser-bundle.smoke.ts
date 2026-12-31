/**
 * `@cotal-ai/owner-session` bundles alone for a browser target: an esbuild bundle of the package
 * entry holds no Node built-in, no external import, and of the repo's packages reaches only
 * `@cotal-ai/core/agent-contract`. The bundle then opens a session in a bare context with no
 * `process`, `require` or `Buffer`, and with string code generation disabled.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import { build, type Metafile } from "esbuild";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { webcrypto } from "node:crypto";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const nodeInputs = (meta: Metafile) => Object.keys(meta.inputs).filter((p) => p.startsWith("node:"));
const externals = (meta: Metafile) => Object.values(meta.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path));

const esm = await build({ entryPoints: [entry], bundle: true, platform: "browser", format: "esm", target: "es2022", write: false, metafile: true, logLevel: "silent" });
const inputs = Object.keys(esm.metafile.inputs);
check("the package bundles for platform=browser with no Node built-in", nodeInputs(esm.metafile).length === 0, nodeInputs(esm.metafile));
check("the bundle has no external import", externals(esm.metafile).length === 0, externals(esm.metafile));
// esbuild names inputs relative to the working directory, so core's files read `../core/dist/...`
// from this package and `packages/core/...` from the repo root.
const coreFiles = inputs.filter((p) => /(^|\/)core\/(dist|src)\//.test(p));
check("of core it reaches the agent-contract entry and nothing that needs Node",
  coreFiles.some((p) => /agent-contract\.(ts|js)$/.test(p)) && !coreFiles.some((p) => /\/(index|subjects|canonical|schema-profile|endpoint-cluster|agent-endpoint)\.(ts|js)$/.test(p)), coreFiles);
check("it reaches no other repo package", !inputs.some((p) => /(^|\/)(workspace|lang|seat)\/(dist|src)\/|implementations\/|extensions\//.test(p)), inputs.filter((p) => !p.includes("node_modules")));

const iife = await build({ entryPoints: [entry], bundle: true, platform: "browser", format: "iife", globalName: "ownerSession", target: "es2022", write: false, logLevel: "silent" });
// The page has the globals every browser has that the session uses: the timer pair bounds its reads.
const page = createContext({ TextEncoder, crypto: { subtle: webcrypto.subtle, getRandomValues: webcrypto.getRandomValues.bind(webcrypto) }, setTimeout, clearTimeout }, { codeGeneration: { strings: false, wasm: false } });
runInContext(iife.outputFiles[0]!.text, page);
check("the bundle loads with no process, require or Buffer", runInContext("typeof process + typeof require + typeof Buffer", page) === "undefinedundefinedundefined");
const opened = await (runInContext(`(async () => {
  const seat = {
    seat: { owner: "o", actor: "a" },
    presence: () => ({ status: "idle", lifecycleUid: "${"u".repeat(26)}", runtime: { id: "rt1" }, agentEndpoint: { interrupt: true, turn: true, images: false, usage: false } }),
    watchPresence: () => () => {},
    frames: (on) => { on({ plane: "events", owner: "o", actor: "a", threadId: "t", runId: "r", epoch: "e", seq: 1, events: [], ts: 1 }); return () => {}; },
    history: async () => ({ events: { frames: [] }, payloads: { error: "no payload read" } }),
    call: async (command, args, pin) => ({ data: { id: "${"q".repeat(26)}" }, process: pin }),
  };
  const s = ownerSession.openSession(seat);
  await new Promise((r) => setTimeout(r, 0));
  const item = await s.turn("hi");
  const st = s.state();
  return JSON.stringify({ turn: st.serves.turn, frames: st.frames.length, payloadsUnread: st.payloadsUnread, item: item.id.length });
})()`, page) as Promise<string>);
check("in that context a session opens, follows a frame, keeps the event transcript and queues a turn",
  opened === JSON.stringify({ turn: true, frames: 1, payloadsUnread: "no payload read", item: 26 }), opened);

finish();
