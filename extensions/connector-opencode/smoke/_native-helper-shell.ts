import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { OpenCode2Element, OpenCode2MessagePage } from "../src/agui-source2.js";

const rootProbe = "NATIVE_HELPER_ROOT_PROBE";
const childProbe = "NATIVE_HELPER_CHILD_PROBE";
const delegate = "NATIVE_HELPER_DELEGATE";
const rootOutput = "shell-probe-root-ok";
const childOutput = "shell-probe-child-ok";
const rootShellCall = "call_native_root_shell";
const childShellCall = "call_native_child_shell";
const unavailableShell = 'No tool named "shell" is currently available.';
const unavailableShellWithGuidance = `${unavailableShell} Please use a tool from the available tool list.`;

type ToolRequest = { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
type Arm = "control" | "deny";

export function nativeHelperTool(body: ToolRequest) {
  if (body.messages.at(-1)?.role !== "user") return;
  const prompt = JSON.stringify(body.messages.at(-1)?.content ?? null);
  if (prompt.includes(childProbe)) return { id: childShellCall, name: "shell", args: { command: `printf '%s\\n' ${childOutput}` } };
  if (!prompt.includes(rootProbe) || !body.tools?.some(({ function: tool }) => tool.name === "subagent")) return;
  if (!prompt.includes(delegate)) {
    return { id: rootShellCall, name: "shell", args: { command: `printf '%s\\n' ${rootOutput}` } };
  }
  return { id: "call_native_delegate", name: "subagent",
    args: { agent: "general", description: "Native helper shell probe", prompt: childProbe } };
}

type Api = (path: string, method?: string, body?: object) => Promise<Response>;
type Tool = Extract<OpenCode2Element, { type: "tool" }>;

async function readJson<T>(api: Api, path: string): Promise<T> {
  const res = await api(path);
  assert.ok(res.ok, `${path}: HTTP ${res.status}`);
  return await res.json() as T;
}

export class ToolResultTimeout extends Error {
  constructor(label: string, readonly observation: object) {
    super(`Not reached: ${label}`);
  }
}

async function expectEventually<T>(read: () => Promise<T | undefined>, label: string, describe?: () => object): Promise<T> {
  const started = Date.now();
  let attempts = 0;
  for (const until = started + 20_000; Date.now() < until; await sleep(100)) {
    attempts++;
    const result = await read();
    if (result !== undefined) return result;
  }
  if (describe) throw new ToolResultTimeout(label, { attempts, elapsedMs: Date.now() - started, ...describe() });
  throw new Error(`Not reached: ${label}`);
}

function shellAnswer(tool: Tool, expected: string, arm: Arm, offered: boolean, strict: boolean) {
  const { status } = tool.state;
  if (strict && status === "completed") {
    assert.ok(Array.isArray(tool.state.content) && tool.state.content.some((part) => typeof part?.text === "string"),
      "2.4.3 completed shell result has no text content");
  }
  if (strict && status === "error") {
    assert.equal(typeof tool.state.error?.message, "string", "2.4.3 shell error has no message");
  }
  const answer = tool.state.error?.message ?? tool.state.content?.map(({ text }) => text ?? "").join("\n") ?? "";
  const ran = status === "completed" && answer.trim() === expected && (arm === "deny" || offered);
  const refused = arm === "deny" && !offered && status === "error"
    && (answer === unavailableShell || answer === unavailableShellWithGuidance);
  const verdict = ran ? "ran" : refused ? "refused" : "unexpected";
  return { status, offered, verdict, answer };
}

function requestForProbe(requests: readonly ToolRequest[], marker: string): ToolRequest | undefined {
  return requests.find(({ messages }) => {
    const user = messages.findLast(({ role }) => role === "user");
    return JSON.stringify(user?.content ?? null).includes(marker);
  });
}

function shellOffered(requests: readonly ToolRequest[], callId: string): boolean {
  const offers = requests.filter((request) => nativeHelperTool(request)?.id === callId)
    .map((request) => request.tools?.some(({ function: spec }) => spec?.name === "shell") ?? false);
  const [offered] = offers;
  assert.ok(offered !== undefined, `no model request for ${callId}`);
  assert.ok(offers.every((offer) => offer === offered), `model requests disagree about shell for ${callId}`);
  return offered;
}

function summarizeParts(content: unknown): object[] | null {
  if (!Array.isArray(content)) return content === undefined ? [] : null;
  return content.map((part) => {
    const type = typeof part?.type === "string" ? part.type : "unknown";
    if (type !== "tool") return { type };
    return {
      type,
      name: typeof part.name === "string" ? part.name : "unknown",
      state: typeof part.state?.status === "string" ? part.state.status : "unknown",
    };
  });
}

export async function observeNativeHelperShell(api: Api, session: string, arm: Arm, requests: readonly ToolRequest[], strict: boolean) {
  const messages = async (id: string) => {
    const page = await readJson<OpenCode2MessagePage>(api, `/api/session/${encodeURIComponent(id)}/message`);
    if (strict) {
      assert.ok(Array.isArray(page?.data) && page.data.every((message) => message && typeof message.type === "string"
        && (message.content === undefined || Array.isArray(message.content))), "unknown 2.4.3 message transcript shape");
    }
    return page;
  };
  const toolResult = (id: string, name: string, marker: string) => {
    let transcript: OpenCode2MessagePage["data"] = [];
    return expectEventually(async () => {
      const { data } = await messages(id);
      transcript = data;
      const parts = data.flatMap(({ content }) => content ?? []);
      if (strict) {
        assert.ok(parts.every((part) => part && typeof part.type === "string" && (part.type !== "tool"
          || (typeof part.name === "string" && ["streaming", "running", "completed", "error"].includes(part.state?.status)))),
        "unknown 2.4.3 tool transcript shape");
      }
      return parts.find((part): part is Tool =>
        part.type === "tool" && part.name === name && (part.state.status === "completed" || part.state.status === "error"));
    }, `${name} tool result in ${id}`, () => {
      const request = requestForProbe(requests, marker);
      return {
        offeredTools: request ? request.tools?.map((tool) => tool.function?.name ?? "unknown") ?? [] : null,
        transcript: transcript.map(({ type, content }) => ({ type, parts: summarizeParts(content) })),
      };
    });
  };
  const prompt = async (text: string) => {
    const response = await api(`/api/session/${encodeURIComponent(session)}/prompt`, "POST", { text });
    assert.ok(response.ok, `OpenCode accepted ${text}: ${response.status}`);
  };
  const version = strict ? "2.4.3" : "2.6.7";
  const printResult = (agent: string, { status, offered, verdict, answer }: ReturnType<typeof shellAnswer>) => {
    console.log(`opencode-native-helper-shell ${arm} version=${version} agent=${agent} status=${status} offered=${offered ? "yes" : "no"} verdict=${verdict} answer=${JSON.stringify(answer)}`);
  };

  await prompt(rootProbe);
  const root = shellAnswer(await toolResult(session, "shell", rootProbe), rootOutput, arm, shellOffered(requests, rootShellCall), strict);
  printResult("cotal", root);
  await expectEventually(async () => (await messages(session)).data.some(({ type }) => type === "idle") || undefined, "primary idle");
  await prompt(`${rootProbe} ${delegate}`);
  const child = await expectEventually(async () => {
    const result = await readJson<{ data: { id: string; agent?: string; parentID?: string }[] }>(api,
      `/api/session?parentID=${encodeURIComponent(session)}`);
    if (strict) {
      assert.ok(Array.isArray(result?.data) && result.data.every((row) => row && typeof row.id === "string"
        && typeof row.agent === "string" && typeof row.parentID === "string"), "unknown 2.4.3 child-list shape (expected id, agent and parentID)");
    }
    return result.data.find(({ agent, parentID }) => agent === "general" && parentID === session);
  }, "OpenCode general subagent created by the primary");
  const helper = shellAnswer(await toolResult(child.id, "shell", childProbe), childOutput, arm, shellOffered(requests, childShellCall), strict);
  printResult("general", helper);
  if (strict) {
    assert.notEqual(root.verdict, "unexpected", "unexpected 2.4.3 primary shell result");
    assert.notEqual(helper.verdict, "unexpected", "unexpected 2.4.3 helper shell result");
  }
  return { primary: root.verdict, helper: helper.verdict };
}
