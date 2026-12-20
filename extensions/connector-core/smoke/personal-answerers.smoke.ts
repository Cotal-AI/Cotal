/**
 * Every agent for a conversation the person connected themselves serves its prompt commands to its
 * owner alone, on every harness, and no launched agent does (SPEC 13.22).
 *
 * The desk's refusal of a `grant` caller on an owner-only desk is driven on a real broker by
 * `pnpm smoke:prompt-desk:auth`. This suite closes the chain to it:
 *
 *  - `personalAgentOptions()` asks for `promptAnswerers: "owner"`;
 *  - `MeshAgent` hands its option to `openAgentEndpoint`, which hands it to the desk;
 *  - every `new MeshAgent(` in shipped source is found and classified. The personal hosts (the
 *    gateway Codex, OpenCode, Hermes and pi share, the Claude Code `cotal_connect` host, and the
 *    MCP-only host) build with `personalAgentOptions()`; every launched seat builds with neither it
 *    nor `promptAnswerers`. A construction site this list does not name fails the suite until it is
 *    classified.
 *
 * Control, in the same run: the classifier refuses a personal construction written without the
 * option, and a launched one written with it.
 *
 * Run: pnpm smoke:personal-answerers
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";
import { personalAgentOptions } from "../src/agent-support.js";

const { check, finish } = createSuite();
const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");

/** Each construction site, by file: personal or launched. */
const SITES: Record<string, "personal" | "launched"> = {
  "extensions/connector-core/src/personal-host.ts": "personal",
  "extensions/connector-claude-code/src/app-host.ts": "personal",
  "bin/mcp-host.ts": "personal",
  "extensions/connector-claude-code/src/mcp-worker.ts": "launched",
  "extensions/connector-claude-code/src/structured-host.ts": "launched",
  "extensions/connector-codex/src/host-worker.ts": "launched",
  "extensions/connector-opencode/src/plugin2.ts": "launched",
  "extensions/connector-opencode/src/plugin-body.ts": "launched",
  "extensions/connector-hermes/src/sidecar.ts": "launched",
  "extensions/connector-jcode/src/host.ts": "launched",
  "extensions/pi/src/extension.ts": "launched",
};

/** The argument text of each `new MeshAgent(...)` call in `text`, by balanced parentheses. */
function constructions(text: string): string[] {
  const out: string[] = [];
  for (let i = text.indexOf("new MeshAgent("); i >= 0; i = text.indexOf("new MeshAgent(", i + 1)) {
    let depth = 0, j = i + "new MeshAgent".length;
    for (; j < text.length; j++) {
      if (text[j] === "(") depth++;
      else if (text[j] === ")" && --depth === 0) break;
    }
    out.push(text.slice(i, j + 1));
  }
  return out;
}

/** Why one construction breaks the rule for its kind, or undefined when it keeps it. */
function defect(kind: "personal" | "launched", call: string): string | undefined {
  const personal = call.includes("personalAgentOptions()");
  const named = /promptAnswerers/.test(call);
  if (kind === "personal") return personal && !named ? undefined : "a personal agent is not built with personalAgentOptions()";
  return !personal && !named ? undefined : "a launched agent is built with an owner-only option";
}

function sources(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "smoke" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) sources(p, acc);
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts") && !name.includes(".smoke.") && !name.includes(".test.")) acc.push(p);
  }
  return acc;
}

console.log("\nthe options a personal agent is built with");
check("personalAgentOptions() asks for the owner alone and withholds the process directory",
  isDeepStrictEqual(personalAgentOptions(), { withholdProcessCwd: true, promptAnswerers: "owner" }), personalAgentOptions());

console.log("\nthe option reaches the desk");
{
  const agent = readFileSync(join(root, "extensions/connector-core/src/agent.ts"), "utf8");
  const endpoint = readFileSync(join(root, "extensions/connector-core/src/agent-endpoint.ts"), "utf8");
  check("MeshAgent passes its promptAnswerers to openAgentEndpoint", /promptAnswerers: this\.options\.promptAnswerers/.test(agent));
  check("openAgentEndpoint passes it to the desk", endpoint.includes("createPromptDesk(ep, warn, opts.promptAnswerers)"));
}

console.log("\nevery construction site");
{
  const found = new Map<string, string[]>();
  for (const dir of ["extensions", "implementations", "packages", "bin"])
    for (const file of sources(join(root, dir))) {
      const calls = constructions(readFileSync(file, "utf8"));
      if (calls.length) found.set(relative(root, file), calls);
    }
  const unknown = [...found.keys()].filter((f) => !(f in SITES));
  const missing = Object.keys(SITES).filter((f) => !found.has(f));
  check("every new MeshAgent( in shipped source is a classified site, and every classified site still builds one", unknown.length === 0 && missing.length === 0, { unknown, missing });
  for (const [file, kind] of Object.entries(SITES)) {
    const bad = (found.get(file) ?? []).map((c) => defect(kind, c)).filter(Boolean);
    check(`${file}: ${kind === "personal" ? "built with personalAgentOptions()" : "built without an owner-only option"}`, bad.length === 0, bad);
  }
}

console.log("\ncontrol: the classifier refuses each wrong shape");
check("a personal construction without the option is refused",
  defect("personal", "new MeshAgent(config, env, { withholdProcessCwd: true })") !== undefined);
check("a personal construction that names promptAnswerers by hand is refused",
  defect("personal", 'new MeshAgent(config, env, { ...personalAgentOptions(), promptAnswerers: "owner-or-grant" })') !== undefined);
check("a launched construction with personalAgentOptions() is refused",
  defect("launched", "new MeshAgent(config, undefined, { ...personalAgentOptions(), commands })") !== undefined);
check("a launched construction with promptAnswerers is refused",
  defect("launched", 'new MeshAgent(config, undefined, { promptAnswerers: "owner" })') !== undefined);
check("the right shapes pass",
  defect("personal", "new MeshAgent(config, env, { ...personalAgentOptions(), commands })") === undefined
    && defect("launched", "new MeshAgent(config, undefined, { commands })") === undefined);

finish();
