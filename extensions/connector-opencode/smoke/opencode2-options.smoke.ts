/**
 * The OpenCode 2.x seat's session mode (SPEC 13.22, `options` and `set-option`), against a fake
 * OpenCode server that answers as 2.4.3 was measured to: `POST /api/session/:id/agent { agent }` answers
 * 204 to any name, unknown ones included, and a switch is reported as `session.agent.selected`.
 *
 * Covered: the launch installs `cotal` and `cotal-plan` when it pins anything, with the plan agent a
 * copy of the cotal agent (model, variant, launch options) plus its instruction and edit and bash
 * denied, also when the launch's own permission allows everything, and sets COTAL_OPENCODE_MODES; a
 * launch that pins nothing installs neither and serves no mode. `options` lists `mode`, default or
 * plan, applying from the next turn. `set-option mode plan` POSTs the `cotal-plan` agent once and the
 * read then shows plan; default POSTs `cotal`. A mode outside default and plan is `bad-request` and an
 * unknown setting `not-found`, neither sent to OpenCode, so OpenCode never stores an agent the launch
 * did not install. A 4xx from OpenCode refuses the write. A switch at the terminal, reported as
 * `session.agent.selected`, moves the counter and shows on the next read, also to an agent the seat did
 * not install; another session's event changes nothing. The whole lane through `OptionLane`: presence
 * flags, a write's answer and `seq`.
 *
 * Run: pnpm smoke:opencode2-options
 */
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { OptionLane, optionFlags } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { opencodeConnector } from "../src/extension.js";
import { MODE_AGENTS, PLAN_PROMPT, opencodeOptions } from "../src/options2.js";
import { OpenCodeHttpError } from "../src/opencode2-http.js";

const { check, finish } = createSuite();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ── the launch ──
{
  const pinned = opencodeConnector.buildLaunch({ space: "s", name: "cody", events: false, model: "opencode/m3", variant: "high", launchOptions: { temperature: 0.2 } } as never);
  for (const a of pinned.artifacts ?? []) rmSync(a, { recursive: true, force: true });
  const cfg = JSON.parse(pinned.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as { agent?: Record<string, Record<string, unknown>>; default_agent?: string; permission?: unknown };
  const cotal = cfg.agent?.cotal, plan = cfg.agent?.[MODE_AGENTS.plan];
  check("a launch that pins a model installs cotal and cotal-plan, with cotal the default, and marks the seat as serving the mode",
    cfg.default_agent === "cotal" && cotal !== undefined && plan !== undefined && pinned.env?.COTAL_OPENCODE_MODES === "1", { agents: Object.keys(cfg.agent ?? {}), env: pinned.env?.COTAL_OPENCODE_MODES });
  check("cotal-plan carries the cotal agent's model, variant and launch options",
    plan?.model === "opencode/m3" && plan?.variant === "high" && plan?.temperature === 0.2 && plan?.mode === "primary", plan);
  check("cotal-plan adds the plan instruction and denies edit and bash, though the launch allows everything",
    plan?.prompt === PLAN_PROMPT && same(plan?.permission, { edit: "deny", bash: "deny" }) && cfg.permission === "allow", { plan, permission: cfg.permission });
  check("cotal itself keeps no plan instruction and no deny", cotal?.prompt === undefined && cotal?.permission === undefined, cotal);
  const allowAll = opencodeConnector.buildLaunch({ space: "s", name: "cody", events: false, model: "opencode/m3", launchOptions: { permission: "allow" } } as never);
  for (const a of allowAll.artifacts ?? []) rmSync(a, { recursive: true, force: true });
  const allowPlan = (JSON.parse(allowAll.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as { agent?: Record<string, Record<string, unknown>> }).agent?.[MODE_AGENTS.plan];
  check("a cotal agent whose launch options allow every tool gives the plan agent the same for the rest, with edit and bash still denied",
    same(allowPlan?.permission, { "*": "allow", edit: "deny", bash: "deny" }), allowPlan?.permission);
  const permissions = { "*": "ask", edit: "deny", bash: "deny", webfetch: "deny" };
  const governed = opencodeConnector.buildLaunch({ space: "s", name: "cody", events: false, model: "opencode/m3", variant: "high", launchOptions: { permission: permissions } } as never);
  for (const a of governed.artifacts ?? []) rmSync(a, { recursive: true, force: true });
  const governedAgents = (JSON.parse(governed.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as { agent?: Record<string, Record<string, unknown>> }).agent;
  check("both installed agents retain launch restrictions, model and variant",
    Object.values(MODE_AGENTS).every((name) => {
      const row = governedAgents?.[name];
      return same(row?.permission, permissions) && row?.model === "opencode/m3" && row.variant === "high";
    }), governedAgents);
  const bare = opencodeConnector.buildLaunch({ space: "s", name: "cody", events: false } as never);
  for (const a of bare.artifacts ?? []) rmSync(a, { recursive: true, force: true });
  const bareCfg = JSON.parse(bare.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as { agent?: unknown };
  check("a launch that pins nothing installs no agent and serves no mode, so the operator's default agent stays",
    bareCfg.agent === undefined && bare.env?.COTAL_OPENCODE_MODES === undefined, { agent: bareCfg.agent, env: bare.env?.COTAL_OPENCODE_MODES });
}

// ── the dispatcher against a fake OpenCode 2.4.3 ──
const SID = "ses_mode";
const posted: string[] = [];
let refuse = false;
let stored: string | undefined;
const json = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const oc = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (req.method === "POST" && req.url === `/api/session/${SID}/agent`) {
      const agent = (JSON.parse(raw || "{}") as { agent?: string }).agent ?? "";
      posted.push(agent);
      if (refuse) return json(res, 400, { _tag: "InvalidRequestError", message: "agent is not allowed here", field: "agent" });
      stored = agent; // 2.4.3 stores any name, unknown ones included
      return void res.writeHead(204).end();
    }
    res.writeHead(404).end();
  });
});
oc.listen(0, "127.0.0.1");
await once(oc, "listening");
const base = `http://127.0.0.1:${(oc.address() as { port: number }).port}`;
const api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json" } });
  if (!res.ok) throw await OpenCodeHttpError.from(res, path);
  return (res.status === 204 ? undefined : await res.json()) as T;
};

try {
  const modes = opencodeOptions({ api, ensureSession: async () => SID, session: () => SID });
  const now = () => Date.now();
  const budget = () => ({ deadlineMs: 25_000, receivedAt: now() });
  const lane = new OptionLane({ runtime: { id: "r".repeat(36), startedAt: 1 }, now });
  const seqs: number[] = [];
  lane.attach(modes.dispatcher, (s) => seqs.push(s));
  check("presence flags: options and set-option served", same(optionFlags(modes.dispatcher), { options: true, setOption: true }), optionFlags(modes.dispatcher));
  type Opt = { id: string; value: unknown; applies?: string; choices?: { value: string }[] };
  const modeOf = async () => {
    const r = await lane.options(budget());
    return r.ok && r.data.supported ? (r.data.options.find((o) => o.id === "mode") as Opt | undefined) : undefined;
  };
  const first = await modeOf();
  check("options lists mode, default or plan, applying from the next turn, default to start",
    first?.value === "default" && first.applies === "next-turn" && same(first.choices?.map((c) => c.value), ["default", "plan"]), first);

  const seq0 = lane.seq;
  const toPlan = await lane.setOption("mode", "plan", budget());
  const written = toPlan.ok ? (toPlan.data.options.find((o) => o.id === "mode") as Opt) : undefined;
  check("set-option plan POSTs the cotal-plan agent once and answers plan", toPlan.ok && written?.value === "plan" && same(posted, ["cotal-plan"]) && stored === "cotal-plan", { toPlan, posted });
  check("the counter moved", lane.seq > seq0, [seq0, lane.seq]);
  const back = await lane.setOption("mode", "default", budget());
  check("set-option default POSTs the cotal agent", back.ok && posted.at(-1) === "cotal" && stored === "cotal", { back, posted });

  const sent = posted.length;
  const badValue = await lane.setOption("mode", "build", budget());
  const unknownId = await lane.setOption("approvals", "x", budget());
  check("a mode outside default and plan is bad-request and an unknown setting not-found, neither sent, so OpenCode stores no agent the launch did not install",
    !badValue.ok && badValue.code === "bad-request" && !unknownId.ok && unknownId.code === "not-found" && posted.length === sent && stored === "cotal",
    { badValue, unknownId, posted });
  refuse = true;
  const refused = await lane.setOption("mode", "plan", budget());
  refuse = false;
  check("a switch OpenCode answers with a 4xx is refused failed-precondition, not-executed, and the mode stays", !refused.ok && refused.code === "failed-precondition" && refused.outcome === "not-executed" && (await modeOf())?.value === "default", refused);

  const seq1 = lane.seq;
  modes.event("session.agent.selected", { sessionID: SID, agent: "cotal-plan" });
  check("a switch at the terminal, reported as session.agent.selected, moves the counter and shows plan on the next read", lane.seq > seq1 && (await modeOf())?.value === "plan", [seq1, lane.seq]);
  modes.event("session.agent.selected", { sessionID: SID, agent: "build" });
  const other = await modeOf();
  check("a switch at the terminal to an agent the seat did not install shows under that agent's name", other?.value === "build" && other.choices?.some((c) => c.value === "build") === true, other);
  const seq2 = lane.seq;
  modes.event("session.agent.selected", { sessionID: "ses_someone_else", agent: "cotal" });
  check("another session's switch changes nothing", lane.seq === seq2 && (await modeOf())?.value === "build", lane.seq);
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  oc.closeAllConnections();
  oc.close();
  finish();
}
process.exit(process.exitCode ?? 0);
