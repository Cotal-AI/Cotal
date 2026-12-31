/**
 * A reply in the gateway's operator chat that no model response carried, such as a slash command's
 * output, is written to the turn journal so the owner's turn shows it on the event plane. A reply the
 * model wrote is on the journal already as its responses, and is not written twice. A turn the sidecar
 * handed over is told to it when it is done: how it ended, and the session its model ran in.
 *
 * The probe (operator-reply.probe.py) drives the real adapter, hooks and journal in the order the
 * gateway calls them, and prints each scenario's records. This side grades them.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") skipSuite("the Hermes connector is Unix-only");

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, extra?: unknown): void => {
  if (ok) pass += 1;
  else {
    fail += 1;
    console.error(`  x FAIL: ${name}${extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`);
  }
};

const python = ["python3", "python"].find((bin) => spawnSync(bin, ["-c", ""], { stdio: "ignore" }).status === 0);
if (!python) throw new Error("python is not on PATH, so the operator reply cannot be verified");
const probe = fileURLToPath(new URL("./operator-reply.probe.py", import.meta.url));
const plugin = fileURLToPath(new URL("../plugin", import.meta.url));
const res = spawnSync(python, ["-I", probe, plugin], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH } });
const line = res.stdout.split("\n").find((l) => l.startsWith("RESULT "));
if (res.status !== 0 || !line) throw new Error(`the probe did not run:\n${res.stdout}\n${res.stderr}`);

type Scenario = { records: { k: string; content?: string }[]; mesh: { target: Record<string, string>; text: string }[]; checkpointHints: number[]; frames: unknown[] };
const out = JSON.parse(line.slice("RESULT ".length)) as Record<string, Scenario>;
const kinds = (name: string): string => out[name]!.records.map((r) => (r.content === undefined ? r.k : `${r.k}:${r.content}`)).join(" | ");

check("a command turn's reply is journaled inside its processing", kinds("command") === "start | reply:Session: 3 messages | done", kinds("command"));
check("a model turn's reply is not journaled again", kinds("model") === "start | assistant:the answer | done", kinds("model"));
check("the next operator turn journals its reply again", kinds("after_model") === "start | reply:Model: claude | done", kinds("after_model"));
check("a peer's model call does not hide the operator's reply", kinds("peer_model") === "start | assistant:peer work | reply:Help text | done", kinds("peer_model"));
check("a model call on another platform does not hide it", kinds("other_platform") === "start | reply:Usage text | done", kinds("other_platform"));
check("a reply sent before the model runs is journaled, and the model's text once", kinds("ack_then_model") === "start | reply:Retrying | assistant:retried | done", kinds("ack_then_model"));
check("a reply in a peer's chat is not journaled", kinds("peer_chat") === "start | done", kinds("peer_chat"));
check("a reply in a peer's chat still goes to that peer", JSON.stringify(out.peer_chat!.mesh) === JSON.stringify([{ target: { peerId: "u_peer.ada" }, text: "hello ada" }]), out.peer_chat!.mesh);
check("the reply to a stop is neither journaled nor sent", kinds("stop_reply") === "start | done" && out.stop_reply!.mesh.length === 0, out.stop_reply);
check("a blank reply is not journaled", kinds("blank") === "start | done", kinds("blank"));
check("the error the gateway sends when the model never answered is journaled", kinds("gave_up") === "start | reply:API call failed after 3 retries | done", kinds("gave_up"));
check("progress and interim text before the model's answer are not journaled", kinds("progress_answered") === "start | assistant:checking | assistant:all done | done", kinds("progress_answered"));
check("a run that gives up after a tool step journals only the gateway's last reply", kinds("progress_gave_up") === "start | assistant:checking | reply:API call failed | done", kinds("progress_gave_up"));
check("a cancelled turn journals no progress line", kinds("cancelled") === "start | assistant:checking | done", kinds("cancelled"));
check("a peer or a channel gets the reply and none of the gateway's status lines", JSON.stringify(out.peer_status!.mesh) === JSON.stringify([{ target: { peerId: "u_peer.ada" }, text: "hello ada" }]), out.peer_status!.mesh);
check("a status line in the operator's chat is taken as before", kinds("operator_status") === "start | reply:API call failed after 3 retries | done", kinds("operator_status"));
check("a peer's answered run does not count as the operator's answer", kinds("peer_answered") === "start | assistant:peer work | reply:API call failed | done", kinds("peer_answered"));
check("no operator reply reaches the mesh with a target", Object.values(out).every((s) => s.mesh.every((m) => m.target.peerId === "u_peer.ada" || Object.keys(m.target).length === 0)));
check("a completed operator turn sends one checkpoint hint with the new busy count", out.model!.checkpointHints.join() === "0");
check("another chat and a cancelled operator turn send no checkpoint hint", !out.peer_chat!.checkpointHints.length && !out.cancelled!.checkpointHints.length);

const told = (name: string): string => JSON.stringify(out[name]!.frames);
check("the end of a turn the sidecar handed over names it, before the busy count without it", told("handed") === '[1,1,["turn-7","success","s-op"],0]', told("handed"));
check("a turn that never called its model names no session", told("handed_no_model") === '[1,1,["turn-7","success",null],0]', told("handed_no_model"));
check("a turn the gateway puts aside while it starts ends once, when the gateway has run it", told("handed_at_start") === '[1,1,"up",["turn-7","success","s-op"],0]', told("handed_at_start"));
check("such a turn is journaled once", kinds("handed_at_start") === "start | assistant:done it | done", kinds("handed_at_start"));
check("a stopped turn is told as cancelled", told("handed_stopped") === '[1,1,["turn-7","cancelled","s-op"],0]', told("handed_stopped"));
check("a turn whose chat was compacted names the session it went on in, and no other chat's", told("handed_compacted") === '[1,1,["turn-7","success","s-op-2"],0]', told("handed_compacted"));
check("a message that is not such a turn tells no turn's end", ["model", "command", "peer_chat"].every((name) => out[name]!.frames.every((f) => typeof f === "number")), told("model"));

console.log(`hermes operator reply: ${pass} passed, ${fail} failed`);
console.log(`COTAL_SMOKE_SENTINEL cells=${pass + fail} passed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
