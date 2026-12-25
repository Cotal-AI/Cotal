/**
 * What a Claude Code seat without a terminal starts with (`seat-mode=structured`, and every managed seat
 * on Windows): whether it may start in a folder, the arguments and private files of its launch, and the
 * checks on Claude's first answers. It builds launches and starts no Claude. Linux and Windows run it.
 *
 * Run: pnpm smoke:claude-structured-launch
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { claudeConnector } from "../src/extension.js";
import { claudeSeatMode, claudeSeatModes, STRUCTURED_PLAN_ENV, structuredChildEnv } from "../src/structured-launch.js";
import { STRUCTURED_FLOOR, structuredHandshakeRefusal, structuredInitFrameRefusal } from "../src/structured-transport.js";

if (process.platform === "darwin") skipSuite("Claude Code runs without its terminal on Linux and Windows only");
const windows = process.platform === "win32";
const { check, finish } = createSuite();
// The launches make their private folders under the temp folder, and nothing here starts a child to remove them.
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "claude-structured-launch-")));
for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = scratch;

{
  const mode = (opts: Parameters<typeof claudeSeatMode>[0], platform: NodeJS.Platform) => claudeSeatMode(opts, platform);
  check("a managed seat on Windows runs without Claude's terminal unless its launch asks for one, and other systems keep the terminal",
    mode({ cwd: "C:\\work" }, "win32") === "structured" && mode({ cwd: "C:\\work", launchOptions: { "seat-mode": "interactive" } }, "win32") === "interactive" &&
    mode({ cwd: "/work" }, "linux") === "interactive" && mode({ cwd: "/work" }, "darwin") === "interactive");
  check("a foreground launch on Windows, which names no managed folder, keeps the person's terminal", mode({}, "win32") === "interactive");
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
    type Plan = { args: string[]; permissionMode: string; permissionFallback?: string; prompt?: string; sessionId?: string; model?: string };
    const planOf = (extra: object): { plan: Plan; env: Record<string, string | undefined>; first?: unknown } => {
      const built = claudeConnector.buildLaunch({ ...structured, ...extra });
      const first = built.env!.COTAL_FIRST_COMMAND_FILE;
      try { return { plan: JSON.parse(readFileSync(built.env![STRUCTURED_PLAN_ENV]!, "utf8")) as Plan, env: { ...built.env }, ...(first ? { first: JSON.parse(readFileSync(first, "utf8")) as unknown } : {}) }; }
      finally { discardLaunchArtifacts(built.artifacts); }
    };
    const valueOf = (plan: Plan, flag: string): string | undefined => plan.args.includes(flag) ? plan.args[plan.args.indexOf(flag) + 1] : undefined;
    // The folder's trust, by Claude Code's own record.
    const project = join(cwd, "Project"), inner = join(project, "inner");
    mkdirSync(inner, { recursive: true }); mkdirSync(join(project, ".git"));
    const record = (value: string): void => writeFileSync(join(cwd, ".claude.json"), value);
    const answers = (path: string, accepted = true): string => JSON.stringify({ projects: { [path]: { hasTrustDialogAccepted: accepted } } });
    const untrusted = (folder: string): boolean => refusal({ cwd: folder }) ===
      `Trust this working directory in Claude Code before launching a structured seat. Open Claude Code in ${folder} once, choose "Yes, I trust this folder", then launch again.`;
    const unread = (): boolean => /^Cotal could not read which folders you trust in Claude Code\. Open Claude Code in .+ once/.test(refusal({ cwd: project }));
    check("a folder is refused, with what to do, where Claude Code has no record at all", untrusted(project), refusal({ cwd: project }));
    record("{}");
    check("and where its record does not name the folder", untrusted(project));
    record(answers(project, false));
    check("and where the person did not accept it", untrusted(project));
    record("{ not json");
    check("a record that cannot be read is refused as such", unread(), refusal({ cwd: project }));
    record(JSON.stringify({ projects: ["odd"] }));
    check("and so is one of another shape", unread(), refusal({ cwd: project }));
    record(answers(project));
    const accepted = planOf({ cwd: project }).plan;
    check("a folder the person accepted starts with every setting", refusal({ cwd: project }) === "" && !accepted.args.includes("--setting-sources"));
    check("the answer is not for a folder around it", untrusted(cwd));
    // Claude Code does not ask in a folder that another one answers for, so the refusal names the one that starts.
    const useInstead = (folder: string, at: string): boolean => refusal({ cwd: folder }) ===
      `You trust ${at} in Claude Code, not ${folder} itself. A structured seat starts only in the folder you trusted. Use ${at} as its working directory.`;
    const answerAt = (folder: string, at: string): boolean => refusal({ cwd: folder }) ===
      `Trust this working directory in Claude Code before launching a structured seat. Claude Code asks for it at ${at}: open Claude Code there once, choose "Yes, I trust this folder", then launch with ${at} as the working directory.`;
    const worktree = join(cwd, "worktree"), submodule = join(project, "module"), plain = join(cwd, "plain"), deep = join(plain, "a", "b");
    for (const folder of [worktree, submodule, deep]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(project, ".git", "worktrees", "worktree")}\n`);
    writeFileSync(join(submodule, ".git"), "gitdir: ../.git/modules/module\n");
    check("a folder inside an accepted repository is refused and told to use its root", useInstead(inner, project), refusal({ cwd: inner }));
    check("and so is a worktree of it, with the main checkout", useInstead(worktree, project), refusal({ cwd: worktree }));
    check("a repository inside it needs its own answer", untrusted(submodule), refusal({ cwd: submodule }));
    record("{}");
    check("a folder inside a repository nobody accepted is told where Claude Code asks", answerAt(inner, project) && answerAt(worktree, project), refusal({ cwd: inner }));
    record(answers(inner));
    check("a folder inside a repository starts where Claude Code recorded an answer for that folder itself", refusal({ cwd: inner }) === "" && untrusted(project), refusal({ cwd: inner }));
    record(answers(plain));
    check("outside a repository, a folder inside an accepted one is told to use that one", useInstead(deep, plain), refusal({ cwd: deep }));
    record(answers(project.toUpperCase()));
    check(windows ? "a folder Claude Code recorded in other letters is the same one on Windows" : "a folder of another name in other letters is another one", windows ? refusal({ cwd: project }) === "" : untrusted(project), refusal({ cwd: project }));
    if (windows) {
      record(answers(project.replaceAll("\\", "/")));
      check("and so is one it recorded with forward slashes", refusal({ cwd: project }) === "", refusal({ cwd: project }));
      const here = process.cwd();
      process.chdir(cwd);
      try {
        for (const partial of ["Project", project.slice(2), `${project.slice(0, 2)}Project`]) {
          record(answers(partial));
          check(`a recorded path without its drive or its folders accepts nothing: ${partial === "Project" ? "relative" : partial.startsWith("\\") ? "no drive" : "drive only"}`, untrusted(project), refusal({ cwd: project }));
        }
      } finally { process.chdir(here); }
    }
    record(answers(cwd));
    // Claude Code completes a profile without its full path from the seat's folder, and Cotal runs in another one.
    {
      const here = process.cwd(), away = join(cwd, "away"), home = join(cwd, "home"), said = "Set CLAUDE_CONFIG_DIR to a full path before launching";
      const names = windows ? ["USERPROFILE"] : ["HOME"], kept = names.map((name) => process.env[name]);
      for (const folder of [join(away, "profile"), home]) { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, ".claude.json"), answers(project)); }
      process.chdir(away);
      try {
        process.env.CLAUDE_CONFIG_DIR = "profile";
        check("a profile named without its full path is refused, though Cotal would find an answer in it from its own folder", refusal({ cwd: project }).startsWith(said), refusal({ cwd: project }));
        for (const name of names) process.env[name] = home;
        process.env.CLAUDE_CONFIG_DIR = "";
        check("an empty CLAUDE_CONFIG_DIR is none, so the record in the person's home counts", refusal({ cwd: project }) === "", refusal({ cwd: project }));
      } finally {
        process.chdir(here);
        process.env.CLAUDE_CONFIG_DIR = cwd;
        names.forEach((name, i) => { if (kept[i] === undefined) delete process.env[name]; else process.env[name] = kept[i]; });
      }
    }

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
    check("structured seat refuses to accept Full access for the person", /accept Full access yourself/.test(refusal(option("bypassPermissions"))));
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
