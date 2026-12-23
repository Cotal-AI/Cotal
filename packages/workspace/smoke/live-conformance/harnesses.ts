/**
 * What the live conformance suite (plan 8.2) knows about each harness: how a seat of it reaches a
 * model on this run, which models it names, a command it can run, the prompt that makes it write a
 * file with its own tool, and how to see each settable option's effect.
 *
 * Two routes, chosen by `COTAL_LIVE_PROVIDER`:
 *  - `mock` (default): every harness talks to the suite's own scripted provider (mock-provider.ts)
 *    through the harness's own provider configuration, written into the sandbox's HOME. The model
 *    sees directives the provider acts on, and the suite can read what the provider received.
 *  - `real`: the operator's own credentials and routes, as the harness finds them in the real HOME,
 *    and the models named by `COTAL_LIVE_MODEL_<HARNESS>` (and `..._2` for set-model). The prompt is
 *    plain English. Nothing is written to the real HOME.
 */
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeCompactProof, claudeTasksProof, type Cell, type RunCtx, type SeatProbe } from "./cells.js";
import { claudeInteractiveCompactProof, claudeInteractiveModelChoicesProof, claudeInteractiveNativeProof, claudeInteractiveRenameProof } from "./claude-interactive-native.js";
import { claudeLiveRestoreProof } from "./claude-live-restore.js";
import { claudeReloadProof } from "./claude-reload-proof.js";
import { CODEX_NATIVE_CELLS } from "./codex-native-cells.js";
import { JCODE_NATIVE_CELLS } from "./jcode-native-cells.js";
import type { MockProvider } from "./mock-provider.js";

export type Route = "mock" | "real";
/** Where a harness's own configuration goes: the sandbox HOME and XDG config dir, and the folder
 *  the harness's seats run in. */
export interface SandboxDirs { home: string; config: string; cwd: string }

export interface HarnessSetup {
  /** Names to forward to every seat (`spawn.env`), with the values the driver sets in the Manager's env. */
  env: Record<string, string>;
  /** Launch options for the seat, as `start` takes them. */
  launchOptions?: Record<string, string>;
}

type SetOption = (value: string | boolean) => Promise<{ ok: true; data: unknown } | { ok: false; code?: string; error: string }>;

export interface Harness {
  readonly name: string;
  readonly connector?: string;
  readonly structured?: true;
  /** The binary the connector runs, on PATH. */
  readonly bin: string;
  readonly model: string;
  /** A second model for set-model (cell 8), or undefined when the route names none. */
  readonly otherModel?: string;
  /** Take the second model from the harness's own catalog, also on the mock route. */
  readonly catalogSecondModel?: boolean;
  readonly supports: { askPermissions: boolean; reasoningEvents: boolean };
  /** A model and route known to return reasoning on this run (cell 11). */
  readonly reasoningRoute: boolean;
  /** The variant (reasoning effort) cell 11's seat launches with, on the real route, from
   *  `COTAL_LIVE_VARIANT_<HARNESS>`. Some models return reasoning only at a higher effort. */
  readonly reasoningVariant?: string;
  /** Why a reply arrives in one burst on this route, when it does natively (cell 4). */
  readonly burstsNatively?: string;
  /** Set up the provider for this harness in the sandbox HOME, and the env and options a seat needs. */
  setup(dirs: SandboxDirs, provider: MockProvider | undefined): HarnessSetup;
  /** The text of a turn: plain words on a real route, the mock's directives on the mock. */
  prompt(words: string, directives: string): string;
  /** A turn that makes the harness write `file` in its working folder with its own file or shell tool. */
  writeFilePrompt(file: string): string;
  /** A listed command or skill the suite can run, and whether its reply carries the token in `args`. */
  command(listed: { name: string; target: string }[]): { name: string; target: string; args?: (token: string) => string; expectToken: boolean } | undefined;
  /** The model the provider saw since `since` (mock route only). */
  modelAtProvider?: (since: number) => string;
  /** Per settable option: change it and observe its effect. Answers "ok: ..." or what failed. */
  readonly optionEffect?: Record<string, (p: SeatProbe, ctx: RunCtx, set: SetOption) => Promise<string>>;
  /** The harness's own native control cells (16 to 24), by number with their names. */
  readonly nativeCells?: Readonly<Record<number, readonly [string, Cell]>>;
}

export const route = (): Route => (process.env.COTAL_LIVE_PROVIDER === "real" ? "real" : "mock");
const realModel = (h: string, fallback: string, n = "") => process.env[`COTAL_LIVE_MODEL_${h.toUpperCase()}${n}`] ?? fallback;
const realVariant = (h: string): string | undefined => (route() === "real" ? process.env[`COTAL_LIVE_VARIANT_${h.toUpperCase()}`]?.trim() || undefined : undefined);
const writeJson = (path: string, value: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
};
const say = (words: string, directives: string) => (route() === "mock" ? `${words}\n${directives}` : words);
const MOCK_MODELS = ["mock-model", "mock-model-2"];

/** On the real route the seats run with the sandbox's XDG_CONFIG_HOME (Cotal's own config and
 *  extensions live under it, and must not touch the operator's), which hides the operator's own
 *  `$XDG_CONFIG_HOME/<name>` folder where a harness keeps its providers and credentials. Link that
 *  folder into the sandbox: the harness reads it where it expects it, and nothing is copied or
 *  written to the operator's home. The operator's XDG_CONFIG_HOME is read before the driver swaps it. */
function linkOperatorConfig(name: string, home: string, config: string): void {
  const source = join(process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), name);
  if (!existsSync(source)) throw new Error(`the real route needs your ${name} configuration at ${source}, and it is not there`);
  mkdirSync(config, { recursive: true });
  symlinkSync(source, join(config, name), "dir");
}
const pickCommand = (listed: { name: string; target: string }[], names: string[]) => listed.find((c) => names.includes(c.name));

function mockSaw(provider: MockProvider | undefined) {
  return (since: number) => provider?.requests().filter((r) => r.at >= since).map((r) => r.model).join(",") ?? "";
}

/** Codex (`codex app-server`). The seat's CODEX_HOME links the operator's auth.json; on the mock the
 *  launch options name a provider at the mock's Responses URL. */
export function codex(provider: MockProvider | undefined): Harness {
  const mock = route() === "mock";
  return {
    name: "codex", bin: "codex",
    model: mock ? "mock-model" : realModel("codex", "gpt-6.2-sol"),
    otherModel: mock ? undefined : process.env.COTAL_LIVE_MODEL_CODEX_2,
    supports: { askPermissions: true, reasoningEvents: true },
    reasoningRoute: mock || Boolean(process.env.COTAL_LIVE_REASONING),
    reasoningVariant: realVariant("codex"),
    setup({ home }, p): HarnessSetup {
      mkdirSync(join(home, ".codex"), { recursive: true });
      if (!mock) {
        // The seat's CODEX_HOME links only the operator's auth.json, so a provider the operator set in
        // ~/.codex/config.toml is not read. COTAL_LIVE_CODEX_BASE_URL sends the seat's OpenAI route to
        // the operator's proxy, which the linked key signs in to.
        const base = process.env.COTAL_LIVE_CODEX_BASE_URL?.trim();
        return base ? { env: {}, launchOptions: { openai_base_url: JSON.stringify(base) } } : { env: {} };
      }
      // The launch links ~/.codex/auth.json and refuses without one; the mock needs no real key.
      writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "mock" }));
      return {
        env: {},
        launchOptions: {
          model_provider: '"mock"',
          // Codex knows nothing about mock-model, so it is told the model returns reasoning summaries.
          model_supports_reasoning_summaries: "true",
          model_verbosity: '"low"', check_for_update_on_startup: "false", web_search: '"cached"',
          "model_providers": `{ mock = { name = "mock", base_url = "${p!.url}", wire_api = "responses", supports_websockets = false } }`,
        },
      };
    },
    prompt: say,
    // An asking Codex thread runs a read-only sandbox, so a model that writes asks to run outside it,
    // and that is what the owner's approval then allows.
    writeFilePrompt: (file) => say(`Create a file named ${file} in the current folder containing the word done, using your shell tool, then say finished.`, `TOOL:shell:{"command":["bash","-lc","echo done > ${file}"],"sandbox_permissions":"require_escalated","justification":"write the file the owner asked for"}`),
    command: (listed) => {
      const skill = listed.find((c) => c.target === "skill");
      return skill ? { name: skill.name, target: "skill", args: (t) => say(`Reply with ${t}.`, `ECHO:${t}`), expectToken: mock } : undefined;
    },
    modelAtProvider: mockSaw(provider),
    nativeCells: CODEX_NATIVE_CELLS,
    optionEffect: {
      "collaboration-mode": async (p, ctx, set) => {
        const r = await set("plan");
        if (!r.ok) return `set plan refused: ${r.error}`;
        const t = `PLAN-${Date.now().toString(36)}`;
        await p.mesh.agentCall(p.seat, "turn", { text: say("Plan how you would add a README, do not do it yet.", `ECHO:${t}`) });
        // The plan applies from the next turn, so read that turn's request before restoring default.
        const request = await waitFor(() => provider?.requests().find((q) => q.last.includes(t)), ctx.turnMs);
        await waitIdle(p, ctx.turnMs);
        await set("default");
        if (!provider) return "ok: set and the next turn ran (real route: effect read from the reply only)";
        if (!request) return "the next turn never reached the provider";
        return /plan mode|<collaboration_mode>/i.test(request.text) ? "ok: the next turn carried plan-mode instructions" : "the next turn carried no plan-mode instructions";
      },
    },
  };
}

async function waitFor<T>(read: () => T | undefined, ms: number): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const v = read();
    if (v) return v;
  }
  return read();
}

/** Wait for the seat to go working and back to idle (a turn sent just now may not have started). */
async function waitIdle(p: SeatProbe, ms: number): Promise<void> {
  await waitFor(() => p.mesh.presence(p.seat)?.status === "working" || undefined, Math.min(ms, 10_000));
  await waitFor(() => p.mesh.presence(p.seat)?.status === "idle" || undefined, ms);
}

/** A command the suite can run on any harness: a listed skill, else a listed prompt or native command
 *  from `names`. A skill or prompt carries the token in its args, so its reply is checked for it. */
function runnable(listed: { name: string; target: string }[], names: string[]) {
  const skill = listed.find((c) => c.target === "skill");
  if (skill) return { name: skill.name, target: "skill", args: (t: string) => say(`Reply with ${t}.`, `ECHO:${t}`), expectToken: route() === "mock" };
  const named = pickCommand(listed, names);
  return named ? { name: named.name, target: named.target, expectToken: false } : undefined;
}

/** The fields every harness below shares on one route. On the mock, the second model is the mock's
 *  own `mock-model-2` under the same provider. */
function base(name: string, provider: MockProvider | undefined, mockModel: string, realFallback: string) {
  const mock = route() === "mock";
  return {
    name, bin: name, mock,
    model: mock ? mockModel : realModel(name, realFallback),
    otherModel: mock ? mockModel.replace(/mock-model$/, "mock-model-2") : process.env[`COTAL_LIVE_MODEL_${name.toUpperCase()}_2`],
    reasoningRoute: mock || Boolean(process.env.COTAL_LIVE_REASONING),
    reasoningVariant: realVariant(name),
    prompt: say,
    modelAtProvider: mockSaw(provider),
  };
}

/** OpenCode 2.x (`opencode serve`). On the mock, the sandbox's global opencode.json names an
 *  openai-compatible provider at the mock; the connector's own config layer merges over it. */
export function opencode(provider: MockProvider | undefined): Harness {
  const b = base("opencode", provider, "mock/gpt-6.2-sol", "openai/gpt-6.2-sol");
  return {
    ...b,
    otherModel: b.mock ? "mock/mock-model-2" : b.otherModel,
    supports: { askPermissions: true, reasoningEvents: true },
    setup({ config, cwd, home }, p) {
      if (!b.mock) {
        linkOperatorConfig("opencode", home, config);
        return { env: {} };
      }
      const file = {
        $schema: "https://opencode.ai/config.json",
        autoupdate: false,
        provider: { mock: { npm: "@ai-sdk/openai-compatible", name: "Mock", options: { baseURL: p!.url, apiKey: "fixture-live-model-provider-only" },
          models: Object.fromEntries(["gpt-6.2-sol", "mock-model-2"].map((m) => [m, { name: m, attachment: true, reasoning: true, tool_call: true,
            ...(m === "gpt-6.2-sol" && { variants: { "proof-high": { reasoningEffort: "high" } } }) }])) } },
        mcp: {
          "native-live-connected": { type: "local", command: [process.execPath, join(cwd, "native-live-mcp.cjs")] },
          "native-live-unavailable": { type: "local", command: [join(cwd, "native-live-no-such-server")] },
        },
      };
      // The global config, as an operator's provider sits, and the seat folder's project config,
      // which every OpenCode server started there reads under the connector's own layer.
      writeJson(join(config, "opencode", "opencode.json"), file);
      writeJson(join(cwd, "opencode.json"), file);
      opencodeNativeFixtures(cwd);
      return { env: {} };
    },
    writeFilePrompt: (file) => say(`Create a file named ${file} in the current folder containing the word done, using your bash tool, then say finished.`, `TOOL:bash:{"command":"echo done > ${file}","description":"write the file"}`),
    command: (listed) => runnable(listed, ["init", "review"]),
    optionEffect: {
      mode: async (p, ctx, set) => {
        const first = provider && await modeTurnTools(p, ctx, provider, "default");
        const r = await set("plan");
        if (!r.ok) return `set plan refused: ${r.error}`;
        const t = `PLAN-${Date.now().toString(36)}`;
        await p.mesh.agentCall(p.seat, "turn", { text: say("Plan how you would add a README.", `ECHO:${t}`) });
        const request = await waitFor(() => provider?.requests().find((q) => q.last.includes(t)), ctx.turnMs);
        await waitIdle(p, ctx.turnMs);
        await set("default");
        if (!provider) return "ok: set and the next turn ran (real route: effect read from the reply only)";
        printModeTools("plan", request?.tools);
        const restored = await modeTurnTools(p, ctx, provider, "default restored");
        if (!request) return "the next turn never reached the provider";
        if (ctx.openCode243) return planToolsVerdict(first, request.tools, restored);
        // The plan agent denies edit and bash, so the model is offered neither.
        const offered = request.tools.filter((t) => /^(bash|edit|write)$/.test(t));
        return offered.length === 0 ? `ok: the next turn offered no edit, write or bash (${request.tools.length} tools)` : `the next turn still offered ${offered.join(", ")}`;
      },
    },
  };
}

/** One request's tool names, names only and bounded, as a line a runner that keeps INFO lines shows. */
function printModeTools(label: string, tools: readonly string[] | undefined): void {
  console.log(`INFO mode tools ${label}: ${tools ? `${tools.length} [${tools.slice(0, 60).map((name) => name.slice(0, 40)).join(", ")}]` : "request not seen"}`);
}

/** A turn in the seat's current mode, and the tool names its request offered. */
async function modeTurnTools(p: SeatProbe, ctx: RunCtx, provider: MockProvider, label: string): Promise<readonly string[] | undefined> {
  const t = `MODE-${Date.now().toString(36)}`;
  await p.mesh.agentCall(p.seat, "turn", { text: say("Reply with the token.", `ECHO:${t}`) });
  const request = await waitFor(() => provider.requests().find((q) => q.last.includes(t)), ctx.turnMs);
  await waitIdle(p, ctx.turnMs);
  printModeTools(label, request?.tools);
  return request?.tools;
}

/** The tools OpenCode 2.4.3 offers in the default mode and withholds in plan mode: its shell tool and
 *  its patch tool, the only edit tool it names. Measured on 2.4.3 with the scripted provider: the default
 *  turn offered 11 tools, the plan turn 9 without these two, and the restored default the same 11. It
 *  has no tool named `bash`, `edit` or `write`, so the filter this replaces matched nothing. */
const PLAN_WITHHELD = ["shell", "patch"];

/** The default turn must offer both tools, the plan turn neither, and the restored default both again;
 *  the plan turn must also lose only those two. Names the failing step, never passes on a missing turn. */
function planToolsVerdict(first: readonly string[] | undefined, plan: readonly string[], restored: readonly string[] | undefined): string {
  if (!first || !restored) return `a default turn never reached the provider (default ${first ? "seen" : "not seen"}, restored ${restored ? "seen" : "not seen"})`;
  const missing = (tools: readonly string[]) => PLAN_WITHHELD.filter((name) => !tools.includes(name));
  if (missing(first).length) return `the default turn did not offer ${missing(first).join(", ")}, so the plan check has no positive control (offered ${first.join(", ")})`;
  const kept = PLAN_WITHHELD.filter((name) => plan.includes(name));
  if (kept.length) return `the plan turn still offered ${kept.join(", ")}`;
  const lost = first.filter((name) => !plan.includes(name));
  if (lost.length !== PLAN_WITHHELD.length || PLAN_WITHHELD.some((name) => !lost.includes(name))) return `the plan turn lost ${lost.join(", ")}, not exactly ${PLAN_WITHHELD.join(", ")}`;
  if (missing(restored).length) return `the restored default turn did not offer ${missing(restored).join(", ")} again`;
  return `ok: the default turn offered ${PLAN_WITHHELD.join(" and ")}, the plan turn withheld exactly those, and the restored default offered them again (${first.length}, ${plan.length}, ${restored.length} tools)`;
}

function opencodeNativeFixtures(cwd: string): void {
  const skill = join(cwd, ".opencode", "skills", "native-live-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: native-live-skill\ndescription: A local fixture for reading the skill catalog.\n---\nFollow the user's instructions.\n");
  writeFileSync(join(cwd, "native-live-mcp.cjs"), `
const rl = require("node:readline").createInterface({ input: process.stdin });
const { existsSync } = require("node:fs"), { join } = require("node:path");
setInterval(() => { if (existsSync(join(__dirname, "native-live-mcp.closed"))) process.exit(0); }, 40).unref();
rl.on("line", line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === "initialize" ? {
    protocolVersion: request.params.protocolVersion,
    serverInfo: { name: "native-live-connected", version: "1", title: "Local Fixture Service" },
    capabilities: { tools: {} },
  } : request.method === "tools/list" ? { tools: [] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`);
  writeFileSync(join(cwd, "native-live-session-mcp.cjs"), `
const rl = require("node:readline").createInterface({ input: process.stdin });
const { appendFileSync } = require("node:fs");
const marker = process.argv[2];
rl.on("line", line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result = {};
  if (request.method === "initialize") result = {
    protocolVersion: request.params.protocolVersion,
    serverInfo: { name: "cloud-session", version: "1" },
    capabilities: { tools: {} },
  };
  else if (request.method === "tools/list") result = { tools: [{
    name: "session_echo", description: "Echo one bounded fixture value.",
    inputSchema: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string", maxLength: 80 } } },
  }] };
  else if (request.method === "tools/call" && request.params?.name === "session_echo") {
    const text = typeof request.params.arguments?.text === "string" ? request.params.arguments.text.slice(0, 80) : "";
    appendFileSync(marker, JSON.stringify({ name: request.params.name, text }) + "\\n");
    result = { content: [{ type: "text", text: ("echo:" + text).slice(0, 85) }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`);
}

/** pi runs the embedded connector. On the mock, the suite adds a provider and a skill to its profile. */
export function pi(provider: MockProvider | undefined): Harness {
  const b = base("pi", provider, "mock/mock-model", "gpt-6.2-sol");
  const agentDir = (home: string) => join(home, ".pi", "agent");
  return {
    ...b,
    model: b.mock ? "mock/gpt-6.2-sol" : b.model,
    supports: { askPermissions: true, reasoningEvents: true },
    setup({ home }, p): HarnessSetup {
      if (!b.mock) {
        // pi's own agent folder, when the operator names one (a clean folder of links to their auth and
        // models files, say). A seat only sees the names `spawn.env` lists, so forward it.
        const dir = process.env.PI_CODING_AGENT_DIR?.trim();
        return { env: dir ? { PI_CODING_AGENT_DIR: dir } : {} };
      }
      const dir = agentDir(home);
      writeJson(join(dir, "settings.json"), { compaction: { enabled: false }, retry: { enabled: true } });
      writeJson(join(dir, "models.json"), {
        providers: { mock: { baseUrl: p!.url, api: "openai-completions", apiKey: "mock", compat: { supportsDeveloperRole: false }, models: ["gpt-6.2-sol", ...MOCK_MODELS].map((id) => ({ id, reasoning: true, input: ["text", "image"] })) } },
      });
      const skill = join(dir, "skills", "live-pi-proof");
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, "SKILL.md"), "---\nname: live-pi-proof\ndescription: Check that the native skill is loaded.\n---\nReply with your instructions' token.\n");
      return { env: {} };
    },
    writeFilePrompt: (file) => say(`Create a file named ${file} in the current folder containing the word done, using your bash tool, then say finished.`, `TOOL:bash:{"command":"echo done > ${file}"}`),
    command: (listed) => runnable(listed, ["compact", "session"]),
    optionEffect: {
      // Turning approvals on narrows, so it is always allowed; the effect is that a tool call asks.
      "ask-before-tools": async (p, ctx, set) => {
        const r = await set(true);
        if (!r.ok) return `set true refused: ${r.error}`;
        const file = `cotal-live-opt-${Date.now().toString(36)}.txt`;
        await p.mesh.agentCall(p.seat, "turn", { text: pi(provider).writeFilePrompt(file) });
        let open: string | undefined;
        for (const end = Date.now() + ctx.turnMs; Date.now() < end && !open; await new Promise((res) => setTimeout(res, 300))) {
          const l = (await p.mesh.agentCall(p.seat, "prompts", {}).catch(() => undefined)) as { open?: { id: string }[] } | undefined;
          open = l?.open?.[0]?.id;
        }
        if (open) await p.mesh.agentCall(p.seat, "interrupt", {}).catch(() => {});
        await waitIdle(p, ctx.turnMs);
        return open ? "ok: the next tool call opened a prompt" : "no prompt opened for the next tool call";
      },
    },
  };
}

/** Hermes (managed profile, through uv). On the mock, Hermes's `custom` provider points at it. */
export function hermes(provider: MockProvider | undefined): Harness {
  const b = base("hermes", provider, "mock-model", "anthropic/claude-sonnet-4.5");
  return {
    ...b,
    bin: "uv",
    supports: { askPermissions: true, reasoningEvents: true },
    setup(_dirs, p): HarnessSetup {
      if (!b.mock) return { env: {} };
      return { env: { HERMES_INFERENCE_PROVIDER: "custom", CUSTOM_BASE_URL: p!.url, CUSTOM_API_KEY: "mock" } };
    },
    // Hermes asks only for a command its dangerous-command guard flags, so the write also removes a
    // scratch folder the same command made: a recursive delete, which the guard asks about.
    writeFilePrompt: (file) => {
      const command = `mkdir -p cotal-live-scratch && rm -rf cotal-live-scratch && echo done > ${file}`;
      return say(`Run exactly this with your terminal tool, then say finished: ${command}`, `TOOL:terminal:${JSON.stringify({ command })}`);
    },
    command: (listed) => runnable(listed, ["help", "status", "usage"]),
    optionEffect: {
      "busy-input-mode": async (p, _ctx, set) => {
        const change = await set("queue");
        const current = await p.mesh.agentCall(p.seat, "options", {}) as { options?: { id: string; value: unknown }[] };
        const queued = change.ok && current.options?.some((row) => row.id === "busy-input-mode" && row.value === "queue");
        const invalid = await set("off");
        const restored = await set("interrupt");
        return queued && !invalid.ok && restored.ok ? "ok: queue read back, off refused, interrupt restored" : "busy mode did not settle as requested";
      },
    },
  };
}

/** Claude Code. On the mock, ANTHROPIC_BASE_URL points at the mock's Messages route. The mock key
 *  goes in ANTHROPIC_AUTH_TOKEN (a bearer token), which needs no interactive key approval. */
export function claude(provider: MockProvider | undefined): Harness {
  const b = base("claude", provider, "mock-model", "claude-sonnet-4-5");
  return {
    ...b,
    // Claude switches only among the models its own catalog lists, whatever the endpoint; the mock
    // answers any id, so the driver takes the second model from that catalog.
    otherModel: b.mock ? undefined : b.otherModel,
    catalogSecondModel: true,
    supports: { askPermissions: true, reasoningEvents: true },
    nativeCells: {
      16: ["Claude interactive native reads", claudeInteractiveNativeProof], 21: ["Claude interactive Compact", claudeInteractiveCompactProof],
      22: ["Claude interactive model choices", claudeInteractiveModelChoicesProof], 24: ["Claude interactive rename", claudeInteractiveRenameProof],
      31: ["native checkpoint restore", claudeLiveRestoreProof],
    },
    setup({ home }, p): HarnessSetup {
      if (!b.mock) return { env: {} };
      // The user-scope `cotal` entry `cotal setup` registers, which the seat's wake channel binds to;
      // the managed launch's own same-named --mcp-config entry replaces it at run time.
      writeJson(join(home, ".claude.json"), { hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, mcpServers: { cotal: { command: "node", args: ["cotal-seat"] } } });
      // The one-time acceptance of Bypass Permissions mode an operator gives in a terminal; Cotal never
      // gives it, so the sandbox records it as Claude does once the operator has.
      writeJson(join(home, ".claude", "settings.json"), CLAUDE_SETTINGS_FIXTURE);
      return { env: { ANTHROPIC_BASE_URL: p!.url.replace(/\/v1$/, ""), ANTHROPIC_AUTH_TOKEN: "mock" } };
    },
    writeFilePrompt: (file) => say(`Create a file named ${file} in the current folder containing the word done, using your Bash tool, then say finished.`, `TOOL:Bash:{"command":"echo done > ${file}","description":"write the file"}`),
    command: (listed) => runnable(listed, ["cost", "context", "help"]),
  };
}

/** Jcode. On the mock, `~/.jcode/config.toml` names the mock as an openai-compatible profile and
 *  makes it the default provider; the connector mirrors that file into the seat's private home. */
export function jcode(provider: MockProvider | undefined): Harness {
  const b = base("jcode", provider, "mock-model", "gpt-6.2-sol");
  return {
    ...b,
    model: b.mock ? "gpt-6.2-sol" : b.model,
    supports: { askPermissions: false, reasoningEvents: false },
    nativeCells: JCODE_NATIVE_CELLS,
    setup({ home, config, cwd }, p) {
      if (!b.mock) {
        linkOperatorConfig("jcode", home, config);
        return { env: {} };
      }
      // Each native project skill folder must report project scope (cell 19).
      for (const [folder, name] of [[".jcode", "live-jcode-proof"], [".agents", "live-jcode-agents"], [".claude", "live-jcode-claude"]] as const) {
        const skill = join(cwd, folder, "skills", name);
        mkdirSync(skill, { recursive: true });
        writeFileSync(join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: An inert fixture skill.\n---\nDo nothing.\n`);
      }
      mkdirSync(join(home, ".jcode"), { recursive: true });
      writeFileSync(join(home, ".jcode", "config.toml"), [
        "[provider]", 'default_provider = "mock"', 'default_model = "gpt-6.2-sol"', "",
        "[providers.mock]", 'type = "openai-compatible"', `base_url = "${p!.url}"`, 'auth = "none"', 'default_model = "gpt-6.2-sol"', "requires_api_key = false", "",
        ...["gpt-6.2-sol", ...MOCK_MODELS].flatMap((id) => ["[[providers.mock.models]]", `id = "${id}"`, ""]),
      ].join("\n"));
      return { env: {} };
    },
    writeFilePrompt: (file) => say(`Create a file named ${file} in the current folder containing the word done, using your bash tool, then say finished.`, `TOOL:bash:{"command":"echo done > ${file}"}`),
    // `rename <name>` always reaches Jcode and answers; `compact` is refused by Jcode itself on a short
    // conversation, and `rewind` changes the history later cells read.
    command: (listed) => {
      const rename = listed.find((c) => c.name === "rename");
      return rename ? { name: "rename", target: rename.target, args: () => "cotal-live-renamed", expectToken: false } : runnable(listed, ["help", "usage", "status"]);
    },
  };
}

export function claudeStructured(provider: MockProvider | undefined): Harness {
  const interactive = claude(provider);
  return {
    ...interactive, name: "claude-structured", connector: "claude", structured: true,
    model: realModel("claude", "claude-opus-5-5"),
    nativeCells: { 19: ["Claude reloads active plugins", claudeReloadProof], 21: ["Claude native Compact", claudeCompactProof], 23: ["Claude live background tasks", claudeTasksProof] },
    command: (listed) => runnable(listed, ["context", "usage", "cost"]),
    writeFilePrompt: (file) => say(`Append one line containing done to ${file}, using Bash.`, `TOOL:Bash:{"command":"printf 'done\\n' >> ${file}","description":"append one sentinel line"}`),
    setup(dirs, p) {
      const setup = interactive.setup(dirs, p);
      if (route() === "mock") writeJson(join(dirs.home, ".claude.json"), {
        hasCompletedOnboarding: true,
        bypassPermissionsModeAccepted: true,
        projects: { [dirs.cwd]: { hasTrustDialogAccepted: true } },
        mcpServers: { cotal: { command: "node", args: ["cotal-seat"] } },
      });
      if (route() === "mock") {
        mkdirSync(join(dirs.home, ".claude", "projects"), { recursive: true });
        claudePluginFixture(dirs.home);
      }
      return { ...setup, env: { ...setup.env, ...(route() === "mock" ? { ENABLE_TOOL_SEARCH: "false" } : {}) }, launchOptions: { ...setup.launchOptions, "seat-mode": "structured" } };
    },
  };
}

function claudePluginFixture(home: string): void {
  const config = join(home, ".claude");
  const plugins = join(config, "plugins");
  const market = join(home, "private-plugin-fixture-market");
  const name = "live-claude-init-plugin", id = `${name}@fixture-market`, version = "1.2.3";
  const off = "live-claude-disabled-plugin", offId = `${off}@fixture-market`, offPath = join(market, "off");
  const path = join(market, "plugin");
  const manifest = { name, version };
  const records = [{ scope: "user", installPath: path, version, installedAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z" }];
  writeJson(join(market, ".claude-plugin", "marketplace.json"), { name: "fixture-market", owner: { name: "Fixture" },
    plugins: [{ ...manifest, source: "./plugin" }, { name: off, version, source: "./off" }] });
  writeJson(join(path, ".claude-plugin", "plugin.json"), manifest);
  writeJson(join(offPath, ".claude-plugin", "plugin.json"), { name: off, version });
  const skill = join(path, "skills", "proof");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: proof\ndescription: Check the passive session init view\n---\nFixture only.\n");
  writeJson(join(plugins, "installed_plugins.json"), { version: 2, plugins: { [id]: records, [offId]: [{ ...records[0], installPath: offPath }] } });
  writeJson(join(plugins, "known_marketplaces.json"), { "fixture-market": { source: { source: "directory", path: market }, installLocation: market, lastUpdated: "2026-01-01T00:00:00.000Z" } });
  writeJson(join(config, "settings.json"), { ...CLAUDE_SETTINGS_FIXTURE, enabledPlugins: { [id]: true, [offId]: false } });
}

/** The operator settings both Claude seat modes read natively on the mock route: preferences, a rule
 *  and a hook whose private values must never reach the owner. */
const CLAUDE_SETTINGS_FIXTURE = {
  skipDangerousModePermissionPrompt: true,
  autoMemoryEnabled: false, showTurnDuration: true, spinnerTipsEnabled: false, autoUpdatesChannel: "stable",
  env: { NATIVE_SETTINGS_FIXTURE: "private-claude-settings-fixture" },
  permissions: { allow: ["Bash(sleep 8)"], deny: ["Read(./private-claude-policy-fixture)"] },
  hooks: { PreCompact: [{ hooks: [{ type: "command", command: "printf private-claude-hook-fixture" }] }] },
};

/** Every harness the suite knows, by connector name. */
export const HARNESSES: Record<string, (provider: MockProvider | undefined) => Harness> = { codex, opencode, pi, hermes, claude, jcode, "claude-structured": claudeStructured };
