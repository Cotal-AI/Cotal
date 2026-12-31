/**
 * The commands a Hermes seat lists on its agent endpoint (plugin/cotal/commands.py): what the
 * gateway's own `/commands` lists for the operator chat. That is each gateway command Hermes makes
 * available on a gateway, each plugin command and each skill command, less the commands the
 * gateway's slash access would refuse the operator when they run.
 *
 * The probe (operator-commands.probe.py) answers the adapter's real `commands` request over a stubbed
 * Hermes registry, skill list and access policy, and prints the lists. This side grades them.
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
if (!python) throw new Error("python is not on PATH, so the command list cannot be verified");
const probe = fileURLToPath(new URL("./operator-commands.probe.py", import.meta.url));
const plugin = fileURLToPath(new URL("../plugin", import.meta.url));
const res = spawnSync(python, ["-I", probe, plugin], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH } });
const line = res.stdout.split("\n").find((l) => l.startsWith("RESULT "));
if (res.status !== 0 || !line) throw new Error(`the probe did not run:\n${res.stdout}\n${res.stderr}`);

type Entry = { name: string; target: string; description: string; inputHint?: string };
const out = JSON.parse(line.slice("RESULT ".length)) as {
  no_runner: string | null;
  open: Entry[];
  gated: Entry[];
  extensions: { category: string; name: string; enabled?: boolean }[];
  skillPlatforms: string[];
  seen: { config: string; user: string; chat: string }[];
  compact: { output?: string };
  resume: { output?: string };
  cross_room: { code?: string };
  bad_compact: { code?: string };
  unsupported_busy?: { code?: string; message: string; unchanged: boolean };
};
const names = (list: Entry[], target: string): string => list.filter((e) => e.target === target).map((e) => e.name).join(",");

check("without the gateway's runner the request fails, never an empty list", out.no_runner?.includes("no runner") === true, out.no_runner);
check("gateway commands are listed, a CLI-only one only when its config gate is on", names(out.open, "command") === "status,model,compress,resume,verbose,deploy,compact", names(out.open, "command"));
check("a command carries its description and argument hint", JSON.stringify(out.open.find((e) => e.name === "model")) === JSON.stringify({ name: "model", target: "command", description: "Switch model", inputHint: "[model]" }), out.open);
check("a plugin command is listed with its hint", out.open.find((e) => e.name === "deploy")?.inputHint === "<env>", out.open);
check("/yolo, and a plugin command named after its alias, are never listed, with or without slash access",
  [...out.open, ...out.gated].every((e) => !["yolo", "unsafe", "approvals"].includes(e.name)), [...out.open, ...out.gated].map((e) => e.name));
check("each skill command is a skill, named without its slash", names(out.open, "skill") === "blank,release-notes" && out.open.find((e) => e.name === "release-notes")?.description === "Write release notes", out.open);
check("with slash access on, only the known commands the operator may run stay", names(out.gated, "command") === "status,deploy", names(out.gated, "command"));
check("slash access does not remove available skills, as the gateway does not check it for them", names(out.gated, "skill") === "blank,release-notes", names(out.gated, "skill"));
check("the command lists and native skill inventory read skills for the operator platform",
  out.skillPlatforms.join() === "cotal,cotal,cotal", out.skillPlatforms);
check("the native inventory lists only discovered skills",
  out.extensions.every((row) => row.category === "skill") && out.extensions.map((row) => row.name).join() === "blank,cotal-only,release-notes",
  out.extensions.map(({ category, name }) => ({ category, name })));
check("only the platform-disabled skill carries enabled false",
  out.extensions[1]?.enabled === false && out.extensions[0]?.enabled === undefined && out.extensions[2]?.enabled === undefined,
  out.extensions.map(({ name, enabled }) => ({ name, enabled })));
check("access is read for the operator chat with the gateway's config", out.seen.length === 2 && out.seen.every((s) => s.config === "the-gateway-config" && s.user === "operator" && s.chat === "operator"), out.seen);
check("typed Compact and Resume invoke the native handlers in the operator chat", out.compact.output === "/compress" && out.resume.output === "/resume First chat", out);
check("typed Compact rejects flags and Resume rejects cross-chat overrides", out.cross_room.code === "bad-request" && out.bad_compact.code === "bad-request", out);
check("a Hermes build without busy input fields refuses the write without creating fields",
  out.unsupported_busy?.code === "failed-precondition" && out.unsupported_busy.message === "this Hermes build does not expose the busy-input setting"
  && out.unsupported_busy.unchanged, out.unsupported_busy);

console.log(`hermes operator commands: ${pass} passed, ${fail} failed`);
console.log(`COTAL_SMOKE_SENTINEL cells=${pass + fail} passed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
