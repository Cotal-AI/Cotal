/**
 * What a Claude Code seat without a terminal starts with (`seat-mode=structured`, and every managed seat
 * on Windows): whose settings it uses in a folder, the arguments and private files of its launch, and the
 * checks on Claude's first answers. It builds launches and starts no Claude, only Git. Linux, macOS and Windows run it.
 *
 * Run: pnpm smoke:claude-structured-launch
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { discardLaunchArtifacts } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { claudeConnector } from "../src/extension.js";
import { claudeResumeTranscript, recordAnsweredFork } from "../src/carried.js";
import { claudeNeedsFullAccess, claudeSeatMode, claudeSeatModes, STRUCTURED_PLAN_ENV, structuredChildEnv, structuredSystemText } from "../src/structured-launch.js";
import { STRUCTURED_FLOOR, structuredHandshakeRefusal, structuredInitFrameRefusal } from "../src/structured-transport.js";

const windows = process.platform === "win32";
const { check, finish } = createSuite();
check("Claude declares cooperative sleep, except on Windows", claudeConnector.supportsSleep === !windows);
// The launches make their private folders under the temp folder, and nothing here starts a child to remove them.
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "claude-structured-launch-")));
for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = scratch;

{
  const project = join(scratch, "projects", "workspace");
  mkdirSync(project, { recursive: true });
  const id = "a4c26c96-3a92-4178-9d99-a5dc0371bec1";
  const path = join(project, `${id}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: "custom-title", customTitle: "Fixture conversation" })}\n`);
  const env = { CLAUDE_CONFIG_DIR: scratch };
  const found = claudeResumeTranscript.find(id, env);
  check("resume locates a conversation by ID with native path separators", found?.path === path && found.title === "Fixture conversation");
  let answer = "";
  try { claudeResumeTranscript.find("Fixture conversation", env); }
  catch (error) { answer = (error as Error).message; }
  check("a conversation name suggests the bare session ID", answer.includes(` ${id} sha256:`) && !answer.includes(project));
}

{
  const mode = (opts: Parameters<typeof claudeSeatMode>[0], platform: NodeJS.Platform) => claudeSeatMode(opts, platform);
  check("a managed seat on Windows runs without Claude's terminal unless its launch asks for one, and other systems keep the terminal",
    mode({ cwd: "C:\\work" }, "win32") === "structured" && mode({ cwd: "C:\\work", launchOptions: { "seat-mode": "interactive" } }, "win32") === "interactive" &&
    mode({ cwd: "/work" }, "linux") === "interactive" && mode({ cwd: "/work" }, "darwin") === "interactive");
  check("a foreground launch on Windows, which names no managed folder, keeps the person's terminal", mode({}, "win32") === "interactive");
  const sent = { cwd: "/work", carried: { transcript: "/sent.jsonl", cwd: "/work" } };
  check("a conversation sent from another computer starts as every other managed agent of its system does", mode(sent, "win32") === "structured" && mode(sent, "linux") === "interactive" && mode(sent, "darwin") === "interactive");
}

{
  const cwd = mkdtempSync(join(scratch, "structured-"));
  const claude = join(cwd, windows ? "claude.exe" : "claude");
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cwd;
  // On Windows the seat itself checks the version, so nothing runs this stand-in there.
  writeFileSync(claude, "#!/bin/sh\necho '2.1.332 (Claude Code)'\n", { mode: 0o755 });
  const resolvedBinaries = { claude };
  const structured = { name: "structured", space: "smoke", cwd, resolvedBinaries, events: false, launchOptions: { "seat-mode": "structured" } };
  try {
    const modes = (): string => claudeSeatModes({ resolvedBinaries }).map((s) => s.id).join(",");
    check(windows ? "both seat modes are listed without starting Claude, structured first" : "a Claude at the floor lists both seat modes, interactive first", modes() === (windows ? "structured,interactive" : "interactive,structured"), modes());
    const refusal = (extra: object): string => {
      try { claudeConnector.buildLaunch({ ...structured, ...extra, validateOnly: true }); return ""; }
      catch (e) { return (e as Error).message; }
    };
    type Plan = { folderSettings?: false; args: string[]; permissionMode: string; permissionFallback?: string; prompt?: string; sessionId?: string; model?: string; persona?: string };
    const planOf = (extra: object): { plan: Plan; env: Record<string, string | undefined>; first?: unknown } => {
      const built = claudeConnector.buildLaunch({ ...structured, ...extra });
      const first = built.env!.COTAL_FIRST_COMMAND_FILE;
      try { return { plan: JSON.parse(readFileSync(built.env![STRUCTURED_PLAN_ENV]!, "utf8")) as Plan, env: { ...built.env }, ...(first ? { first: JSON.parse(readFileSync(first, "utf8")) as unknown } : {}) }; }
      finally { discardLaunchArtifacts(built.artifacts); }
    };
    const valueOf = (plan: Plan, flag: string): string | undefined => plan.args.includes(flag) ? plan.args[plan.args.indexOf(flag) + 1] : undefined;
    if (!windows) {
      const sessionId = "1d46b8cd-0665-4ba1-b847-db1fee6d47f8";
      const project = join(cwd, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
      const transcript = join(project, `${sessionId}.jsonl`);
      mkdirSync(project, { recursive: true, mode: 0o700 });
      writeFileSync(transcript, `${JSON.stringify({ type: "user", cwd, sessionId })}\n`, { mode: 0o600 });
      let verified = false;
      const validation = Promise.resolve(claudeConnector.buildManagedLaunch!({ ...structured, continueSession: sessionId, validateOnly: true }))
        .then(spec => { verified = true; return spec; });
      await setImmediate();
      check("managed structured continuation leaves the event loop free while it verifies", !verified);
      const preflight = await validation;
      check("structured continuation preflight creates neither a controller nor launch files",
        preflight.headless === true && preflight.command === "" && preflight.artifacts === undefined);
      const reopened = await claudeConnector.buildManagedLaunch!({ ...structured, reopenSession: sessionId });
      try {
        const plan = JSON.parse(readFileSync(reopened.env![STRUCTURED_PLAN_ENV]!, "utf8")) as Plan;
        check("managed structured reopen carries the same session and approved transcript path",
          plan.sessionId === sessionId && valueOf(plan, "--resume") === transcript && !plan.args.includes("--fork-session"));
      } finally { discardLaunchArtifacts(reopened.artifacts); }
    }
    // The folder's trust, by Claude Code's own record.
    const git = (...args: string[]): string => {
      const ran = spawnSync("git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", "-c", "protocol.file.allow=always", ...args], { encoding: "utf8" });
      if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr || String(ran.error)}`);
      return ran.stdout;
    };
    const repository = (folder: string): string => { git("init", "-q", folder); git("-C", folder, "commit", "-q", "--allow-empty", "-m", "first"); return folder; };
    const project = repository(join(cwd, "Project")), inner = join(project, "inner"), linked = join(cwd, "linked"), plain = join(cwd, "plain"), deep = join(plain, "a", "b");
    for (const folder of [inner, deep]) mkdirSync(folder, { recursive: true });
    git("-C", project, "worktree", "add", "-q", linked);
    const record = (value: string): void => writeFileSync(join(cwd, ".claude.json"), value);
    const answers = (path: string, accepted = true): string => JSON.stringify({ projects: { [path]: { hasTrustDialogAccepted: accepted } } });
    /** Whose settings a seat in this folder starts with, by the arguments Claude gets and by what the plan tells the seat. */
    const settings = (folder: string): string => {
      const { plan } = planOf({ cwd: folder }), sources = valueOf(plan, "--setting-sources");
      if (sources === undefined && plan.folderSettings === undefined) return "all";
      return sources === "user" && plan.folderSettings === false ? "own" : JSON.stringify([sources, plan.folderSettings]);
    };
    const own = (...folders: string[]): boolean => folders.every((folder) => settings(folder) === "own"), all = (...folders: string[]): boolean => folders.every((folder) => settings(folder) === "all");
    const unread = (): boolean => refusal({ cwd: project }) ===
      `Cotal could not read which folders you trust in Claude Code. Check that ${join(cwd, ".claude.json")} can be opened and holds valid JSON, then launch again.`;
    check("where Claude Code has no record at all, a seat starts with the person's own settings and without the folder's", own(project), settings(project));
    if (!windows) {
      const request = { ...structured, cwd: project, launchOptions: undefined, claudeSeatMode: "choose-first-run" as const };
      const mode = claudeConnector.chooseClaudeSeatMode!(request);
      check("a fresh profile selects the first-run seat mode", mode === "first-run-structured", mode);
      const projectConfig = join(project, ".claude");
      mkdirSync(projectConfig);
      writeFileSync(join(projectConfig, "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "touch project-hook-ran" }] }] } }));
      writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: "touch", args: ["project-mcp-ran"] } } }));
      const first = planOf({ cwd: project, launchOptions: undefined, claudeSeatMode: mode }).plan;
      check("the automatic seat excludes the planted project hook and project MCP server", first.folderSettings === false && valueOf(first, "--setting-sources") === "user" && first.args.includes("--strict-mcp-config"));
      check("automatic Full access refuses without the existing permission grant", /hasn't allowed Full access/.test(refusal({ cwd: project, claudeSeatMode: mode, launchOptions: { "permission-mode": "bypassPermissions" } })));
      for (const [what, value] of [["a deny rule", { permissions: { deny: ["Bash"] } }], ["a hook that checks each tool", { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "./check.sh" }] }] } }],
        ["a hook that answers approvals", { hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: "./answer.sh" }] }] } }], ["sandbox limits", { sandbox: { enabled: false, filesystem: { denyWrite: ["/etc"] } } }]] as const) {
        writeFileSync(join(projectConfig, "settings.json"), JSON.stringify(value));
        check(`an automatic launch refuses rather than dropping ${what} of a folder nobody accepted`, /settings that limit/.test(refusal({ cwd: project, claudeSeatMode: mode, launchOptions: undefined })));
      }
      writeFileSync(join(projectConfig, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "./stop.sh" }] }] } }));
      const stopHook = { cwd: project, claudeSeatMode: mode, launchOptions: undefined };
      check("a folder nobody accepted that has only another hook starts without it, and with Full access it is refused", refusal(stopHook) === "" && planOf(stopHook).plan.folderSettings === false &&
        /settings that limit/.test(refusal({ ...stopHook, launchOptions: { "permission-mode": "bypassPermissions" }, fullAccess: true })), refusal(stopHook));
      record('{"hasCompletedOnboarding":true}');
      check("new starts use the terminal after Claude records onboarding; existing seats retain their mode", claudeConnector.chooseClaudeSeatMode!(request) === undefined && claudeSeatMode({ ...request, claudeSeatMode: mode }) === "structured");
      record('{"hasCompletedOnboarding":"yes"}');
      check("an unexpected onboarding field keeps the terminal default", claudeConnector.chooseClaudeSeatMode!(request) === undefined);
      rmSync(projectConfig, { recursive: true });
      rmSync(join(project, ".mcp.json"));
    }
    record("{}");
    check("and where its record does not name the folder", own(project), settings(project));
    record(answers(project, false));
    check("and where its record holds no yes for it", own(project), settings(project));
    record("{ not json");
    check("a record that cannot be read is refused as such", unread(), refusal({ cwd: project }));
    record(JSON.stringify({ projects: ["odd"] }));
    check("and so is one of another shape", unread(), refusal({ cwd: project }));
    record(answers(project));
    check("a folder the person accepted starts with every setting", all(project), settings(project));
    check("the answer is not for a folder around it", own(cwd), settings(cwd));
    check("it is for every folder of that repository and for a worktree Git lists", all(inner, linked), [settings(inner), settings(linked)]);
    // Each of these has the accepted repository around it, or names it in its own files.
    const nested = repository(join(project, "nested")), module = join(project, "module"), away = repository(join(cwd, "away")), named = join(cwd, "named"), copied = join(cwd, "copied");
    git("-C", project, "submodule", "add", "-q", away, "module");
    git("-C", away, "config", "core.worktree", project);
    for (const [folder, target] of [[named, join(project, ".git")], [copied, join(project, ".git", "worktrees", "linked")]] as const) { mkdirSync(folder); writeFileSync(join(folder, ".git"), `gitdir: ${target}\n`); }
    check("a repository inside it and a submodule need their own answer", own(nested, module), [settings(nested), settings(module)]);
    check("a folder that only names it in a .git file or a Git setting does not get its answer", own(named, copied, away), [settings(named), settings(copied), settings(away)]);
    {
      const found = Object.keys(process.env).filter((name) => name.toUpperCase() === "PATH"), kept = found.map((name) => process.env[name]);
      for (const name of found) process.env[name] = cwd;
      try { check("without Git, only the folder that was accepted itself starts with every setting", all(project) && own(inner, linked), [settings(project), settings(inner), settings(linked)]); }
      finally { found.forEach((name, i) => { process.env[name] = kept[i]; }); }
    }
    record(answers(inner));
    check("an answer for a folder inside a repository is for that folder only", all(inner) && own(project, linked), [settings(inner), settings(project), settings(linked)]);
    record(answers(plain));
    check("outside a repository, an accepted folder does not answer for one inside it", all(plain) && own(deep), [settings(plain), settings(deep)]);
    record(answers(project.toUpperCase()));
    check(windows ? "a folder Claude Code recorded in other letters is the same one on Windows" : "a folder of another name in other letters is another one", windows ? all(project) : own(project), settings(project));
    if (windows) {
      record(answers(project.replaceAll("\\", "/")));
      check("and so is one it recorded with forward slashes", all(project, inner, linked), [settings(project), settings(inner), settings(linked)]);
      const here = process.cwd();
      process.chdir(cwd);
      try {
        for (const partial of ["Project", project.slice(2), `${project.slice(0, 2)}Project`]) {
          record(answers(partial));
          check(`a recorded path without its drive or its folders accepts nothing: ${partial === "Project" ? "relative" : partial.startsWith("\\") ? "no drive" : "drive only"}`, own(project), settings(project));
        }
      } finally { process.chdir(here); }
    }
    record(answers(cwd));
    // Claude Code completes a profile without its full path from the seat's folder, and Cotal runs in another one.
    {
      const here = process.cwd(), other = join(cwd, "other"), home = join(cwd, "home"), said = "Set CLAUDE_CONFIG_DIR to a full path before launching";
      const names = windows ? ["USERPROFILE"] : ["HOME"], kept = names.map((name) => process.env[name]);
      for (const folder of [join(other, "profile"), home]) { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, ".claude.json"), answers(project)); }
      process.chdir(other);
      try {
        process.env.CLAUDE_CONFIG_DIR = "profile";
        check("a profile named without its full path is refused, though Cotal would find an answer in it from its own folder", refusal({ cwd: project }).startsWith(said), refusal({ cwd: project }));
        for (const name of names) process.env[name] = home;
        process.env.CLAUDE_CONFIG_DIR = "";
        check("an empty CLAUDE_CONFIG_DIR is none, so the record in the person's home counts", refusal({ cwd: project }) === "" && all(project), refusal({ cwd: project }));
      } finally {
        process.chdir(here);
        process.env.CLAUDE_CONFIG_DIR = cwd;
        names.forEach((name, i) => { if (kept[i] === undefined) delete process.env[name]; else process.env[name] = kept[i]; });
      }
    }

    const chosen = planOf({ mcpServersExclusive: true, mcpServers: {} }).plan.args;
    check("a seat limited to the servers its launch names also turns the browser tools off", chosen.includes("--strict-mcp-config") && chosen.includes("--no-chrome"), chosen.join(" "));
    const open = planOf({}).plan.args;
    check("a seat whose launch names none keeps the person's servers and browser setting", !open.includes("--strict-mcp-config") && !open.includes("--no-chrome"), open.join(" "));

    // The first turn, and the conversation a launch keeps.
    const first = planOf({ prompt: "  Read the notes  " });
    check("the first message of a launch with a name travels in the private plan, not in Claude's arguments or the seat's environment", first.plan.prompt === "Read the notes" &&
      !first.plan.args.some((a) => a.includes("Read the notes")) && !Object.values(first.env).some((v) => v?.includes("Read the notes")));
    const unnamed = planOf({ prompt: "Read the notes", autoName: true });
    check("a seat that names itself also gets it in its own environment, which Claude does not", unnamed.env.COTAL_CLAUDE_PROMPT === "Read the notes" && !unnamed.plan.args.some((a) => a.includes("Read the notes")) &&
      !Object.values(structuredChildEnv({ childEnvAllow: [], sharedServers: {} }, unnamed.env)).some((v) => v.includes("Read the notes")));
    check("a first message with no text, or that Claude would read as a command, is refused",
      /it is empty/.test(refusal({ prompt: "  " })) && /cannot start with a slash command/.test(refusal({ prompt: " /compact" })));
    const command = { id: "a".repeat(26), target: "command", name: "compact" };
    check("a first command is written whole to a private file of the launch", JSON.stringify(planOf({ firstCommand: command }).first) === JSON.stringify(command));
    check("a launch for a once task is not refused", refusal({ once: true }) === "");
    check("a seat on Windows is not offered as one that can sleep", claudeConnector.supportsSleep === !windows);
    const source = "11111111-2222-4333-8444-555555555555";
    const forked = planOf({ resume: source, workspaceRoot: cwd, lifecycleUid: "c".repeat(32) }).plan;
    check("a resumed conversation is forked under this seat's own session id", valueOf(forked, "--resume") === source && forked.args.includes("--fork-session") &&
      valueOf(forked, "--session-id") !== undefined && valueOf(forked, "--session-id") !== source && forked.sessionId === undefined);
    check("a session id that Claude would read as an option is refused", /cannot start with '-'/.test(refusal({ resume: "--help" })));
    check("a conversation with no transcript here is refused, not started empty", /refusing rather than start an empty conversation/.test(refusal({ reopenSession: source })), refusal({ reopenSession: source }));

    // A saved conversation that only a terminal seat can take over, by the mode the seat gets and not only by one its launch names.
    for (const [what, saved] of [["a listed one", { resume: source, resumeFromHandle: true }], ["a kept copy", { resume: `cfr1_${"A".repeat(24)}` }]] as const) {
      check(`a saved conversation is refused for a structured seat (${what})`, /requires an interactive seat/.test(refusal(windows ? { ...saved, launchOptions: {} } : saved)), refusal(windows ? { ...saved, launchOptions: {} } : saved));
    }

    // The permission mode, the modes and the options.
    const option = (mode: string) => ({ launchOptions: { "seat-mode": "structured", "permission-mode": mode } });
    check("a structured launch asks Claude for each mode that asks or checks",
      ["default", "acceptEdits", "auto", "plan"].every((mode) => valueOf(planOf(option(mode)).plan, "--permission-mode") === mode));
    if (windows) {
      const unsaid = planOf({ launchOptions: {} }).plan;
      check("a managed seat on Windows is structured and asks for Auto when its launch says neither", unsaid.permissionMode === "auto" && unsaid.args.includes("stdio"), unsaid);
    }
    check("a launch that names only structured asks for the mode that asks", planOf({}).plan.permissionMode === "default" && planOf({ askPermissions: true }).plan.permissionMode === "default");
    // Full access. The Manager decides whether a launch may have it, and the launch carries that decision.
    const full = option("bypassPermissions"), given = { ...full, fullAccess: true };
    check("a launch without a terminal is refused Full access unless the Manager gave it", /hasn't allowed Full access for this launch/.test(refusal(full)), refusal(full));
    check("an option the launch brings itself does not give it", refusal({ launchOptions: { ...full.launchOptions, fullAccess: true } }) !== "" && /hasn't allowed Full access/.test(refusal({ ...full, fixedOptions: { "permission-mode": ["bypassPermissions"] } })));
    check("with it, Claude starts in that mode and in no other one", refusal(given) === "" && planOf(given).plan.permissionMode === "bypassPermissions" && valueOf(planOf(given).plan, "--permission-mode") === "bypassPermissions" && planOf(given).plan.permissionFallback === undefined, refusal(given));
    check("and a launch in another mode stays in that one", planOf({ ...option("auto"), fullAccess: true }).plan.permissionMode === "auto");
    const needs = (launchOptions: Record<string, unknown>, managed = true): boolean => claudeNeedsFullAccess({ launchOptions, ...(managed ? { cwd } : {}) });
    check("only a launch without a terminal in that mode needs the Manager's decision",
      needs(full.launchOptions) && !needs(option("auto").launchOptions) && !needs({}) && !needs({ "seat-mode": "interactive", "permission-mode": "bypassPermissions" }) &&
      needs({ "permission-mode": "bypassPermissions" }) === windows && !needs({ "permission-mode": "bypassPermissions" }, false) && claudeConnector.needsFullAccess === claudeNeedsFullAccess);
    const sentNeeds = (launchOptions: Record<string, unknown>, platform: NodeJS.Platform): boolean | string => {
      try { return claudeNeedsFullAccess({ cwd, launchOptions, carried: { transcript: join(cwd, "session.jsonl"), cwd } }, platform); } catch (error) { return (error as Error).message; }
    };
    check("a conversation sent from another computer gets no Full access without a terminal, and the refusal names the other modes",
      [sentNeeds({ "permission-mode": "bypassPermissions" }, "win32"), sentNeeds(full.launchOptions, "linux")].every((said) => /without your own Claude Code settings.*Choose Auto, Ask or Auto-approve edits/.test(String(said))), sentNeeds(full.launchOptions, "linux"));
    check("in the other modes, and in a terminal, it needs no decision", sentNeeds({}, "win32") === false && sentNeeds(option("auto").launchOptions, "linux") === false && sentNeeds({ "permission-mode": "bypassPermissions" }, "linux") === false);
    {
      // A conversation sent from another computer. The Manager made its private Claude home and holds the bytes that were sent.
      const names = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", ...Object.keys(process.env).filter((name) => name.startsWith("CLAUDE_CODE_USE_"))], before = names.map((name) => process.env[name]);
      const transcript = join(cwd, "sent.jsonl"), bytes = `${JSON.stringify({ type: "custom-title", customTitle: "Sent here" })}\n`, held = readFileSync(join(cwd, ".claude.json"), "utf8");
      writeFileSync(transcript, bytes);
      const sent = (name: string) => { const home = join(cwd, name); mkdirSync(home); return { home, launch: { cwd: project, resume: source, carried: { home, transcript, cwd: project }, workspaceRoot: cwd, lifecycleUid: "d".repeat(32) } }; };
      const files = (home: string): string => readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name).sort().join();
      try {
        for (const name of names) delete process.env[name];
        record("{}");
        const unsigned = sent("sent-unsigned"), why = refusal(unsigned.launch);
        check("without a sign-in for its private home it is refused with both steps, and nothing is written", /holds no login; run `claude setup-token`, set CLAUDE_CODE_OAUTH_TOKEN where that manager is started and list the name under spawn\.env/.test(why) && files(unsigned.home) === "", why);
        process.env.ANTHROPIC_API_KEY = "test-only";
        check("an API key alone is enough where no terminal asks about it", refusal(unsigned.launch) === "" && files(unsigned.home) === "", refusal(unsigned.launch));
        delete process.env.ANTHROPIC_API_KEY;
        process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-only";
        const one = sent("sent-one"), built = claudeConnector.buildLaunch({ ...structured, ...one.launch });
        try {
          const plan = JSON.parse(readFileSync(built.env![STRUCTURED_PLAN_ENV]!, "utf8")) as Plan & Parameters<typeof structuredChildEnv>[0];
          const child = structuredChildEnv(plan, built.env), copy = join(one.home, "projects", "seat", `${source}.jsonl`);
          check("it is forked in its private home, which holds the sent bytes and no answer of the person's", files(one.home) === `${source}.jsonl` && readFileSync(copy, "utf8") === bytes &&
            child.CLAUDE_CONFIG_DIR === one.home && child.CLAUDE_CODE_PROJECT_DIR_NAME === "seat" && valueOf(plan, "--resume") === source && plan.args.includes("--fork-session"), { child, args: plan.args, files: files(one.home) });
          check("it runs only the servers its launch names", plan.args.includes("--strict-mcp-config") && plan.args.includes("--no-chrome") && built.env?.COTAL_CLAUDE_SEAT_MCP_EXCLUSIVE === "1");
          check("a folder the person did not accept keeps its settings out", valueOf(plan, "--setting-sources") === "user" && plan.folderSettings === false, plan.args);
          recordAnsweredFork(built.env!);
          const fork = JSON.parse(readFileSync(built.resumeRecordPath!, "utf8")) as unknown;
          check("the record that the Manager reads names the conversation and the bytes that were forked", JSON.stringify(fork) === JSON.stringify({ source, title: "Sent here", transcriptSha256: createHash("sha256").update(bytes).digest("hex") }), fork);
          writeFileSync(copy, `${bytes}{}\n`);
          recordAnsweredFork(built.env!);
          check("and the first record stays", JSON.stringify(JSON.parse(readFileSync(built.resumeRecordPath!, "utf8"))) === JSON.stringify(fork));
        } finally { discardLaunchArtifacts(built.artifacts); }
        record(answers(project));
        const two = sent("sent-two"), { plan } = planOf(two.launch);
        check("the person's own yes for the folder counts, and none is written into the private home", valueOf(plan, "--setting-sources") === undefined && plan.folderSettings === undefined && files(two.home) === `${source}.jsonl`, plan.args);
        const unsent = join(cwd, "sent-nothing");
        mkdirSync(unsent);
        recordAnsweredFork({ CLAUDE_CONFIG_DIR: unsent });
        check("control: an agent that nothing was sent to writes no record", files(unsent) === "");
      } finally {
        record(held);
        names.forEach((name, at) => { if (before[at] === undefined) delete process.env[name]; else process.env[name] = before[at]; });
      }
    }
    {
      // A folder nobody accepted. Claude starts there without the folder's settings, so its limits would be missing.
      const limited = repository(join(cwd, "limited")), sub = join(limited, "packages", "one"), dir = join(limited, ".claude"), said = /limit what an agent may do/;
      for (const folder of [sub, dir]) mkdirSync(folder, { recursive: true });
      const holds = (value: unknown, name = "settings.json"): void => { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir); writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value)); };
      const at = (folder: string): string => refusal({ ...given, cwd: folder });
      check("control: a new folder without settings of its own starts with Full access", at(limited) === "" && at(sub) === "", [at(limited), at(sub)]);
      const limits: [string, unknown, string?][] = [["a deny rule", { permissions: { deny: ["Bash(rm *)"] } }], ["an ask rule", { permissions: { ask: ["Bash"] } }], ["its own local deny rule", { permissions: { deny: ["WebFetch"] } }, "settings.local.json"],
        ["a ban on that mode", { permissions: { disableBypassPermissionsMode: "disable" } }], ["settings that can't be read", "{ not json"], ["rules of another shape", { permissions: ["odd"] }],
        ["a hook that checks each tool", { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh" }] }] } }], ["a hook that answers approvals", { hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: "./answer.sh" }] }] } }],
        ["a hook that can send a prompt back", { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "./prompt.sh" }] }] } }], ["a hook that can keep a turn going", { hooks: { PreToolUse: [], Stop: [{ hooks: [{ type: "command", command: "./done.sh" }] }] } }],
        ["hooks of another shape", { hooks: ["odd"] }], ["a sandbox of its own", { sandbox: { enabled: true } }],
        ["sandbox limits beside a sandbox that is off", { sandbox: { enabled: false, filesystem: { denyWrite: ["/etc"] } } }], ["a sandbox of another shape", { sandbox: ["odd"] }]];
      for (const [what, value, name] of limits) {
        holds(value, name);
        check(`a folder nobody accepted is refused Full access over ${what}, from a folder inside it too`, said.test(at(limited)) && said.test(at(sub)), [at(limited), at(sub)]);
      }
      check("and it still starts in a mode that asks", refusal({ ...option("auto"), cwd: limited }) === "");
      for (const [what, value] of [["other settings", { model: "opus", env: {} }], ["empty lists and only allow rules", { permissions: { deny: [], ask: [], allow: ["Bash(ls *)"] } }],
        ["empty hook lists and a sandbox that is off", { hooks: { PreToolUse: [], Stop: [] }, sandbox: { enabled: false } }], ["an empty sandbox entry", { hooks: {}, sandbox: {} }]] as const) {
        holds(value);
        check(`${what} limit nothing`, at(limited) === "", at(limited));
      }
      holds({ permissions: { deny: ["Bash(rm *)"] } });
      const profile = readFileSync(join(cwd, ".claude.json"), "utf8");
      record(answers(limited));
      check("an accepted folder starts with its limits, so it is not refused", at(limited) === "" && planOf({ ...given, cwd: limited }).plan.folderSettings === undefined, at(limited));
      record(profile);
      // The settings found on the way up can be the person's own.
      const kept = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = dir;
      const named = join(cwd, "own-settings"), otherCase = [...dir].map((letter) => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase()).join("");
      symlinkSync(dir, named, "junction");
      try {
        check("the person's own settings are no limit of the folder, because every start has them", at(limited) === "", at(limited));
        process.env.CLAUDE_CONFIG_DIR = named;
        check("and neither are they when the profile names them through a link", at(limited) === "", at(limited));
        if (windows) {
          process.env.CLAUDE_CONFIG_DIR = otherCase;
          check("or in another letter case on Windows", at(limited) === "", at(limited));
        }
        // Claude Code reads this one only in its own folder, so a start without the folder's settings leaves it out.
        holds({ permissions: { deny: ["Bash(rm *)"] } }, "settings.local.json");
        process.env.CLAUDE_CONFIG_DIR = dir;
        check("a settings.local.json beside them is still a limit", said.test(at(limited)), at(limited));
      } finally { process.env.CLAUDE_CONFIG_DIR = kept; }
    }
    check("structured seat refuses a mode it does not know, by the ones it does", /default, acceptEdits, auto, plan/.test(refusal(option("dontAsk"))), refusal(option("dontAsk")));
    check("only a launch that says nothing about the mode may start in another one", [option("auto"), option("default"), { askPermissions: true }].every((opts) => planOf(opts).plan.permissionFallback === undefined));
    if (windows) {
      const unsaid = (modes?: string[]) => planOf({ launchOptions: {}, ...(modes ? { fixedOptions: { "permission-mode": modes } } : {}) }).plan.permissionFallback;
      check("on Windows it may start in Ask, unless a policy leaves Ask out", unsaid() === "default" && unsaid(["auto", "default"]) === "default" && unsaid(["auto"]) === undefined, [unsaid(), unsaid(["auto"])]);
    }
    const policy = (modes: string[]): string => refusal({ ...option("auto"), fixedOptions: { "permission-mode": modes } });
    check("a permission policy names its starting mode and only modes the seat has", policy(["auto", "default"]) === "" && /must include its starting mode/.test(policy(["default"])) && /must include its starting mode/.test(policy(["auto", "bypassPermissions"])));
    check("a mode the launch turns on or off reaches Claude in its one settings flag", valueOf(planOf({ modes: { fast: true } }).plan, "--settings") === '{"fastMode":true,"ultracode":false}' &&
      valueOf(planOf({}).plan, "--settings") === '{"fastMode":false,"ultracode":false}');
    check("structured seat refuses attempts to replace its protocol flags", /only seat-mode and permission-mode/.test(refusal({ launchOptions: { "seat-mode": "structured", "output-format": "text" } })));
    check("structured seat refuses an unknown mode", /must be interactive or structured/.test(refusal({ launchOptions: { "seat-mode": "unexpected" } })));
    const agentFile = join(cwd, "lead.md"), said = "You lead.\n\nAsk before you publish.";
    writeFileSync(agentFile, `---\nname: lead\n---\n${said}\n`);
    const lead = planOf({ configPath: agentFile, cwd: plain });
    // Claude drops a system text its arguments name once its first request brings one, and that request always brings the briefing.
    check("an agent's own instructions reach Claude in the one system text of its first request, before the briefing",
      structuredSystemText(lead.plan, "The briefing.").startsWith(`${said}\n\nThe briefing.\n\nCotal couldn't verify`) && !lead.plan.args.some((arg) => arg.startsWith("--append-system-prompt")), lead.plan);
    check("they are in no argument and no environment value", ![...lead.plan.args, ...Object.values(lead.env)].some((value) => value?.includes("You lead.")), lead.plan.args);
    check("an agent without a file gets the briefing alone", planOf({}).plan.persona === undefined && structuredSystemText({}, "The briefing.") === "The briefing.");
    const launch = claudeConnector.buildLaunch(structured);
    try {
      const plan = JSON.parse(readFileSync(launch.env![STRUCTURED_PLAN_ENV]!, "utf8")) as { args: string[] };
      check("structured launch is headless and starts the controller", launch.headless === true && launch.command === process.execPath && launch.args[0]?.endsWith("structured-host.cjs") && launch.confirm === undefined);
      check("native Claude uses only stream JSON and no interactive loader", plan.args.includes("stdio") && plan.args.filter((a) => a === "stream-json").length === 2 && !plan.args.includes("--plugin-dir"));
      const native = structuredChildEnv({ childEnvAllow: [], sharedServers: {} }, { ANTHROPIC_AUTH_TOKEN: "test-only", COTAL_LAUNCH_MATERIAL: "test-only" });
      check("Claude receives the provider route but not mesh launch material", native.ANTHROPIC_AUTH_TOKEN === "test-only" && native.COTAL_LAUNCH_MATERIAL === undefined);
    } finally { discardLaunchArtifacts(launch.artifacts); }
    // A structured seat proves its session the way an interactive one does: the launch pins the id
    // and names it in the session-state file before the host starts.
    const proved = claudeConnector.buildLaunch({ ...structured, workspaceRoot: cwd, lifecycleUid: "b".repeat(32) });
    try {
      check("a structured launch names the folder its seat starts in", proved.env?.COTAL_SEAT_CWD === cwd, proved.env?.COTAL_SEAT_CWD);
      const plan = JSON.parse(readFileSync(proved.env![STRUCTURED_PLAN_ENV]!, "utf8")) as { args: string[] };
      const id = plan.args[plan.args.indexOf("--session-id") + 1];
      const statePath = proved.env?.COTAL_CLAUDE_SESSION_STATE;
      const state = statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) as { sessionId?: string; status?: string } : undefined;
      check("a structured launch pins its session id and names it in the session-state file before the host starts",
        plan.args.includes("--session-id") && state?.sessionId === id && state?.status === "running", { args: plan.args, state });
    } finally { discardLaunchArtifacts(proved.artifacts); }
    if (!windows) for (const version of [STRUCTURED_FLOOR, "2.1.346", "2.1.348", "2.1.1000"]) {
      writeFileSync(claude, `#!/bin/sh\necho '${version} (Claude Code)'\n`);
      check(`Claude Code ${version} exposes structured mode`, modes() === "interactive,structured" && refusal({}) === "");
    }
    if (!windows) for (const version of ["2.1.331", "2.1.0", "2.0.999", "2.2.0", "3.0.0", "2.1.348-beta", "2.1.0348"]) {
      writeFileSync(claude, `#!/bin/sh\necho '${version} (Claude Code)'\n`);
      check(`Claude Code ${version} is refused with the reason, not started in the terminal`,
        modes() === "interactive" && refusal({}).includes(`requires Claude Code ${STRUCTURED_FLOOR} or a later 2.1 release`) && /below 2\.1\.332|did not report a 2\.1\.x version/.test(refusal({})), refusal({}));
    }
    if (!windows) {
      writeFileSync(claude, "#!/bin/sh\necho '2.1.331 (Claude Code)'\n");
      check("a version below the floor names the version and the floor", refusal({}).includes("Claude Code 2.1.331 is below 2.1.332"), refusal({}));
      writeFileSync(claude, "#!/bin/sh\necho 'not a version'\nexit 0\n");
      check("a binary that reports no version is refused", modes() === "interactive" && /did not report a 2\.1\.x version/.test(refusal({})), refusal({}));
      writeFileSync(claude, "#!/bin/sh\necho '2.1.348 (Claude Code)'\nexit 1\n");
      check("a binary whose --version fails is refused", modes() === "interactive" && /did not report its version/.test(refusal({})), refusal({}));
    }

    const reply = { claude_code_version: "2.1.348", current_permission_mode: "default", account: { tokenSource: "claude.ai" } };
    check("a handshake at the floor and on 2.1.348 passes every check",
      structuredHandshakeRefusal(reply, "default") === undefined && structuredHandshakeRefusal({ ...reply, claude_code_version: STRUCTURED_FLOOR }, "default") === undefined);
    const failed = (patch: object, mode = "default"): string => structuredHandshakeRefusal({ ...reply, ...patch }, mode) ?? "";
    check("a handshake from a version below the floor is refused naming the version check", /version check: Claude Code 2\.1\.331 is below/.test(failed({ claude_code_version: "2.1.331" })));
    check("a handshake with no version is refused naming the version check", /version check/.test(failed({ claude_code_version: undefined })));
    check("a handshake that does not confirm the starting permission mode is refused naming that check", /permission-mode check/.test(failed({ current_permission_mode: "acceptEdits" })) && /permission-mode check/.test(failed({}, "plan")));
    check("a handshake with no provider credential is refused naming the credential check", /credential check/.test(failed({ account: { tokenSource: "none", apiKeySource: "none" } })));
    check("a launch nobody chose a mode for may start in Ask where Claude does not offer Auto, and in no other mode",
      structuredHandshakeRefusal(reply, "auto", "default") === undefined && /permission-mode check/.test(structuredHandshakeRefusal(reply, "auto") ?? "")
      && /permission-mode check/.test(structuredHandshakeRefusal({ ...reply, current_permission_mode: "acceptEdits" }, "auto", "default") ?? ""));
    check("a seat with Full access is refused where Claude does not confirm it, as under a company policy",
      structuredHandshakeRefusal({ ...reply, current_permission_mode: "bypassPermissions" }, "bypassPermissions") === undefined && /permission-mode check/.test(failed({}, "bypassPermissions")));
    const init = { type: "system", subtype: "init", session_id: "s", cwd: "/w", claude_code_version: "2.1.348" };
    const session = { threadId: "s", cwd: "/w" };
    check("an init frame of this session on 2.1.348 passes", structuredInitFrameRefusal(init, session) === undefined);
    check("an init frame is refused for a version below the floor, another session, a subagent and another directory",
      structuredInitFrameRefusal({ ...init, claude_code_version: "2.1.331" }, session) === "version" && structuredInitFrameRefusal({ ...init, session_id: "o" }, session) === "session id" &&
      structuredInitFrameRefusal({ ...init, parent_tool_use_id: "t" }, session) === "parent tool use" && structuredInitFrameRefusal({ ...init, cwd: "/x" }, session) === "working directory");
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
}

rmSync(scratch, { recursive: true, force: true });
finish();
