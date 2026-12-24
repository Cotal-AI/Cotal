/**
 * `cotal service` with no space to resolve is refused with a remedy that names a flag the command
 * accepts. It used to say "or pass `--server`", which `service` refuses as an unknown option, and
 * its JSON message carried the text renderer's "✗ " mark with no separate remedy.
 *
 * `service add --file` for another space, under the name of a service the selected space already
 * has, is refused for naming the other space. It used to be refused as "already exists", with a next
 * step that removed the selected space's service.
 *
 * `service add --file` of a broker definition whose server is no broker address is refused, quoting
 * it, before anything is saved. It used to be saved, and only its start refused.
 *
 * `service add --preset broker` in a prepared, unstarted space saves into that space. The preset's own
 * `--server` and `--root` used to select the target, so it went to "main", or with `--space` it was
 * refused as not started.
 *
 * `help service remove` lists `--instance`, which `remove` takes. It used to leave it out.
 *
 * Driven through the built binary in a sandboxed COTAL_HOME, from a folder that is not a project and
 * from two prepared projects. No broker is started.
 *
 * `service logs` on a log this account cannot read is refused PERMISSION_DENIED with a chmod step,
 * and `--follow` ends with that refusal as its error record.
 * A saved service with no recorded instance instead points to a read-only status command.
 * An explicit instance miss in `status` or `logs` identifies the target and points to inventory.
 *
 * Run: pnpm smoke:service-target-hint
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { canonicalLocalProcessPath, MANAGER_PIDFILE } from "@cotal-ai/workspace";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "cotal-service-hint-"));
// A service refuses a program that other accounts can write, which is what a hosted runner's own Node is.
const bin = join(realpathSync(home), "bin"), node = join(bin, "node");
mkdirSync(bin);
copyFileSync(process.execPath, node);
chmodSync(node, 0o700);
const neutral = join(home, "neutral");
mkdirSync(neutral);
mkdirSync(join(home, ".cotal"), { mode: 0o700 });
process.on("exit", (code) => { if (code === 0) rmSync(home, { recursive: true, force: true }); });

const HOST_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "FORCE_COLOR" && k !== "NO_COLOR"));
// pnpm can prepend a relative bin directory, which service add refuses for bare executable names.
const path = [bin, ...(process.env.PATH ?? "").split(delimiter)].filter(isAbsolute).join(delimiter);
const env = { ...HOST_ENV, PATH: path, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1" };
const run = (args: string[], cwd = neutral) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: "utf8", timeout: 120_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
const shown = (r: ReturnType<typeof run>) => ({ status: r.status, stdout: r.stdout.slice(0, 900), stderr: r.stderr.slice(0, 600) });

const json = run(["service", "--json"]);
let envelope: { outcome?: string; error?: { code?: string; message?: string; remedy?: string } } | undefined;
try { envelope = JSON.parse(json.stdout) as typeof envelope; } catch { envelope = undefined; }
check("service --json with no space is one TARGET_NOT_FOUND refusal, exit 2", json.status === 2 && envelope?.outcome === "refused" && envelope.error?.code === "TARGET_NOT_FOUND", shown(json));
check("its message carries no text-renderer mark", typeof envelope?.error?.message === "string" && !envelope.error.message.includes("✗"), envelope?.error);
check("its remedy is reported apart from the message", typeof envelope?.error?.remedy === "string" && !envelope.error.message?.includes(envelope.error.remedy), envelope?.error);
check("the remedy names --space, a flag service accepts", /--space/.test(envelope?.error?.remedy ?? ""), envelope?.error);
check("the remedy does not name --server, which service refuses", !/--server/.test(json.stdout), envelope?.error);

const text = run(["service"]);
check("the text refusal names --space and not --server", text.status === 2 && /--space/.test(text.stderr) && !/--server/.test(text.stderr), shown(text));
check("the text refusal carries one mark, not two", !/✗\s*✗/.test(text.stderr), shown(text));

const refused = run(["service", "--server", "nats://127.0.0.1:4222"]);
check("control: service does refuse --server as an unknown option", refused.status === 1 && /Unknown option '--server'/.test(refused.stderr), shown(refused));

// remove takes --instance to forget one stopped instance record; its help did not list it.
const removeHelp = run(["help", "service", "remove"]);
check("help service remove lists --instance <full-id> in its usage and options",
  removeHelp.status === 0 && /cotal service remove <name> \[--instance <full-id>\] \[--yes\]/.test(removeHelp.stdout) && /^ +--instance <full-id> +select one full owned service instance ID/m.test(removeHelp.stdout), shown(removeHelp));

// Space a holds a service tick and is selected; a definition file for space b uses the same name.
{
  const definition = (space: string, cwd: string) => {
    const path = join(home, `${space}.json`);
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, space, launch: { type: "process", executable: node, args: ["--version"], cwd }, readiness: { type: "process", timeoutMs: 5000 } }));
    return path;
  };
  const [a, b] = [join(home, "a"), join(home, "b")];
  for (const dir of [a, b]) mkdirSync(dir);
  const [forA, forB] = [definition("sa", a), definition("sb", b)];
  check("rig: prepare sa", run(["space", "create", "sa"], a).status === 0);
  const added = run(["service", "add", "tick", "--file", forA, "--plain"], a);
  check("add retains the implicit space on the saved service's inspection and start commands", added.status === 0 &&
    added.stdout.includes("svc show tick --space sa") && added.stdout.includes("svc start tick --space sa"), shown(added));
  check("rig: prepare sb and select sa", run(["space", "create", "sb"], b).status === 0 && run(["use", "sa"], b).status === 0);
  const pidfile = canonicalLocalProcessPath(MANAGER_PIDFILE, { root: b, space: "sb" });
  const badRecords: [string, string][] = [["", "is empty"], ["private-record-marker", "valid PID"]];
  if (process.platform === "linux") badRecords.push([String(process.pid), "not the Manager"]);
  for (const [content, reason] of badRecords) {
    writeFileSync(pidfile, content, { flag: "wx", mode: 0o600 });
    for (const mode of ["status", "start"]) {
      const response = run(["manager", mode, "--space", "sb", "--json"], a);
      const receipt = JSON.parse(response.stdout);
      check(`manager ${mode} refuses an unattributed PID record (${reason})`,
        response.status === 2 && receipt.outcome === "refused" && receipt.error?.code === "LIFECYCLE_BLOCKED" && receipt.error.message.includes(reason) &&
        receipt.target?.space === "sb" && receipt.result === null && !response.stdout.includes("private-record-marker") && readFileSync(pidfile, "utf8") === content);
    }
    rmSync(pidfile);
  }
  // From a folder that is no space's project, where the selection applies; in b, b's own space is the
  // target, and the file names it.
  const other = run(["service", "add", "tick", "--file", forB, "--json"]);
  let refusal: { error?: { code?: string; message?: string; remedy?: string } } | undefined;
  try { refusal = JSON.parse(other.stdout) as typeof refusal; } catch { refusal = undefined; }
  check("add --file for sb under sa's service name names both spaces, SCHEMA_INVALID exit 1",
    other.status === 1 && refusal?.error?.code === "SCHEMA_INVALID" && refusal.error.message === 'service definition: the definition names space "sb", and the selected space is "sa"' && refusal.error.remedy === undefined, shown(other));
  const list = run(["service", "--space", "sa", "--json"], b);
  check("sa keeps its service tick", list.status === 0 && list.stdout.includes('"name":"tick"'), shown(list));
  const extraName = run(["service", "list", "tick", "--space", "sa", "--json"], b);
  const error = JSON.parse(extraName.stdout).error;
  const retry = /^cotal (service list --space sa --json)$/.exec(error?.remedy ?? "");
  const inventory = retry && run(retry[1]!.split(" "), b);
  check("list with a definition name keeps the explicit space and JSON output in its inventory retry",
    extraName.status === 1 && error?.code === "USAGE_INVALID" && inventory?.status === 0 &&
    JSON.parse(inventory.stdout).result.definitions.some((row: { name: string }) => row.name === "tick"), shown(extraName));
  const again = run(["service", "add", "tick", "--file", forA, "--json"], a);
  check("a duplicate definition is refused and its removal command keeps the space and JSON output",
    again.status === 2 && again.stdout.includes('"code":"CONFLICT"') && again.stdout.includes("this service definition already exists") && again.stdout.includes("`cotal svc remove tick --space sa --yes --json`"), shown(again));
  const duplicatePlain = run(["service", "add", "tick", "--file", forA, "--space", "sa", "--plain"], b);
  check("the removal command for a duplicate keeps plain output", duplicatePlain.status === 2 && duplicatePlain.stderr.includes("svc remove tick --space sa --yes --plain`"), shown(duplicatePlain));

  for (const [flag, value, location] of [["--file", "", []], ["-f", "  ", ["--space", "missing-space"]]] as const) {
    const empty = run(["service", "add", "blank-file", flag, value, ...location, "--json"], a);
    const receipt = JSON.parse(empty.stdout);
    check(`${flag} with a blank path refuses before resolving a target`,
      empty.status === 1 && empty.stderr === "" && receipt.outcome === "refused" && receipt.target === null &&
      receipt.error?.code === "USAGE_INVALID" && receipt.error.message.includes("--file") && receipt.error.remedy?.includes("--file <definition.json>"), shown(empty));
  }

  for (const [flags, dryRun] of [[[], false], [["--yes"], false], [["--dry-run"], true]] as const) {
    const stop = run(["service", "stop", "tick", "--space", "sa", ...flags, "--json"], b);
    const receipt = JSON.parse(stop.stdout);
    check(`stop ${flags.join(" ")} of a saved service without an instance reports no-op`,
      stop.status === 0 && receipt.outcome === "no-op" && receipt.target?.name === "tick" && receipt.target.space === "sa" &&
      receipt.target.instanceId === null && receipt.result?.dryRun === dryRun, shown(stop));
  }
  const missingStop = run(["service", "stop", "tick", "--space", "sa", "--instance", "00000000-0000-4000-8000-000000000000", "--yes", "--json"], b);
  check("stop still refuses an explicit instance ID that does not belong to the service",
    missingStop.status === 2 && JSON.parse(missingStop.stdout).error?.code === "TARGET_NOT_FOUND", shown(missingStop));
  const after = run(["service", "--space", "sa", "--json"], b);
  const afterInventory = JSON.parse(after.stdout).result;
  check("no stop allocates an instance and no blank import saves a definition",
    after.status === 0 && afterInventory?.instances.length === 0 &&
    afterInventory.definitions.map((row: { name: string }) => row.name).join() === "tick", shown(after));

  const unstartedLogs = run(["service", "logs", "tick", "--space", "sa", "--tail", "30", "--plain"], b);
  const statusStep = /^Next\n\s+(.+ service status tick --space sa --plain)$/m.exec(unstartedLogs.stderr)?.[1];
  check("logs for an unstarted service explains why there is no log and names the explicit status command",
    unstartedLogs.status === 2 && unstartedLogs.stderr.includes("TARGET_NOT_FOUND") &&
    /An instance must run before it can produce a log\./.test(unstartedLogs.stderr.replace(/\s+/g, " ")) && statusStep !== undefined, shown(unstartedLogs));
  if (process.platform !== "win32") {
    const status = statusStep ? spawnSync("sh", ["-c", statusStep], { cwd: b, env, encoding: "utf8", timeout: 120_000 }) : undefined;
    check("running the printed step in another space's folder reports not started without allocating an instance",
      status?.status === 0 && /Recorded state:\s+not started/.test(status.stdout), status);
  }
  const instanceId = "00000000-0000-4000-8000-000000000000";
  for (const verb of ["status", "logs"]) {
    const args = ["service", verb, "tick", "--space", "sa", "--instance", instanceId];
    const missing = run([...args, "--json"], b);
    const receipt = JSON.parse(missing.stdout);
    check(`${verb} --json refuses an unknown instance with its full target and scoped inventory command`,
      missing.status === 2 && missing.stderr === "" && receipt.outcome === "refused" && receipt.error?.code === "TARGET_NOT_FOUND" &&
      receipt.target?.space === "sa" && receipt.target.name === "tick" && receipt.target.instanceId === instanceId &&
      receipt.error.remedy === "cotal service --space sa --json", shown(missing));
    const plain = run([...args, "--plain"], b);
    check(`${verb} --plain names the requested definition and instance and prints the Next command`,
      plain.status === 2 && /Code:\s+TARGET_NOT_FOUND/.test(plain.stderr) && /Name:\s+tick/.test(plain.stderr) &&
      new RegExp(`^\\s+Instance:\\s+${instanceId}$`, "m").test(plain.stderr) && /^Next\n\s+cotal service --space sa --json$/m.test(plain.stderr), shown(plain));
  }

  const config = join(a, ".cotal", "broker.conf");
  writeFileSync(config, "", { mode: 0o600 });
  const broker = join(home, "broker.json");
  writeFileSync(broker, JSON.stringify({ schemaVersion: 1, space: "sa", launch: { type: "adapter", adapter: "nats-broker", options: { root: a, config, binary: node, server: "hallo welt" } }, readiness: { type: "adapter", timeoutMs: 30_000 } }));
  const word = run(["service", "add", "word", "--file", broker, "--json"], a);
  let wordRefusal: { error?: { code?: string; message?: string; remedy?: string } } | undefined;
  try { wordRefusal = JSON.parse(word.stdout) as typeof wordRefusal; } catch { wordRefusal = undefined; }
  check('add --file of a broker definition whose server is "hallo welt" is SCHEMA_INVALID, exit 1, quoting it',
    word.status === 1 && wordRefusal?.error?.code === "SCHEMA_INVALID" && wordRefusal.error.message === `the definition's launch.options.server "hallo welt": the broker address must be one nats:// or tls:// URL; nothing was saved`, shown(word));
  const kept = run(["service", "--space", "sa", "--json"], a);
  check("...and saves nothing", kept.status === 0 && !kept.stdout.includes('"name":"word"'), shown(kept));

  // A preset's own --server and --root describe the service. They used to pick the target too, so in
  // this prepared, unstarted space the add went to "main", and with --space it was refused as not started.
  const presetArgs = ["--preset", "broker", "--root", a, "--config", config, "--binary", node, "--server", "nats://127.0.0.1:4999"];
  for (const [name, extra] of [["viafolder", []], ["viaspace", ["--space", "sa"]]] as const) {
    const added = run(["service", "add", name, ...presetArgs, ...extra, "--json"], a);
    check(`service add --preset broker ${extra.length ? "with --space sa" : "in sa's folder"} saves into sa`, added.status === 0 && added.stdout.includes('"target":{"space":"sa"'), shown(added));
  }
  const listed = run(["service", "--space", "sa", "--json"], a);
  check("...and sa lists both", listed.status === 0 && listed.stdout.includes('"name":"viafolder"') && listed.stdout.includes('"name":"viaspace"'), shown(listed));

  const noSource = run(["service", "add", "retry", "-s", "sb", "--json"]);
  const addReceipt = JSON.parse(noSource.stdout);
  const retryFlags = /^cotal service add retry --exec "<command>" (--space sb --json)$/.exec(addReceipt.error?.remedy)?.[1];
  check("add without a launch source refuses before resolving space and keeps the selector and JSON in its retry",
    noSource.status === 1 && addReceipt.target === null && addReceipt.error?.code === "USAGE_INVALID" && retryFlags !== undefined, shown(noSource));
  const retried = retryFlags === undefined ? undefined : run(["service", "add", "retry", "--exec", "node --version", ...retryFlags.split(" ")]);
  check("following the add retry saves in sb instead of the selected sa",
    retried?.status === 0 && JSON.parse(retried.stdout).target?.space === "sb" &&
    run(["service", "show", "retry", "--json"]).status === 2, retried && shown(retried));

  for (const verb of ["show", "remove"]) {
    if (process.platform !== "win32") {
      const noLauncher = { ...env, PATH: neutral };
      const refused = spawnSync(process.execPath, [BIN, "service", verb, "tick", "--space", "sb", "--plain"], { cwd: a, env: noLauncher, encoding: "utf8" });
      const command = /see the saved definitions with `([^`\n]+)`/.exec(refused.stderr)?.[1];
      const copied = command && spawnSync("/bin/sh", ["-c", command], { cwd: neutral, env: noLauncher, encoding: "utf8", timeout: 120_000 });
      check(`${verb} from an absolute CLI offers a runnable plain inventory even without a launcher on PATH`,
        refused.status === 2 && Boolean(copied && copied.status === 0 && copied.stdout.includes("retry") && !copied.stdout.includes("tick")));
    }
    for (const [flags, cwd, space, saved, absent] of [[["--space", "sb"], neutral, "sb", "retry", "tick"], [[], b, "sa", "tick", "retry"]] as const) {
      const missing = run(["service", verb, absent, ...flags, "--json"], cwd);
      const receipt = JSON.parse(missing.stdout);
      const listFlags = /^see the saved definitions with `cotal service (--space s[ab] --json)`$/.exec(receipt.error?.remedy)?.[1];
      check(`${verb} with ${flags.length ? "an explicit" : "a selected"} space points to ${space}'s inventory`,
        missing.status === 2 && receipt.outcome === "refused" && receipt.error?.code === "TARGET_NOT_FOUND" &&
        receipt.target?.space === space && receipt.target.name === absent && listFlags === `--space ${space} --json`, shown(missing));
      const inventory = listFlags === undefined ? undefined : run(["service", ...listFlags.split(" ")]);
      const listed = inventory?.status === 0 ? JSON.parse(inventory.stdout) : undefined;
      const names = listed?.result?.definitions.map((row: { name: string }) => row.name);
      check(`following the ${verb} remedy lists ${space} from the neutral folder without starting the saved service`,
        listed?.target?.space === space && names?.includes(saved) && !names.includes(absent) && listed.result.instances.length === 0, inventory && shown(inventory));
    }
  }
}

const reference = readFileSync(join(import.meta.dirname, "../../../docs/cli-services.mdx"), "utf8");
const example = /^## Adding a service [^\n]*\n[^#]*?^```bash\ncotal space create ([\w-]+) --root \.\ncotal service add ([\w-]+) --space ([\w-]+) --exec "([^"]+)"\n```/m.exec(reference);
check("the first add example names the same space it prepares", example !== null && example[1] === example[3]);
if (example) {
  const [, space, name, target, command] = example;
  const project = join(home, "service-example");
  mkdirSync(project);
  const prepared = run(["space", "create", space!, "--root", "."], project);
  const added = run(["service", "add", name!, "--space", target!, "--exec", command!], project);
  check("the documented space create and service add save a definition", prepared.status === 0 && added.status === 0, [shown(prepared), shown(added)]);
  const state = run(["service", "--space", space!, "--json"], project);
  const inventory = state.status === 0 ? JSON.parse(state.stdout).result : undefined;
  check("the prepared space has the saved definition but no instances or running broker",
    inventory?.definitions.some((row: { name: string }) => row.name === name) && inventory.instances.length === 0 && !inventory.processes.some((row: { processState: string }) => row.processState === "alive"), shown(state));
  const other = run(["service", "show", name!, "--space", "sa", "--json"], project);
  check("the selected space does not have the definition",
    other.status === 2 && JSON.parse(other.stdout).error?.code === "TARGET_NOT_FOUND", shown(other));
  const current = run(["use", "--json"], project);
  check("the example leaves the selection on sa",
    current.status === 0 && JSON.parse(current.stdout).result?.current === "sa", shown(current));
}

// `service logs` on a log this account cannot read is a refusal with the step that opens it again. It
// used to end OPERATION_UNKNOWN with the raw EACCES and no remedy, though it only reads.
if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const l = join(home, "l"), path = join(home, "printer.json");
  mkdirSync(l);
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, space: "sl", launch: { type: "process", executable: node, args: ["-e", "console.log('tick'); setTimeout(() => {}, 300000)"], cwd: l }, readiness: { type: "process", timeoutMs: 5000 } }));
  // sa stays selected, and a prepared folder's service commands target the selection, so each names sl.
  const started = run(["space", "create", "sl"], l).status === 0 && run(["service", "add", "printer", "--file", path, "--space", "sl"], l).status === 0 ? run(["service", "start", "printer", "--space", "sl", "--json"], l) : undefined;
  let instanceId: string | undefined;
  try { instanceId = (JSON.parse(started?.stdout ?? "") as { result?: { instanceId?: string } }).result?.instanceId; } catch { instanceId = undefined; }
  const log = join(home, ".cotal", "services", Buffer.from("sl").toString("hex"), "instances", `${Buffer.from(instanceId ?? "").toString("hex")}.log`);
  check("rig: a started process service writes its log", started?.status === 0 && existsSync(log), started && shown(started));
  try {
    chmodSync(log, 0o000);
    const closed = run(["service", "logs", "printer", "--space", "sl", "--json"], l);
    let closedEnvelope: { outcome?: string; error?: { code?: string; message?: string; remedy?: string } } | undefined;
    try { closedEnvelope = JSON.parse(closed.stdout) as typeof closedEnvelope; } catch { closedEnvelope = undefined; }
    const step = `chmod u+rw ${log}`;
    check("service logs on a log it cannot read is PERMISSION_DENIED, exit 2, naming the log and chmod u+rw",
      closed.status === 2 && closedEnvelope?.outcome === "refused" && closedEnvelope.error?.code === "PERMISSION_DENIED" && closedEnvelope.error.message === `the log ${log} cannot be read by this account (EACCES); nothing was read or changed` && closedEnvelope.error.remedy === `make it readable by you, for example with ${step}`, shown(closed));
    // --follow used to end OPERATION_FAILED, exit 5, "the bounded private log read failed", with no
    // file, cause or step.
    const followed = run(["service", "logs", "printer", "--follow", "--space", "sl", "--json"], l);
    let records: { type?: string; data?: { code?: string; message?: string; remedy?: string; reason?: string } }[] = [];
    try { records = followed.stdout.trim().split("\n").map((line) => JSON.parse(line) as (typeof records)[number]); } catch { records = []; }
    const failed = records.find((r) => r.type === "error")?.data;
    check("logs --follow on it ends with one PERMISSION_DENIED error record naming the log, cause and chmod u+rw, exit 2",
      followed.status === 2 && failed?.code === "PERMISSION_DENIED" && failed.message === closedEnvelope?.error?.message && failed.remedy === closedEnvelope?.error?.remedy && records.at(-1)?.type === "end" && records.at(-1)?.data?.reason === "read-failed", shown(followed));
    const opened = spawnSync("sh", ["-c", step], { cwd: l, encoding: "utf8" }), reread = run(["service", "logs", "printer", "--space", "sl"], l);
    check("running that step reads the log again", opened.status === 0 && reread.status === 0 && reread.stdout.includes("tick"), shown(reread));
  } finally {
    if (existsSync(log)) chmodSync(log, 0o600);
    const stopped = run(["service", "stop", "printer", "--space", "sl", "--yes"], l);
    check("the fixture's process service is stopped", stopped.status === 0, shown(stopped));
  }
}

finish();
process.exit(process.exitCode ?? 0);
