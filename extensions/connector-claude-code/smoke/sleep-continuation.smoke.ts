/**
 * Claude Code continues the same conversation across sleep, as Pi, Codex and OpenCode do. The Manager's
 * contract (implementations/manager/src/sleep.ts and sleep-relaunch.ts): on sleep it asks the seat's
 * control socket to `quiesce` and records the session id and transcript file the seat answers. On wake
 * it relaunches with `reopenSession` set to that id. A connector that honors it reopens that session or
 * refuses the launch; it never starts an empty conversation.
 *
 * Everything here runs under a private HOME and CLAUDE_CONFIG_DIR. No claude binary is started, and
 * nothing reads the operator's ~/.claude.
 *
 * Cells:
 *  1. a `reopenSession` launch resumes the transcript file by its absolute path, with no
 *     `--fork-session`, and renders again each flag Claude does not restore on resume: the MCP config,
 *     the plugin dir, the wake channel, the settings and the permission mode;
 *  2. a `reopenSession` launch whose transcript is absent refuses by name; a `continueSession` launch
 *     (crash recovery) resumes the transcript when there is one, and refuses by name when there is none
 *     or when it belongs to another folder; a validate-only launch makes the same refusals, so a
 *     batch is refused before any of its seats starts; and a session that is a fork this connector
 *     retained for the seat continues only while the copy on disk is the retained one; and a project
 *     folder its group can write is reopened only when the host's rule accepts it. The Manager's real
 *     rule then judges a folder with this account's private group, an access list, another group and a
 *     group that gained a member, for the reopen, the retained picker fork and the saved-session list;
 *  3. over the real control socket, `quiesce` on an idle seat answers the session id and its transcript
 *     file, both as the session-state file records them, and refuses while a turn runs, a background command
 *     runs or a wake-up is scheduled that sleep can lose; the `session` reply gives the same answer and pauses nothing.
 *     It says that the session is confirmed only while the last main event named the same one. A connector
 *     that came back in a running session is told that session by the mod, which makes the seat ready to
 *     sleep and hands out nothing;
 *  4. a message relayed while the seat is quiesced is held, and after `unquiesce` it reaches the next turn;
 *  5. the connector declares `supportsSleep`, `supportsSessionReopen` and `supportsSessionContinuation`.
 *
 * Run: pnpm smoke:claude-sleep-continuation
 */
import { strict as assert } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, chownSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONTROL_PROTOCOL_VERSION, CotalEndpoint, controlCall, discardLaunchArtifacts, discardLaunchMaterial, isReachable, setupSpaceStreams, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";
import { commandSocketPath } from "../src/command-feed.js";
import type { ClaudeSession, ClaudeSessionOptions } from "../src/mcp.js";
import { quiesceClaudeSession, unquiesceClaudeSession } from "../src/session-gate.js";

const require = createRequire(import.meta.url);
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const SESSION = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const UNUSED = "2b7d9e10-3c4f-4a5b-8d6e-7f8091a2b3c4";

async function child(): Promise<void> {
  const { check, finish } = createSuite();
  const root = process.cwd();
  const servers = process.env.CLAUDE_SLEEP_SERVER!;
  const space = "claude_sleep";
  const home = join(root, "home"), profile = join(root, "profile"), cwd = join(root, "project");
  for (const dir of [home, profile, cwd]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The project declares the cotal server, as `cotal setup` does, so a managed launch is not refused for
  // a wake channel that could not bind.
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
  const shortTmp = process.env.TMPDIR || join(root, "tmp");
  mkdirSync(shortTmp, { recursive: true, mode: 0o700 });
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal"), TMPDIR: shortTmp });
  // Where Claude keeps this session's transcript: `<config>/projects/<cwd with non-alphanumerics as ->/<id>.jsonl`.
  const transcript = join(profile, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${SESSION}.jsonl`);
  const specs: LaunchSpec[] = [];
  const { claudeConnector } = await import("../src/extension.js");
  const launch = (extra: Partial<LaunchOpts> = {}): LaunchSpec => {
    const spec = claudeConnector.buildLaunch({ space, name: "sleeper", events: false, cwd, lifecycleUid: "a".repeat(32), modes: { fast: true }, ...extra } as LaunchOpts);
    specs.push(spec);
    return spec;
  };
  const outcome = (extra: Partial<LaunchOpts>): { spec?: LaunchSpec; error?: string } => {
    try { return { spec: launch(extra) }; } catch (e) { return { error: (e as Error).message }; }
  };
  const flagValue = (args: readonly string[], flag: string): string | undefined => {
    const at = args.indexOf(flag);
    return at < 0 ? undefined : args[at + 1];
  };
  let session: ClaudeSession | undefined;
  const peer = new CotalEndpoint({ servers, space, card: { name: "dm_peer", kind: "endpoint" }, consume: false, watchChannels: false });
  peer.on("error", () => {});
  try {
    let resume!: () => void;
    const held = { id: SESSION }, agent = {
      quiesced: true,
      unquiesce: () => new Promise<void>(resolve => { resume = resolve; }),
    } as Parameters<typeof quiesceClaudeSession>[0];
    const lifting = unquiesceClaudeSession(agent);
    await Promise.resolve();
    check("a Claude session cannot be quiesced during unquiesce", quiesceClaudeSession(agent, held).ok === false);
    resume();
    await lifting;
    check("a settled unquiesce lets the next quiesce proceed", quiesceClaudeSession(agent, held).ok === true);
    // A live connector upgrade replaces the worker's bundle and keeps the supervisor's, so the two ends of the fence are two copies of this module.
    const { buildSync } = require("esbuild") as { buildSync(options: Record<string, unknown>): unknown };
    const bundled = (name: string): typeof import("../src/session-gate.js") => {
      const outfile = join(root, `${name}.cjs`);
      buildSync({ entryPoints: [fileURLToPath(new URL("../src/session-gate.ts", import.meta.url))], bundle: true, platform: "node", format: "cjs", target: "node20", logLevel: "error", outfile });
      return require(outfile);
    };
    const supervisor = bundled("supervisor"), upgraded = bundled("upgraded-worker");
    const resumed = supervisor.unquiesceClaudeSession(agent);
    await Promise.resolve();
    const during = upgraded.quiesceClaudeSession(agent, held);
    check("after a live upgrade the new worker refuses to sleep while the supervisor still resumes the agent",
      supervisor.quiesceClaudeSession !== upgraded.quiesceClaudeSession && !during.ok && during.reason === "Claude is resuming its conversation", during);
    resume();
    await resumed;
    check("and it sleeps once that resume has ended", upgraded.quiesceClaudeSession(agent, held).ok === true);
    const obstructed = join(root, "not-a-folder");
    writeFileSync(obstructed, "");
    const unsafe = quiesceClaudeSession(agent, { id: SESSION, transcript: join(obstructed, `${SESSION}.jsonl`) });
    check("a transcript read error does not expose a path or session ID", !unsafe.ok && unsafe.reason === "Claude could not verify its saved conversation file", unsafe);
    console.log("[1] a reopenSession launch resumes the transcript and renders again what Claude does not restore");
    mkdirSync(dirname(transcript), { recursive: true, mode: 0o700 });
    writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId: SESSION, cwd, message: { role: "user", content: "the code word is heron" } })}\n`, { mode: 0o600 });
    const first = outcome({});
    const woken = outcome({ reopenSession: SESSION });
    const args = woken.spec?.args ?? [];
    const firstArgs = first.spec?.args ?? [];
    check("1a the woken launch resumes the transcript file by its absolute path", flagValue(args, "--resume") === transcript, { error: woken.error, args });
    check("1b and does not fork it", !args.includes("--fork-session"), args);
    check("1c the MCP config is rendered again", flagValue(args, "--mcp-config") !== undefined && JSON.parse(flagValue(args, "--mcp-config")!).mcpServers?.cotal !== undefined, args);
    check("1d the plugin dir is rendered again, as on the first launch", flagValue(args, "--plugin-dir") !== undefined && flagValue(args, "--plugin-dir") === flagValue(firstArgs, "--plugin-dir"), { args, firstArgs });
    check("1e the wake channel is rendered again", flagValue(args, "--dangerously-load-development-channels") === "server:cotal", args);
    check("1f the settings are rendered again", flagValue(args, "--settings") !== undefined && flagValue(args, "--settings") === flagValue(firstArgs, "--settings"), { args, firstArgs });
    check("1g the permission mode is rendered again", flagValue(args, "--permission-mode") !== undefined && flagValue(args, "--permission-mode") === flagValue(firstArgs, "--permission-mode"), { args, firstArgs });

    console.log("[2] a reopenSession launch whose transcript is gone refuses by name");
    const gone = outcome({ reopenSession: "0e9d8c7b-6a5f-4e3d-9c2b-1a0f9e8d7c6b" });
    check("2 the launch refuses, naming the session it cannot reopen", gone.spec === undefined && gone.error?.includes("0e9d8c7b-6a5f-4e3d-9c2b-1a0f9e8d7c6b") === true && !/exact-session continuation/.test(gone.error ?? ""), gone);

    console.log("[2b] a continueSession launch after a crash keeps the same conversation, or the same id before any turn");
    const kept = outcome({ continueSession: SESSION });
    const keptArgs = kept.spec?.args ?? [];
    check("2b-1 with a transcript, it resumes that file by path and does not fork", flagValue(keptArgs, "--resume") === transcript && !keptArgs.includes("--fork-session") && !keptArgs.includes("--session-id"), { error: kept.error, args: keptArgs });
    const unborn = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    const early = outcome({ continueSession: unborn });
    const earlyArgs = early.spec?.args ?? [];
    // Nothing proves a missing transcript was never written, so the launch refuses rather than start
    // an empty conversation under the id.
    check("2b-2 with no transcript, it refuses by name rather than start an empty conversation", early.spec === undefined && early.error?.includes(unborn) === true && earlyArgs.length === 0, { error: early.error, args: earlyArgs });
    const foreign = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a";
    writeFileSync(join(dirname(transcript), `${foreign}.jsonl`), `${JSON.stringify({ type: "user", sessionId: foreign, cwd: "/elsewhere", message: { role: "user", content: "x" } })}\n`, { mode: 0o600 });
    const strange = outcome({ continueSession: foreign });
    check("2b-3 a transcript of another folder refuses, naming the session", strange.spec === undefined && strange.error?.includes(foreign) === true, strange);

    console.log("[2d] a validate-only launch makes the same refusals, and a retained fork is held to its copy");
    const preflight = outcome({ continueSession: unborn, validateOnly: true });
    check("2d-1 a validate-only launch refuses a session with no transcript, as the real launch does", preflight.spec === undefined && preflight.error?.includes(unborn) === true, preflight);
    const sound = outcome({ continueSession: SESSION, validateOnly: true });
    check("2d-2 a validate-only launch passes a session the real launch continues", sound.spec !== undefined, sound);
    // A retained fork's record as the connector writes it beside the transcript: bound to the seat,
    // the profile and the file object. The seat binding and the file pin are the stored format.
    const { claudeLocalStore } = await import("../src/saved-session-record.js");
    const profileId = claudeLocalStore(cwd, process.env)!.identity;
    const seat = createHash("sha256").update(JSON.stringify([space, "sleeper", "a".repeat(32), cwd])).digest("hex");
    const filePin = (path: string): string => { const info = lstatSync(path, { bigint: true }); return [info.dev, info.ino, info.birthtimeNs].join(":"); };
    const records = [`cfr1_${"a".repeat(24)}`, `cfr1_${"b".repeat(24)}`].map((ref) => join(dirname(transcript), `.cotal-${ref}.json`));
    writeFileSync(records[0], JSON.stringify({ seat, store: profileId, id: SESSION, pin: filePin(transcript) }), { mode: 0o600 });
    // Another seat's record for the same session id, with a pin no file has.
    writeFileSync(records[1], JSON.stringify({ seat: "0".repeat(64), store: profileId, id: SESSION, pin: "0:0:0" }), { mode: 0o600 });
    const retained = outcome({ continueSession: SESSION, validateOnly: true });
    check("2d-3 a retained fork whose copy is the retained one passes, and another seat's record does not count", retained.spec !== undefined, retained);
    const changed = (o: { spec?: LaunchSpec; error?: string }): boolean => o.spec === undefined && /retained Claude fork.*missing or changed/.test(o.error ?? "");
    // The same bytes in a new file: what a restore or a copy tool leaves behind.
    const original = `${transcript}.retained`;
    renameSync(transcript, original);
    writeFileSync(transcript, readFileSync(original), { mode: 0o600 });
    const replaced = outcome({ continueSession: SESSION, validateOnly: true });
    check("2d-4 a retained fork replaced by an identical copy refuses in a validate-only launch", changed(replaced), replaced);
    const replacedLaunch = outcome({ continueSession: SESSION });
    check("2d-5 and refuses in the launch itself", changed(replacedLaunch), replacedLaunch);
    unlinkSync(transcript);
    const missing = outcome({ reopenSession: SESSION, validateOnly: true });
    check("2d-6 a retained fork that is missing refuses for that reason before anything starts", changed(missing), missing);
    renameSync(original, transcript);
    const back = outcome({ continueSession: SESSION });
    check("2d-7 with the retained copy back, the seat continues it by path", flagValue(back.spec?.args ?? [], "--resume") === transcript, back);
    for (const path of records) unlinkSync(path);

    const { assertClaudeSessionInReach } = await import("../src/saved-session-record.js");
    const said = (folder: string, file: string, env: NodeJS.ProcessEnv = {}): string => {
      try { assertClaudeSessionInReach({ id: SESSION, transcript: file }, folder, { HOME: home, CLAUDE_CONFIG_DIR: profile, ...env }); return "in reach"; } catch (error) { return (error as Error).message; }
    };
    check("2d-8 the conversation of an ordinary folder is in reach, and so is one without a turn yet", said(cwd, transcript) === "in reach" && said(cwd, `${transcript}.none`) === "in reach");
    const named = ["CLAUDE_CODE_PROJECT_DIR_NAME", "CLAUDE_ENV_FILE"].map((name) => said(cwd, transcript, { [name]: "set" }));
    check("2d-9 with either variable set it is not, and the reason names them", named.every((reason) => /CLAUDE_CODE_PROJECT_DIR_NAME or CLAUDE_ENV_FILE is set/.test(reason)), named);
    const elsewhere = said(root, transcript);
    check("2d-10 a file of another folder is not in reach, and the reason names no path", elsewhere === "Claude could not verify its saved conversation file", elsewhere);

    console.log("[2e] a project folder its group can write is judged by the host's rule");
    const project = dirname(transcript);
    const asked: number[] = [];
    const rule = (answer?: string): LaunchOpts["folderWriterGap"] => (fd) => { asked.push(fstatSync(fd).ino); return answer; };
    const owned = outcome({ reopenSession: SESSION, folderWriterGap: rule("never asked") });
    check("2e-1 a folder only its owner can write needs no rule", owned.spec !== undefined && asked.length === 0, { owned, asked });
    chmodSync(project, 0o775);
    const unruled = outcome({ reopenSession: SESSION });
    check("2e-2 without a rule, a group-writable folder is refused by path", unruled.spec === undefined && unruled.error?.includes(`run \`chmod g-w ${project}\` and try again: the project folder is writable by its group, and only this user may write it`) === true, unruled);
    const accepted = outcome({ reopenSession: SESSION, folderWriterGap: rule() });
    check("2e-3 with a rule that accepts it at each opening of the folder, the seat reopens the transcript", flagValue(accepted.spec?.args ?? [], "--resume") === transcript && asked.length === 2 && asked.every((ino) => ino === lstatSync(project).ino), { accepted, asked });
    const refusedByRule = outcome({ reopenSession: SESSION, folderWriterGap: rule("is group-writable and its group has other members") });
    check("2e-4 a rule that refuses it is quoted in the refusal", refusedByRule.spec === undefined && refusedByRule.error?.includes("the project folder is group-writable and its group has other members") === true, refusedByRule);
    chmodSync(project, 0o777);
    const world = outcome({ reopenSession: SESSION, folderWriterGap: rule() });
    check("2e-5 a folder every account can write is refused whatever the rule says", world.spec === undefined && world.error?.includes("the project folder is writable by every local account") === true && asked.length === 3, { world, asked });
    chmodSync(project, 0o300);
    let listable = true;
    try { readdirSync(project); } catch { listable = false; }
    const unlisted = outcome({ reopenSession: SESSION });
    check("2e-6 a folder this account can search but not list still reopens an ordinary session", !listable && flagValue(unlisted.spec?.args ?? [], "--resume") === transcript, unlisted);
    chmodSync(project, 0o330);
    const unopened = outcome({ reopenSession: SESSION, folderWriterGap: () => undefined });
    check("2e-6b the same folder is refused with a reason once its group can write it", unopened.spec === undefined && unopened.error?.includes("the project folder is writable by its group and cannot be opened to check who else can write it") === true, unopened);
    chmodSync(project, 0o775);
    const unread: LaunchOpts["folderWriterGap"] = () => { throw new Error("is group-writable and its evidence could not be read"); };
    const unreadLaunch = outcome({ reopenSession: SESSION, folderWriterGap: unread });
    check("2e-7 a rule that could not read its evidence refuses the launch with that reason", unreadLaunch.spec === undefined && unreadLaunch.error?.includes("the project folder is group-writable and its evidence could not be read") === true, unreadLaunch);

    const wordless = [new Error(""), "no evidence", undefined].map((thrown) => outcome({ reopenSession: SESSION, folderWriterGap: () => { throw thrown; } }));
    check("2e-8 a rule that throws without a reason refuses the launch too", wordless.every(({ spec, error }) => spec === undefined && error?.includes("the project folder could not be checked for other writers") === true), wordless);
    let moved = false;
    const swapped = outcome({ reopenSession: SESSION, folderWriterGap: () => {
      if (!moved) { renameSync(project, `${project}.kept`); symlinkSync(`${project}.kept`, project); moved = true; }
      return undefined;
    } });
    unlinkSync(project);
    renameSync(`${project}.kept`, project);
    check("2e-9 a link put in the folder's place after its first check refuses the launch", moved && swapped.spec === undefined && swapped.error?.includes("could not read the retained fork records of this folder") === true, swapped);

    console.log("[2f] the Manager's real rule on each path that trusts the folder");
    const { openFolderWriterGap } = await import("../../../packages/workspace/src/protected-records.js");
    const { reopenClaudePickerFork } = await import("../src/retained-picker-fork.js");
    const version = join(root, "claude-version");
    writeFileSync(version, "#!/bin/sh\necho 0.0.0\n", { mode: 0o700 });
    const picked = `cfr1_${"c".repeat(24)}`, pickedRecord = join(project, `.cotal-${picked}.json`);
    writeFileSync(pickedRecord, JSON.stringify({ seat, store: profileId, id: SESSION, pin: filePin(transcript) }), { mode: 0o600 });
    const listing = async (folderWriterGap = openFolderWriterGap) => {
      const listed = await claudeConnector.sessions!.list({ cwd, resolvedBinaries: { claude: version }, folderWriterGap });
      return listed.supported ? "a listing" : listed.reason;
    };
    const unreadList = await listing(unread).then((reason) => `answered: ${reason}`, (e: Error) => `rejected: ${e.message}`);
    check("2f a list whose rule could not read its evidence rejects with that reason and does not say that there is no store", unreadList === "rejected: is group-writable and its evidence could not be read", unreadList);
    renameSync(project, `${project}.kept`);
    symlinkSync(`${project}.kept`, project);
    const linked = await listing();
    unlinkSync(project);
    writeFileSync(project, "");
    const filed = await listing();
    unlinkSync(project);
    renameSync(`${project}.kept`, project);
    check("2f-0 a link or a file in the folder's place ends the list with a reason", [linked, filed].every((reason) => reason.endsWith("and the store is not a folder")), { linked, filed });
    chmodSync(project, 0o700);
    const qualified = (name: string, first = "", version = "2.1.332 (Claude Code)") => {
      const claude = join(root, name);
      writeFileSync(claude, `#!/bin/sh\n${first}echo "${version}"\n`, { mode: 0o700 });
      return claudeConnector.sessions!.list({ cwd, resolvedBinaries: { claude }, folderWriterGap: openFolderWriterGap }).then((listed) => listed.supported ? listed.sessions.map((s) => s.id) : { unsupported: listed.reason }, (e: Error) => e.message);
    };
    const undisturbed = await qualified("claude-qualified");
    const replacedFolder = await qualified("claude-replacing", `mv "${project}" "${project}.kept" && mkdir -m 700 "${project}"\n`);
    rmSync(project, { recursive: true });
    renameSync(`${project}.kept`, project);
    check("2f-0b a project folder replaced after its check ends the list, and the same list without that is answered", JSON.stringify(undisturbed) === JSON.stringify([SESSION]) && replacedFolder === "Claude Code did not provide a usable saved-session listing", { undisturbed, replacedFolder });
    const later = await Promise.all(["2.1.358", "2.2.0", "3.0.0"].map((v) => qualified(`claude-${v}`, "", `${v} (Claude Code)`)));
    check("2f-0c with a later Claude Code release the same store lists the same conversation", later.every((answer) => JSON.stringify(answer) === JSON.stringify([SESSION])), later);
    const older = await Promise.all(["2.1.331 (Claude Code)", "2.1.358-rc.1 (Claude Code)", "2.1.358", "another program 9.9.9"].map((v, i) => qualified(`claude-old-${i}`, "", v)));
    const notClaude = "the program did not report a Claude Code release";
    check("2f-0d an older release, a prerelease and a program that does not say it is Claude Code are answered as unsupported, with that reason",
      JSON.stringify(older) === JSON.stringify(["Claude Code 2.1.331 is older than 2.1.332", "Claude Code reported version 2.1.358-rc.1, which is not an exact release", notClaude, notClaude]
        .map((why) => ({ unsupported: `Saved sessions need Claude Code 2.1.332 or later: ${why}` }))), older);
    // Why each path refuses the folder as it is now; an empty reason is a path that took it. For the list
    // that is its folder check alone: it reads the folder first and ends at the version this stand-in reports.
    const judge = async (): Promise<{ reopen: string; fork: string; list: string }> => {
      const base = { space, name: "sleeper", lifecycleUid: "a".repeat(32), cwd, folderWriterGap: openFolderWriterGap } as LaunchOpts;
      let fork = "";
      try { if (reopenClaudePickerFork({ ...base, resume: picked }, process.env) !== transcript) fork = "another path"; } catch (e) { fork = (e as Error).message; }
      const list = await listing().catch((e: Error) => e.message);
      return { reopen: outcome({ reopenSession: SESSION, folderWriterGap: openFolderWriterGap }).error ?? "", fork, list: /^Saved sessions need Claude Code/.test(list) ? "" : list };
    };
    const refusedFor = (r: { reopen: string; fork: string; list: string }, why: string) => [r.reopen, r.fork, r.list].every((reason) => reason.includes(why));
    chmodSync(project, 0o775);
    // A host whose accounts can't be listed: only the folders above can decide.
    const blind = join(root, "no-accounts"), searched = process.env.PATH;
    mkdirSync(blind, { mode: 0o700 });
    writeFileSync(join(blind, "getent"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    process.env.PATH = `${blind}:${searched}`;
    const above = [dirname(project), profile, root, dirname(root)];
    const shut = await judge();
    check("2f-0e below a folder that nobody else may search, all three take a folder its group can write", above.some((dir) => (lstatSync(dir).mode & 0o011) === 0) && shut.reopen === "" && shut.fork === "" && shut.list === "", shut);
    for (const dir of above) chmodSync(dir, 0o755);
    const reachable = await judge();
    process.env.PATH = searched;
    const step = `run \`chmod g-w ${project}\` and try again: the project folder is group-writable`;
    check("2f-0f once other accounts may search every folder above it, all three refuse it, and the reopen names the command before the reason", refusedFor(reachable, "the private-group proof is unavailable") && reachable.reopen.includes(step), reachable);
    // Read apart from the rule under test, so a rule that refuses everything fails here.
    const rowsOf = (file: string) => readFileSync(file, "utf8").split("\n").map((line) => line.split(":"));
    const accounts = rowsOf("/etc/passwd"), me = accounts.find((row) => row[2] === String(process.getuid!()));
    const sources = readFileSync("/etc/nsswitch.conf", "utf8").split("\n").filter((line) => /^\s*(passwd|group)\s*:/.test(line)).flatMap((line) => line.replace(/#.*$/, "").split(":")[1]!.trim().split(/\s+/));
    const python = spawnSync("python3", ["-I", "-c", ""]).status === 0;
    const privateGroup = me !== undefined && sources.length > 0 && sources.every((source) => source === "files" || source === "systemd") &&
      accounts.filter((row) => row[3] === me[3]).length === 1 && rowsOf("/etc/group").some((row) => row[2] === me[3] && (row[3] === "" || row[3] === me[0]));
    if (!privateGroup || !python) console.log(`  - 2f-1 to 2f-5 not run: ${privateGroup ? "python3 is missing, which writes their access list" : "this account has no private group in the local files"}`);
    else {
      const own = await judge();
      check("2f-1 the account's own private group may write the folder: the reopen and the retained fork take it, and the list passes its folder check", own.reopen === "" && own.fork === "" && own.list === "", own);
      const acl = (code: string) => execFileSync("python3", ["-I", "-c", `import os,struct,sys; u=0xffffffff; ${code}`, project]);
      acl("os.setxattr(sys.argv[1], 'system.posix_acl_access', struct.pack('<I', 2) + b''.join(struct.pack('<HHI', *e) for e in [(1,7,u),(2,7,65534),(4,7,u),(16,7,u),(32,5,u)]))");
      const listedAcl = await judge();
      check("2f-2 an access list that lets another account write refuses all three", refusedFor(listedAcl, "has an extended ACL"), listedAcl);
      acl("os.removexattr(sys.argv[1], 'system.posix_acl_access')");
      chmodSync(project, 0o775);
      const other = process.getgroups!().find((gid) => gid !== process.getgid!());
      if (other === undefined) console.log("  - 2f-3 not run: this account has one group");
      else {
        chownSync(project, -1, other);
        const shared = await judge();
        check("2f-3 another group of this account refuses all three", refusedFor(shared, "its group is not your primary group"), shared);
        chownSync(project, -1, process.getgid!());
        chmodSync(project, 0o775);
      }
      const tools = join(root, "tools"), path = process.env.PATH;
      const getent = execFileSync("sh", ["-c", "command -v getent"], { encoding: "utf8" }).trim();
      mkdirSync(tools, { mode: 0o700 });
      writeFileSync(join(tools, "getent"), `#!/bin/sh\n[ "$1" = group ] && { echo "mine:x:$2:visitor"; exit 0; }\nexec ${getent} "$@"\n`, { mode: 0o700 });
      process.env.PATH = `${tools}:${path}`;
      const joined = await judge();
      process.env.PATH = path;
      check("2f-4 a member the group gained since the last check refuses all three", refusedFor(joined, "its group has other members"), joined);
      const left = await judge();
      check("2f-5 and once that member is gone, the next check accepts all three", left.reopen === "" && left.fork === "" && left.list === "", left);
    }
    unlinkSync(pickedRecord);
    chmodSync(project, 0o700);
    for (const dir of above) chmodSync(dir, 0o700);

    console.log("[2c] a first launch pins its session id, and names it before Claude starts");
    const managedRoot = join(root, "workspace");
    mkdirSync(managedRoot, { mode: 0o700 });
    const pinned = outcome({ workspaceRoot: managedRoot });
    const pinnedId = flagValue(pinned.spec?.args ?? [], "--session-id");
    const statePath = pinned.spec?.env?.COTAL_CLAUDE_SESSION_STATE;
    let pinnedState: { version?: number; sessionId?: string; status?: string } = {};
    try { pinnedState = statePath ? JSON.parse(readFileSync(statePath, "utf8")) : {}; } catch { /* checked below */ }
    check("2c-1 a first launch passes --session-id with a Claude session id", typeof pinnedId === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(pinnedId), { error: pinned.error, args: pinned.spec?.args });
    check("2c-2 the session-state file names that id as running before the program starts",
      pinnedState.version === 1 && pinnedState.sessionId === pinnedId && pinnedState.status === "running", { statePath, pinnedState });
    const again = outcome({ workspaceRoot: managedRoot });
    check("2c-3 each first launch pins a new id", flagValue(again.spec?.args ?? [], "--session-id") !== pinnedId, again.spec?.args);
    const forked = outcome({ workspaceRoot: managedRoot, resume: SESSION });
    const forkedArgs = forked.spec?.args ?? [];
    check("2c-4 a fork pins the new session's id beside --fork-session", flagValue(forkedArgs, "--session-id") !== undefined && forkedArgs.includes("--fork-session") && flagValue(forkedArgs, "--session-id") !== SESSION, { error: forked.error, args: forkedArgs });
    const stateOf = (spec: LaunchSpec | undefined): { sessionId?: string } => {
      const path = spec?.env?.COTAL_CLAUDE_SESSION_STATE;
      try { return path ? JSON.parse(readFileSync(path, "utf8")) as { sessionId?: string } : {}; } catch { return {}; }
    };
    const chosen = outcome({ workspaceRoot: managedRoot, launchOptions: { resume: SESSION } });
    check("2c-5 an operator resume by id keeps that id, names it before start, and adds no --session-id",
      stateOf(chosen.spec).sessionId === SESSION && !(chosen.spec?.args ?? []).includes("--session-id"), { error: chosen.error, args: chosen.spec?.args, state: stateOf(chosen.spec) });
    const picker = outcome({ workspaceRoot: managedRoot, launchOptions: { resume: "" } });
    check("2c-6 the session picker names no session before start and adds no --session-id",
      picker.spec !== undefined && stateOf(picker.spec).sessionId === undefined && !(picker.spec.args).includes("--session-id"), { error: picker.error, args: picker.spec?.args });
    const latest = outcome({ workspaceRoot: managedRoot, launchOptions: { continue: "" } });
    check("2c-7 a bare continue names no session before start and adds no --session-id",
      latest.spec !== undefined && stateOf(latest.spec).sessionId === undefined && !(latest.spec.args).includes("--session-id"), { error: latest.error, args: latest.spec?.args });

    console.log("[3] quiesce answers the session and its transcript, and refuses during a turn");
    await setupSpaceStreams({ servers, space });
    await peer.start();
    const control = join(shortTmp, "control.sock"), token = randomBytes(32).toString("hex");
    const sessionState = join(root, "session-state.json");
    const input = new PassThrough(), output = new PassThrough();
    output.resume(); input.on("error", () => {}); output.on("error", () => {});
    process.chdir(cwd); // Claude Code starts the connector in the agent's folder.
    const { serveClaudeSession } = require("@cotal-ai/connector-claude-code/mcp") as { serveClaudeSession(opts: ClaudeSessionOptions): Promise<ClaudeSession> };
    session = await serveClaudeSession({
      env: {
        HOME: home, CLAUDE_CONFIG_DIR: profile, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, COTAL_NAME: "sleeper", COTAL_SPACE: space,
        COTAL_SERVERS: servers, COTAL_WORKSPACE_ROOT: root, COTAL_CONTROL_SOCKET: control, COTAL_CONTROL_KEY: token,
        COTAL_CONTROL_VERSION: "1", COTAL_CHANNEL: "0", COTAL_CLAUDE_SESSION_STATE: sessionState,
      },
      input, output, claudePid: process.pid,
    });
    const call = async (frame: Record<string, unknown>) =>
      JSON.parse(await controlCall({ path: control, token, version: CONTROL_PROTOCOL_VERSION }, frame, { timeoutMs: 13_000, maxReplyBytes: 1 << 20 })) as Record<string, unknown>;
    const hook = (event: Record<string, unknown>) => call({ event: { session_id: SESSION, transcript_path: transcript, cwd, ...event } });
    // The launch wrote the pinned id before Claude started. The seat still names no session until a
    // SessionStart hook reports one: a file is not an observation of the host.
    writeFileSync(sessionState, `${JSON.stringify({ version: 1, sessionId: SESSION, status: "running" })}\n`, { mode: 0o600 });
    const beforeStart = await call({ op: "session" });
    check("3d before SessionStart, the seat names no session", beforeStart.ok === false, beforeStart);
    const told = await hook({ hook_event_name: "SessionStart", source: "resume", cotal_returned: true });
    const ready3 = await call({ op: "session" });
    check("3u a connector told the session after it came back can sleep", ready3.ok === true && ready3.sessionId === SESSION && (ready3.sleep as { ok?: boolean } | undefined)?.ok === true, ready3);
    const opened = await hook({ hook_event_name: "SessionStart", source: "startup" });
    check("3v and that event is answered empty, where a session's own start hands out the opening context",
      JSON.stringify(told) === "{}" && JSON.stringify(opened).includes("additionalContext"), { told, opened: JSON.stringify(opened).slice(0, 200) });
    {
      const started = await call({ op: "session" });
      const NEXT = "0b9d8c7e-1a2b-4c3d-9e8f-7a6b5c4d3e2f", next = { session_id: NEXT, transcript_path: join(dirname(transcript), `${NEXT}.jsonl`) };
      await hook({ hook_event_name: "UserPromptSubmit", prompt: "from a conversation no start named", ...next });
      const moved = await call({ op: "session" });
      await hook({ hook_event_name: "Stop" });
      const back = await call({ op: "session" });
      await hook({ hook_event_name: "PostToolUse", agent_id: "helper", ...next });
      const helped = await call({ op: "session" });
      await hook({ hook_event_name: "SessionEnd", reason: "clear" });
      const between = await call({ op: "session" });
      await hook({ hook_event_name: "SessionStart", source: "clear", ...next });
      const cleared = await call({ op: "session" });
      await hook({ hook_event_name: "SessionEnd", reason: "resume", ...next });
      await hook({ hook_event_name: "SessionStart", source: "resume" });
      const resumed = await call({ op: "session" });
      const confirmed = (reply: Record<string, unknown>): unknown => reply.confirmed === true ? reply.sessionId : undefined;
      check("3p the seat confirms the session its last main event named, and none between two sessions or when an event names another",
        confirmed(started) === SESSION && moved.sessionId === SESSION && confirmed(moved) === undefined && confirmed(back) === SESSION && confirmed(helped) === SESSION &&
        confirmed(between) === undefined && confirmed(cleared) === NEXT && confirmed(resumed) === SESSION, { started, moved, back, helped, between, cleared, resumed });
    }
    const check3 = async () => (await call({ op: "session" })).sleep as Record<string, unknown> | undefined;
    // The transcript file stands from the cells above. A path with no file is what Claude names before the first turn.
    const before = { session_id: UNUSED, transcript_path: transcript.replace(SESSION, UNUSED) };
    const resumedEmpty = async (source: string) => { await hook({ hook_event_name: "SessionStart", source, ...before }); return check3(); };
    const reopened = await resumedEmpty("resume");
    check("3q a reopened session without its file is not called unused", reopened?.ok === true && reopened.sessionId === UNUSED && !("unused" in reopened) && !("sessionFile" in reopened), reopened);
    await hook({ hook_event_name: "SessionStart", source: "startup" });
    const cleared = await resumedEmpty("clear");
    check("3r a session that began empty is called unused until its first turn", cleared?.ok === true && cleared.sessionId === UNUSED && cleared.unused === true, cleared);
    await hook({ hook_event_name: "UserPromptSubmit", prompt: "first", ...before });
    await hook({ hook_event_name: "Stop", ...before });
    const had = await check3();
    check("3s and not after it, also when its file is missing", had?.ok === true && had.sessionId === UNUSED && !("unused" in had) && !("sessionFile" in had), had);
    await hook({ hook_event_name: "SessionStart", source: "startup" });
    const withFile = await check3();
    check("3t a session whose file stands names the file", withFile?.ok === true && withFile.sessionFile === transcript && !("unused" in withFile), withFile);
    await hook({ hook_event_name: "UserPromptSubmit", prompt: "work" });
    const busy = await call({ op: "quiesce" });
    // Without a handler the control server refuses every quiesce as unsupported; this cell needs the turn's own reason.
    check("3a quiesce during a turn refuses for the turn, not as unsupported", busy.ok === false && typeof busy.reason === "string" && !/not supported/.test(busy.reason), busy);
    const inTurn = await check3();
    check("3e the session reply says during a turn what quiesce says", inTurn?.ok === false && inTurn.reason === busy.reason, { inTurn, busy });
    await hook({ hook_event_name: "Stop" });
    const unsaid = await check3();
    check("3f a turn end that reports no work outside a turn leaves it unknown", unsaid?.ok === true && unsaid.background === "unknown" &&
      unsaid.sessionId === SESSION && unsaid.sessionFile === transcript, unsaid);
    const task = { id: "b1", type: "shell", status: "running", description: "PRIVATE", command: "PRIVATE" }, cron = { id: "c1", schedule: "0 9 * * *", recurring: false, prompt: "PRIVATE" };
    for (const [cell, work, reason] of [
      ["3g a running background command", { background_tasks: [task], session_crons: [] }, "a background command is running"],
      ["3h another background task", { background_tasks: [{ ...task, type: "subagent" }], session_crons: [] }, "a background task is running"],
      ["3i a wake-up that fires once", { background_tasks: [], session_crons: [cron] }, "a wake-up is scheduled"],
    ] as const) {
      await hook({ hook_event_name: "Stop", ...work });
      const checked = await check3(), asked = await call({ op: "quiesce" });
      if (asked.ok) await call({ op: "unquiesce" });
      check(`${cell} refuses the quiesce, and the session reply says the same`, asked.ok === false && asked.reason === reason && checked?.ok === false && checked.reason === reason, { asked, checked });
    }
    await hook({ hook_event_name: "Stop", background_tasks: [], session_crons: [{ ...cron, recurring: true }] });
    const repeats = await check3();
    check("3j a repeating wake-up holds sleep while Claude Code's version is not known", repeats?.ok === false && repeats.reason === "a repeating wake-up is scheduled", repeats);
    const reader = createConnection(commandSocketPath(process.pid));
    reader.on("error", () => {});
    reader.write(`${JSON.stringify({ op: "hello", mod: CONNECTOR_VERSION, claude: "2.1.330" })}\n`);
    const ready = await Promise.race([once(reader, "data").then(([data]) => String(data)), wait(5_000)]);
    const returns = await check3();
    check("3m on a version that brings it back it does not count", ready?.includes('{"op":"ready"}\n') === true && returns?.ok === true && returns.background === "none", { ready, returns });
    reader.destroy();
    await hook({ hook_event_name: "Stop", background_tasks: [], session_crons: [{ ...cron, recurring: true }, cron] });
    const mixed = await check3();
    check("3n a wake-up that fires once counts beside a repeating one", mixed?.ok === false && mixed.reason === "a wake-up is scheduled", mixed);
    await hook({ hook_event_name: "Stop", background_tasks: [], session_crons: [] });
    const free = await check3();
    check("3o a turn end that reports an empty list says so", free?.ok === true && free.background === "none", free);
    await hook({ hook_event_name: "SubagentStop", agent_id: "a1", background_tasks: [task], session_crons: [] });
    await hook({ hook_event_name: "Stop", agent_id: "a1", background_tasks: [task], session_crons: [] });
    const nested = await check3();
    check("3k only the main session's turn end counts", nested?.ok === true && nested.background === "none", nested);
    await hook({ hook_event_name: "StopFailure", error: "server_error" });
    const failed = await check3();
    check("3l after a turn that ended in an error it is unknown", failed?.ok === true && failed.background === "unknown", failed);
    const idle = await call({ op: "quiesce" });
    let recorded: { sessionId?: string } = {};
    try { recorded = JSON.parse(readFileSync(sessionState, "utf8")); } catch { /* checked below */ }
    check("3b quiesce on an idle seat answers this session and its transcript file", idle.ok === true && idle.sessionId === SESSION && idle.sessionFile === transcript, idle);
    check("3c the session-state file records the same session", recorded.sessionId === SESSION, recorded);

    console.log("[4] unquiesce lifts the gate, and a message relayed meanwhile reaches the next turn");
    const roster = () => peer.getRoster().find((p) => p.card.name === "sleeper" && p.status !== "offline");
    for (const end = Date.now() + 10_000; Date.now() < end && !roster(); await wait(25));
    const target = roster()?.card.id;
    if (target) await peer.unicast(target, "sent while you slept");
    await wait(500);
    const whileAsleep = JSON.stringify(await hook({ hook_event_name: "UserPromptSubmit", prompt: "during" }));
    await hook({ hook_event_name: "Stop" });
    check("4a a message relayed while quiesced is held, not surfaced", target !== undefined && !whileAsleep.includes("sent while you slept"), { target, whileAsleep: whileAsleep.slice(0, 400) });
    const lifted = await call({ op: "unquiesce" });
    check("4b unquiesce answers ok", lifted.ok === true, lifted);
    let surfaced = "";
    for (const end = Date.now() + 10_000; Date.now() < end && !surfaced.includes("sent while you slept"); await wait(100)) {
      const reply = await hook({ hook_event_name: "UserPromptSubmit", prompt: "next" });
      surfaced = JSON.stringify(reply);
      await hook({ hook_event_name: "Stop" });
    }
    check("4c the message relayed while quiesced reaches the next turn after unquiesce", surfaced.includes("sent while you slept"), { target, surfaced: surfaced.slice(0, 400) });

    console.log("[5] the connector declares that its seats can sleep");
    check("5 supportsSleep, supportsSessionReopen and supportsSessionContinuation are declared",
      claudeConnector.supportsSleep === true && claudeConnector.supportsSessionReopen === true && claudeConnector.supportsSessionContinuation === true,
      { sleep: claudeConnector.supportsSleep, reopen: claudeConnector.supportsSessionReopen, continuation: claudeConnector.supportsSessionContinuation });
  } catch (e) {
    check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
  } finally {
    await session?.close().catch(() => {});
    await peer.stop().catch(() => {});
    try {
      for (const spec of specs) {
        discardLaunchArtifacts(spec.artifacts);
        if (spec.env?.COTAL_LAUNCH_MATERIAL) discardLaunchMaterial(spec.env.COTAL_LAUNCH_MATERIAL);
      }
    } catch (e) {
      check(`launch cleanup threw: ${(e as Error).message}`, false);
    }
    finish();
  }
}

async function main(): Promise<void> {
  // The folders above the project decide too, so a private TMPDIR of the runner must not be one of them.
  const base = process.platform === "linux" ? "/tmp" : tmpdir();
  if (process.platform !== "win32") {
    // 10 bytes for `/cs-XXXXXX` plus 42 bytes for `/cotal-ctl-<22>/ctl.sock`.
    const limit = (process.platform === "darwin" ? 104 : 108) - 52;
    const baseBytes = Buffer.byteLength(base);
    if (baseBytes > limit) {
      const { check, finish } = createSuite();
      check(`temp base fits control socket budget (limit ${limit} bytes, got ${baseBytes} bytes)`, false);
      finish();
      return;
    }
  }
  const root = mkdtempSync(join(base, SMOKE_BROKER_TOKEN));
  const shortTmp = mkdtempSync(join(base, "cs-"));
  chmodSync(shortTmp, 0o700);
  const releaseShortTmp = teardownPathOnSignal(shortTmp);
  const port = await freePort(), servers = `nats://127.0.0.1:${port}`;
  const brokerHome = join(root, "broker-home"); mkdirSync(brokerHome, { mode: 0o700 });
  const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, "js")], {
    stdio: "ignore", env: { HOME: brokerHome, PATH: process.env.PATH, LANG: "C.UTF-8" },
  });
  const release = teardownOnSignal(broker, root);
  try {
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    const work = join(root, "work"); mkdirSync(work, { mode: 0o700 });
    // The cells run in a child whose HOME, config and Cotal home are all private to this run.
    const code = await new Promise<number | null>((resolve, reject) => {
      const cells = spawn(process.execPath, ["--import", pathToFileURL(require.resolve("tsx")).href, fileURLToPath(import.meta.url)], {
        cwd: work,
        env: {
          HOME: join(root, "home"), PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`, LANG: "C.UTF-8",
          TMPDIR: shortTmp, CLAUDE_SLEEP_CASE: "1", CLAUDE_SLEEP_SERVER: servers,
          ...(process.env.SMOKE_BROKER_SCOPE ? { SMOKE_BROKER_SCOPE: process.env.SMOKE_BROKER_SCOPE } : {}),
        },
        stdio: ["ignore", "inherit", "inherit"], timeout: 120_000,
      });
      const releaseChild = teardownOnSignal(cells, work);
      cells.once("error", reject);
      cells.once("close", (exit) => { releaseChild(); resolve(exit); });
    });
    assert.equal(code, 0, "the sleep continuation cells failed");
  } finally {
    await killAndAwaitExit(broker);
    rmSync(root, { recursive: true, force: true });
    release();
    rmSync(shortTmp, { recursive: true, force: true });
    releaseShortTmp();
  }
}

(process.env.CLAUDE_SLEEP_CASE ? child() : main()).catch((error) => { console.error(error); process.exitCode = 1; });
