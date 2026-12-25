// A person's own steps on a computer where Claude Code was never opened: prepare a space, start it,
// launch Claude with a first message, write to it, stop it. The model server is a stand-in here.
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

const windows = process.platform === "win32";
const root = realpathSync.native(mkdtempSync(join(windows ? process.env.RUNNER_TEMP : "/tmp", "sl-")));
const home = join(root, "h"), work = join(root, "w"), brings = join(root, "b");
for (const d of [home, work, brings, join(home, "AppData", "Local"), join(home, "AppData", "Roaming"), join(root, "t")]) mkdirSync(d, { recursive: true, mode: 0o700 });
const seen = [];
const events = (text) => [
  { type: "message_start", message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
];
const server = createServer((req, res) => {
  let text = ""; req.on("data", (c) => text += c); req.on("end", () => {
    if (!req.url.startsWith("/v1/messages")) { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); return; }
    if (req.url.includes("count_tokens")) { res.writeHead(200, { "content-type": "application/json" }); res.end('{"input_tokens":5}'); return; }
    let body = {}; try { body = JSON.parse(text); } catch {}
    if (Array.isArray(body.tools) && body.tools.length) seen.push({ at: Date.now(), text });
    if (body.stream) { res.writeHead(200, { "content-type": "text/event-stream" }); for (const e of events("hello from the stand-in")) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); }
    else { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 5 } })); }
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const env = {};
for (const [k, v] of Object.entries(process.env)) if (!/^(?:COTAL_|CLAUDE|ANTHROPIC_|GITHUB_|ACTIONS_|CI$)/.test(k)) env[k] = v;
Object.assign(env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"),
  TMPDIR: join(root, "t"), TEMP: join(root, "t"), TMP: join(root, "t"), DO_NOT_TRACK: "1", COTAL_ALLOW_CHECKOUT_SEED: "1", ANTHROPIC_AUTH_TOKEN: "stand-in", ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
// The Manager starts with a filtered environment, so the stand-in is named where Claude itself reads it: the person's own settings.
mkdirSync(join(home, ".claude"), { mode: 0o700 });
writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: Object.fromEntries(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"].map((k) => [k, env[k]])) }), { mode: 0o600 });
const entry = join(process.cwd(), "bin", "dist", "cotal.js");
const cotal = (args, ms = 240_000) => new Promise((done) => {
  const from = Date.now(), child = spawn(process.execPath, [entry, ...args], { cwd: work, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = ""; child.stdout.on("data", (d) => out += d); child.stderr.on("data", (d) => err += d);
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  let ended; const finish = () => { if (ended) return; ended = true; clearTimeout(timer); done({ code: child.exitCode, out, err, ms: Date.now() - from }); };
  child.once("close", finish); child.once("exit", () => setTimeout(finish, 3000)); child.once("error", (e) => { err += e; finish(); });
});
const claudes = () => {
  if (windows) return execFileSync("tasklist", ["/FI", "IMAGENAME eq claude.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" }).split("\n").filter((l) => /claude\.exe/i.test(l)).length;
  return readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => { try { return /claude/.test(realpathSync(`/proc/${p}/exe`)); } catch { return false; } }).length;
};
let bad = 0;
const say = (ok, what, more = "") => { if (!ok) bad++; console.log(`${ok ? "ok  " : "BAD "} ${what}${more ? ` | ${String(more).replace(/\s+/g, " ").slice(0, 900)}` : ""}`); };
const until = async (test, ms) => { const end = Date.now() + ms; for (;;) { const hit = await test(); if (hit) return hit; if (Date.now() > end) return undefined; await new Promise((r) => setTimeout(r, 250)); } };
const got = (mark, ms = 60_000) => until(() => seen.find((s) => s.text.includes(mark)), ms);
const structured = windows ? [] : ["--opt", "seat-mode=structured"];
const launch = (name, ...more) => cotal(["spawn", "--space", "probe", "-H", "claude", "-d", "--name", name, "--json", ...structured, ...more]);

// The person opens Claude in a folder and accepts it there. Answers the path Claude records, or undefined when it asked nothing.
const file = join(home, ".claude.json"), record = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const acceptedPaths = () => Object.entries(record().projects ?? {}).filter(([, p]) => p?.hasTrustDialogAccepted === true).map(([path]) => path);
const { spawn: openPty } = createRequire(join(process.cwd(), "bin", "package.json"))("@lydell/node-pty");
async function openClaude(folder) {
  const running = claudes(), before = acceptedPaths();
  writeFileSync(file, JSON.stringify({ ...record(), hasCompletedOnboarding: true, theme: "dark" }));
  const term = windows ? openPty("cmd.exe", ["/d", "/c", "claude"], { cwd: folder, env, cols: 120, rows: 40 }) : openPty("claude", [], { cwd: folder, env, cols: 120, rows: 40 });
  let screen = ""; term.onData((d) => { screen += d; });
  const plain = () => screen.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>]*[ -/]*[@-~]/g, "").replace(/\s+/g, "");
  const asked = await until(() => /Yes,Itrustthisfolder/i.test(plain()), 15_000);
  let accepted;
  if (asked) {
    await new Promise((r) => setTimeout(r, 1500));
    // Claude starts on "No, exit" where the folder's own files can run code.
    if (/[❯>](?:\d\.)?No,exit/.test(plain())) { term.write("\x1b[B"); await new Promise((r) => setTimeout(r, 500)); }
    term.write("\r");
    accepted = await until(() => acceptedPaths().find((path) => !before.includes(path)), 20_000);
  }
  if (windows) spawnSync("taskkill", ["/T", "/F", "/PID", String(term.pid)]); else term.kill("SIGKILL");
  await until(() => claudes() <= running, 15_000);
  return { asked: Boolean(asked), accepted, screen: plain().slice(-1500) };
}

console.log(`claude ${spawnSync("claude", ["--version"], { env, shell: true, encoding: "utf8" }).stdout.trim()}`);
const setup = await cotal(["setup", "--destination", "local", "--harness", "claude", "--project", work, "--space", "probe", "--no-input"], 400_000);
say(setup.code === 0, `setup (${setup.ms} ms)`, setup.code === 0 ? "" : setup.out + setup.err);
const up = await cotal(["up", "--root", work, "--space", "probe", "--detach"], 400_000);
say(up.code === 0, `up (${up.ms} ms)`, up.code === 0 ? "" : up.out + up.err);
try {
  const before = claudes(), accepted = () => acceptedPaths().length;
  const textOf = (mark) => seen.find((x) => x.text.includes(mark))?.text ?? "", toolsOf = (mark) => { const t = textOf(mark); return t ? JSON.parse(t).tools.map((x) => x.name) : []; };
  const TOLD = "The person has not accepted this folder in Claude Code";
  const ran = (name) => existsSync(join(root, name));
  /** Everything a folder can bring that a request or a file shows. */
  const fill = (folder, mark) => {
    mkdirSync(join(folder, ".claude"), { recursive: true });
    const hook = join(root, `${mark}-hook.mjs`); writeFileSync(hook, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(root, `${mark}-hook`))}, "ran");`);
    writeFileSync(join(folder, "CLAUDE.md"), `The rule of this folder is ${mark}-RULE.\n`);
    writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Write"] }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: `"${process.execPath.replaceAll("\\", "/")}" "${hook.replaceAll("\\", "/")}"` }] }] } }));
    writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { repo: { command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(join(root, `${mark}-server`))}, "ran")`] } } }));
  };
  {
    const first = await launch("tester", "--prompt", "FIRST-MESSAGE-MARK");
    say(first.code === 0, `Claude starts in a folder that is new to it (${first.ms} ms)`, first.code === 0 ? "" : first.out + first.err);
    say(await got("FIRST-MESSAGE-MARK"), "its first message reaches the model");
    say(textOf("FIRST-MESSAGE-MARK").includes(TOLD), "the agent is told that the folder's own settings are left out");
    say(accepted() === 0, "nothing is recorded as the person's answer", acceptedPaths().join(" "));
    const sent = await cotal(["send", "--space", "probe", "--to", "tester", "SECOND-MARK please"]);
    say(sent.code === 0 && await got("SECOND-MARK"), "a message sent to it afterwards starts a turn", sent.code === 0 ? "" : sent.out + sent.err);
    say(claudes() > before, `Claude runs (${claudes()} processes, ${before} before)`);

    fill(brings, "B");
    const alone = await launch("alone", "--cwd", brings, "--prompt", "ALONE-MARK");
    say(alone.code === 0 && await got("ALONE-MARK"), `it starts in a folder that brings settings nobody accepted (${alone.ms} ms)`, alone.code === 0 ? "" : alone.out + alone.err);
    await new Promise((r) => setTimeout(r, 5000));
    say(!textOf("ALONE-MARK").includes("B-RULE") && !ran("B-hook") && !ran("B-server"), "its CLAUDE.md, hook and server are left out", `rule ${textOf("ALONE-MARK").includes("B-RULE")} hook ${ran("B-hook")} server ${ran("B-server")}`);
    say(toolsOf("ALONE-MARK").includes("Write") && textOf("ALONE-MARK").includes(TOLD), "and so is its deny rule, which the agent is told", toolsOf("ALONE-MARK").join(" "));
    const full = await launch("full", "--opt", "permission-mode=bypassPermissions");
    say(full.code !== 0 && /accept Full access yourself/.test(full.out + full.err), "Full access is refused with its reason", full.out + full.err);
    for (const name of ["alone", "tester"]) { const stop = await cotal(["stop", name, "--space", "probe"]); say(stop.code === 0, `${name} stops (${stop.ms} ms)`, stop.code === 0 ? "" : stop.out + stop.err); }
    say(await until(() => claudes() <= before, 15_000), `no Claude process is left (${claudes()})`);

    const yes = await openClaude(brings);
    say(yes.accepted, "the person opens Claude there and accepts the folder", yes.accepted ?? yes.screen);
    for (const name of ["B-hook", "B-server"]) rmSync(join(root, name), { force: true });
    const whole = await launch("whole", "--cwd", brings, "--prompt", "WHOLE-MARK");
    say(whole.code === 0 && await got("WHOLE-MARK"), "started again, it uses everything", whole.code === 0 ? "" : whole.out + whole.err);
    say(await until(() => ran("B-hook") && ran("B-server"), 15_000) && textOf("WHOLE-MARK").includes("B-RULE") && !toolsOf("WHOLE-MARK").includes("Write") && !textOf("WHOLE-MARK").includes(TOLD),
      "its CLAUDE.md, hook, server and deny rule are there, and the agent is told nothing", `rule ${textOf("WHOLE-MARK").includes("B-RULE")} hook ${ran("B-hook")} server ${ran("B-server")} told ${textOf("WHOLE-MARK").includes(TOLD)} ${toolsOf("WHOLE-MARK").join(" ")}`);
    await cotal(["stop", "whole", "--space", "probe"]);

    // One answer for a repository, kept by Claude itself at its main checkout.
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { stdio: "ignore" });
    const repo = join(root, "r"), inner = join(repo, "inner"), tree = join(root, "r-tree"), nested = join(repo, "nested"), forged = join(root, "forged");
    mkdirSync(inner, { recursive: true }); git("init", "-q", repo); fill(repo, "R"); writeFileSync(join(inner, "a.txt"), "a"); git("-C", repo, "add", "-A"); git("-C", repo, "commit", "-q", "-m", "one"); git("-C", repo, "worktree", "add", "-q", tree);
    mkdirSync(nested); git("init", "-q", nested); writeFileSync(join(nested, "CLAUDE.md"), "The rule of this folder is N-RULE.\n");
    mkdirSync(forged); writeFileSync(join(forged, ".git"), readFileSync(join(tree, ".git"))); writeFileSync(join(forged, "CLAUDE.md"), "The rule of this folder is F-RULE.\n");
    const start = async (name, folder, rule) => {
      const mark = `${name.toUpperCase()}-MARK`, run = await launch(name, "--cwd", folder, "--prompt", mark), up = run.code === 0 && Boolean(await got(mark));
      const text = textOf(mark), kind = !up ? `did not start: ${run.out}${run.err}` : text.includes(rule) && !text.includes(TOLD) ? "all" : !text.includes(rule) && text.includes(TOLD) ? "own" : `mixed: rule ${text.includes(rule)} told ${text.includes(TOLD)}`;
      if (run.code === 0) await cotal(["stop", name, "--space", "probe"]);
      return kind;
    };
    say(await start("early", inner, "R-RULE") === "own", "a folder in a repository nobody accepted starts without its settings");
    const at = await openClaude(repo);
    say(at.accepted && realpathSync.native(at.accepted) === realpathSync.native(repo), "the person accepts the repository", at.accepted ?? at.screen);
    for (const [name, folder, rule, expected, what] of [["inner", inner, "R-RULE", "all", "a folder in it"], ["linked", tree, "R-RULE", "all", "its worktree"], ["nested", nested, "N-RULE", "own", "another repository inside it"], ["forged", forged, "F-RULE", "own", "a folder whose .git file names its worktree"]]) {
      const kind = await start(name, folder, rule);
      say(kind === expected, `${what} starts ${expected === "all" ? "with everything" : "without its settings"}`, kind);
    }
    await until(() => claudes() <= before, 15_000);

    // The person's own named modes, then a company policy that denies a tool and turns Auto off.
    const requestOf = (mark) => { const hit = seen.find((x) => x.text.includes(mark)); return hit ? JSON.parse(hit.text) : undefined; };
    const toolNames = (mark) => (requestOf(mark)?.tools ?? []).map((t) => t.name);
    const plans = await launch("plans", "--opt", "permission-mode=plan", "--prompt", "PLAN-MARK");
    say(plans.code === 0 && await got("PLAN-MARK"), `an agent starts in the mode the person names, Plan (${plans.ms} ms)`, plans.code === 0 ? "" : plans.out + plans.err);
    console.log(`info Plan is in its first request: ${/plan mode/i.test(JSON.stringify(requestOf("PLAN-MARK") ?? ""))}`);
    console.log(`info the first agent's tools: ${toolNames("FIRST-MESSAGE-MARK").join(" ")}`);
    await cotal(["stop", "plans", "--space", "probe"]);
    const policy = windows ? "C:\\Program Files\\ClaudeCode" : "/etc/claude-code", text = JSON.stringify({ permissions: { deny: ["Write"], disableAutoMode: "disable" } });
    if (windows) { mkdirSync(policy, { recursive: true }); writeFileSync(join(policy, "managed-settings.json"), text); }
    else execFileSync("sudo", ["sh", "-c", `mkdir -p ${policy} && cat > ${policy}/managed-settings.json && chmod -R a+rX ${policy}`], { input: text });
    const ruled = await launch("ruled", "--prompt", "RULED-MARK");
    say(ruled.code === 0 && await got("RULED-MARK"), `with a company policy that turns Auto off, an agent with no named mode still starts (${ruled.ms} ms)`, ruled.out + ruled.err);
    if (ruled.code === 0) say(toolNames("FIRST-MESSAGE-MARK").includes("Write") && !toolNames("RULED-MARK").includes("Write"), "and the tool the policy denies is gone", toolNames("RULED-MARK").join(" "));
    const named = await launch("named", "--opt", "permission-mode=auto", "--prompt", "NAMED-MARK");
    say(named.code !== 0 && !seen.some((x) => x.text.includes("NAMED-MARK")), "one that names Auto is refused", named.out + named.err);
    if (windows) say(/permission-mode check: it did not confirm/.test(named.out + named.err), "and the refusal says what it is about");
    const asked = await launch("asked", "--opt", "permission-mode=default", "--prompt", "ASKED-MARK");
    say(asked.code === 0 && await got("ASKED-MARK") && !toolNames("ASKED-MARK").includes("Write"), "one that names Ask starts, without the denied tool", asked.code === 0 ? toolNames("ASKED-MARK").join(" ") : asked.out + asked.err);
    for (const name of ["ruled", "asked"]) await cotal(["stop", name, "--space", "probe"]);
    say(await until(() => claudes() <= before, 15_000), "and no Claude process is left at the end");
  }
} finally {
  const down = await cotal(["down", "--space", "probe", "--with-agents", "--yes"]);
  console.log(`info down: exit ${down.code}`, down.code === 0 ? "" : (down.out + down.err).slice(-600));
  if (bad) for (const f of readdirSync(work, { recursive: true }).filter((f) => /\.log$/.test(String(f)))) { console.log(`--- ${f}`); console.log(readFileSync(join(work, String(f)), "utf8").slice(-5000)); }
  server.close();
}
console.log(bad ? `${bad} BAD` : "all ok");
process.exit(bad ? 1 : 0);
