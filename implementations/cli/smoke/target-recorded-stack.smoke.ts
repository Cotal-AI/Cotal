/**
 * A project root whose own stack recorded a broker, with no space registered for it, is never given
 * the default broker address. After a failed `cotal up`, `whoami`, `status`, `ps`, `who` and
 * `endpoints` in that root used to target nats://127.0.0.1:4222 while the stack journal recorded
 * another port, so any broker on the default port would have been dialed. They now refuse as not
 * started, name the recorded broker and say how to start it: `space create` prepares the journal's
 * space at the root again, then `cotal up`. In a folder whose `.cotal` is a link, to the project's or
 * to any other folder, or leads nowhere, `up` and `down` refuse before anything reads through it,
 * naming the link, where it leads and the next step, and status warns once with the same step. When
 * the project's own `.cotal` was moved to another folder and linked back, the project and that folder
 * both name moving it back, and `clean` and `reset`, their dry runs included, refuse through the link.
 * `clean` in a subfolder whose `.cotal` leads nowhere refuses rather than reach the project above. A
 * journal cut short or emptied, as an interrupted write leaves it, is named with its path and the way
 * out by `up`, `down`, `clean` and `space create`, and status warns about it. A moved folder whose
 * space this machine does not record is told only to adopt the journal, since moving it back would
 * not start it, and status and whoami name the same step. With the space
 * prepared at the old path, up, down, whoami and status there all name moving back, or forgetting and
 * adopting, and up says to move aside first any folders found at the old path.
 * With another space selected, a folder whose own stack is stopped does not capture the command: a
 * folder's space is the target there only while it runs, so the selection is, and `status` names what
 * the folder holds and the `cotal up` that starts it where the folder records a space name, as `--json`
 * does in its warnings; a refusal with its own Next leaves that `cotal up` out of its heading. A copy and
 * a moved folder are not released to the selection: their reads still refuse and name the folder the
 * stack runs from, and bare `cotal` there offers no `cotal up` for it.
 * `space create` in a copy refuses; where the folder its journal names holds no journal, as for a
 * copy from another machine, the refusal and status name `space create --adopt`, which rewrites the
 * journal to name the copy and its store, and prepares the space there. A folder renamed from a path
 * with a control character, where `cotal up` refuses to start, is told only to adopt the journal. A
 * legacy root after its `down` names the address its last start configured, which a bare `cotal up`
 * there starts again. A legacy root holding the records of a space this machine registers for
 * another folder, as a copy, a folder a later `up` took the name over from, or one moved away from
 * its recorded path, names that folder instead: the reads and `spawn --dry-run` there say to use the
 * stack from it, or to move back when it is gone, with another space selected too, and a bare `down`
 * says the folder holds records and no stack of its own. A bare `up` there refuses the same way
 * rather than take the name over, and names the `--space` that does when that folder is gone. A
 * registration added by hand never redirects it. In a copy and a moved folder, journal or legacy,
 * `clean store` and `clean all`, dry runs included, refuse as the reads do and keep the store, before
 * any liveness check, status does not offer `clean store`, and the reads head their refusal with the
 * space the folder's records name. With another space selected, `status` there reports under that
 * space too and says what the folder holds: a copy of a journal's stack, a legacy root's records as
 * `up` and `down` there name them, or records moved from the recorded folder. Bare `cotal` says the
 * same with the step the reads name.
 * A service instance record cut short is named with its path and the move that
 * sets it aside by `service`, and `down` carries that as its cause; status warns about it in place of `cotal up`.
 *
 * The journal is written by hand in the shape `cotal up` leaves when its broker never started; the
 * resolver reads only its server and space fields. Driven through the built binary in a sandboxed COTAL_HOME.
 * No broker is started.
 *
 * Run: pnpm smoke:target-recorded-stack
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveOnPath } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, assertSmokeSandboxLinkedDown, createSuite, recordSmokeSandbox, type SmokeSandboxAnchor } from "@cotal-ai/smoke-kit";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

interface Envelope {
  outcome: string;
  target: { space?: string | null } | null;
  result: { kind?: string; current?: string | null; folder?: string | null; selected?: { resolved: boolean; code?: string; message?: string; space?: string; recordedRoot?: string }; hints?: string[] } | null;
  error?: { code: string; message: string; remedy?: string };
  warnings?: { code: string; message: string }[];
}

const RECORDED = "nats://127.0.0.1:24711";
const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "cotal-recorded-stack-"));
const root = realpathSync(mkdtempSync(join(home, "project-")));
mkdirSync(join(root, ".cotal"), { mode: 0o700 });
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const HOST_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "FORCE_COLOR" && k !== "NO_COLOR"));
const env = { ...HOST_ENV, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
const launcher = resolveOnPath("cotal", env) ? "cotal" : "pnpm cotal";
const readRemedy = (text: string) => text.replaceAll("`cotal ", `\`${launcher} `);
const anchors = new Map<string, SmokeSandboxAnchor>();
/** Record `at`, which already holds its `.cotal`, as a root a down may run in. */
const sandbox = (at: string) => anchors.set(at, recordSmokeSandbox({ root: at, cotalHome: env.COTAL_HOME, xdgConfigHome: env.XDG_CONFIG_HOME }));
const run = (args: string[], cwd = root) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: "utf8", timeout: 120_000 });
  let envelope: Envelope | undefined;
  try { envelope = JSON.parse(r.stdout ?? "") as Envelope; } catch { envelope = undefined; }
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", envelope };
};
/** `run` for a down, refused unless `cwd` was recorded as a sandbox root. */
const runDown = (args: string[], cwd: string) => {
  assertSmokeSandboxDown(anchors.get(cwd), args, { cwd, env });
  return run(args, cwd);
};
/** `run` for a down in a folder of `home` whose .cotal is a link, refused unless `home` was recorded. */
const runLinkedDown = (args: string[], cwd: string) => {
  assertSmokeSandboxLinkedDown(anchors.get(home), args, { cwd, env });
  return run(args, cwd);
};
const shown = (r: ReturnType<typeof run>) => ({ status: r.status, stdout: r.stdout.slice(0, 900), stderr: r.stderr.slice(0, 600) });
/** Whether `r` is a refusal, exit 2, with this code, message and Next: from its envelope, or from the
 *  report on stderr for a command that writes none. */
const refusedWith = (r: ReturnType<typeof run>, code: string, message: string, remedy: string) => r.status === 2 && (r.envelope
  ? r.envelope.error?.code === code && r.envelope.error.message === message && r.envelope.error.remedy === remedy
  : new RegExp(`Code:\\s+${code}\\n`).test(r.stderr) && r.stderr.includes(`  ${message}\n`) && r.stderr.includes(`Next\n  ${remedy}\n`));
const noDefault = (r: ReturnType<typeof run>) => !`${r.stdout}${r.stderr}`.includes(":4222");
/** An explicit selection stays the status target in copied and moved folders. */
const statusOnSelection = (text: ReturnType<typeof run>, json: ReturnType<typeof run>) =>
  text.status === 0 && /^Mesh: sel07$/m.test(text.stdout) && /^Selected space  → sel07$/m.test(text.stdout) &&
    !/^This folder$/m.test(text.stdout) && json.envelope?.target?.space === "sel07" &&
    json.envelope.result?.selected?.space === "sel07" && json.envelope.result.selected.resolved === true;
const selectedRefusal = (r: ReturnType<typeof run>) => r.status === 2 && r.envelope?.target?.space === "sel07" && r.envelope.error?.code === "TARGET_UNAVAILABLE" &&
  r.envelope.error.message === 'no broker answered at nats://127.0.0.1:24712 from this machine; "sel07" is still registered here' &&
  /^check the address and connection to the host; start the broker there if it is stopped\. To unregister this space, run `[^`]+ space forget sel07`$/.test(r.envelope.error.remedy ?? "");

const before = run(["whoami", "--json"]);
check("control: with nothing recorded, the root names no space and borrows none", before.status === 2 && before.envelope?.error?.code === "TARGET_NOT_FOUND" && before.envelope.error.message === `no space is registered or prepared here for ${root}`, shown(before));

sandbox(root);
const missingText = runDown(["down"], root);
for (const mode of ["--json", "--plain"]) {
  const missing = runDown(["down", mode], root);
  check(`down ${mode} keeps the missing-stack diagnosis and next step`, missing.status === 2 && (mode === "--json"
    ? missing.envelope?.error?.code === "TARGET_NOT_FOUND" && JSON.stringify(missing.envelope.target) === JSON.stringify({ root }) && missingText.stderr.includes(missing.envelope.error.message) && missingText.stderr.includes(missing.envelope.error.remedy ?? "missing remedy")
    : missing.stderr === missingText.stderr), shown(missing));
}

const prepared = realpathSync(mkdtempSync(join(home, "prepared-")));
const other = realpathSync(mkdtempSync(join(home, "other-")));
check("space create prepares the first project", run(["space", "create", "example", "--root", "."], prepared).status === 0);
sandbox(prepared);
const mismatch = '--space "other" does not match the space "example" prepared in this folder; nothing was stopped';
const presentations = [["--json"], ["--plain"], []];
for (const output of presentations) {
  const mode = output[0] ?? "(default output)";
  const wrong = runDown(["down", "--space", "other", ...output], prepared);
  check(`down ${mode} names the mismatched space and does not suggest stopping this project`,
    refusedWith(wrong, "UNSUPPORTED", mismatch, 'locate the project root for space "other" before retrying') &&
      (mode !== "--json" || wrong.envelope?.target === null), shown(wrong));
  const match = runDown(["down", "--space", "example", ...output], prepared);
  check(`down ${mode} still treats the matching prepared space as stopped`, match.status === 0 && (mode === "--json"
    ? match.envelope?.outcome === "no-op" && match.envelope.target?.space === "example" && match.envelope.result?.kind === "stack-not-running"
    : match.stdout.includes("is not running")), shown(match));
}
check("space create prepares the other project", run(["space", "create", "other", "--root", "."], other).status === 0);
for (const output of presentations) {
  const mode = output[0] ?? "(default output)";
  const known = runDown(["down", "--space", "other", ...output], prepared);
  check(`down ${mode} names the other space's recorded project root`,
    refusedWith(known, "UNSUPPORTED", mismatch, `retry from the project root for space "other" at ${other}`), shown(known));
}
for (const space of ["example", "other"]) {
  check(`remove the ${space} fixture registration`, run(["space", "forget", space], root).status === 0);
}

const now = new Date().toISOString();
const member = (role: string, definition: string, state: string) => ({ role, definition, instanceId: null, state });
writeFileSync(join(root, ".cotal", "stack-controller.json"), JSON.stringify({
  schemaVersion: 1, kind: "cotal-stack-controller", root, space: "la07", server: RECORDED, mode: "open",
  members: [member("broker", "stack-broker", "refused"), member("auth", "stack-auth", "not-attempted"), member("delivery", "stack-delivery", "not-attempted"), member("manager", "stack-manager", "not-attempted")],
  operation: { id: randomUUID(), kind: "up", phase: "refused", recordedAt: now, withAgents: false },
  updatedAt: now,
}, null, 2) + "\n", { mode: 0o600 });

for (const command of ["whoami", "ps", "who", "endpoints"]) {
  const r = run([command, "--json"]);
  check(`${command} refuses as not started, exit 2`, r.status === 2 && r.envelope?.outcome === "refused" && r.envelope.error?.code === "TARGET_UNAVAILABLE", shown(r));
  // `up` refuses while the space is neither prepared nor registered here, so the remedy prepares it first.
  check(`${command} names the recorded broker and the way to start it`, (r.envelope?.error?.message ?? "").includes("127.0.0.1:24711") && (r.envelope?.error?.remedy ?? "").includes(`cotal space create la07 --root ${root}`) && /cotal up/.test(r.envelope?.error?.remedy ?? ""), r.envelope?.error);
  check(`${command} names no default broker address`, noDefault(r), shown(r));
}

const status = run(["status", "--json"]);
check("status reads the machine and selects no space", (status.status === 0 || status.status === 4) && status.envelope?.target?.space === null, shown(status));
check("status reports the selection as not started at the recorded broker", status.envelope?.result?.selected?.resolved === false && status.envelope.result.selected.code === "not-started" && (status.envelope.result.selected.message ?? "").includes("127.0.0.1:24711"), status.envelope?.result?.selected);
check("status names no default broker address", noDefault(status), shown(status));

const components = run(["status", "--components"]);
check("status --components reports the target absent and probes no default broker", components.status === 1 && /target\s+absent · not-started/.test(components.stdout) && components.stdout.includes(RECORDED) && components.stdout.includes("cotal space create") && noDefault(components), shown(components));

// ── with a space selected, this folder's stopped stack does not take its place ───────────────────
// A folder's space captures the commands run there only while it runs. This root's stack is stopped,
// so every command but the ones about the folder itself targets the selection, and the run says what
// this folder holds and the `cotal up` that starts it. With nothing selected the refusals above stand.
{
  const other = realpathSync(mkdtempSync(join(home, "selected-")));
  check("rig: another space is registered elsewhere and selected",
    run(["meshes", "add", "sel07", "--server", "nats://127.0.0.1:24712", "--mode", "open", "--root", other, "--force"], other).status === 0 &&
      run(["use", "sel07"], other).status === 0);
  const HELD = `this folder holds the stopped space "la07"; restart it with \`cotal up\``;
  for (const command of ["whoami", "ps", "who", "endpoints"]) {
    const r = run([command, "--json"]);
    check(`${command} there targets the selection, not this folder's stopped space`, r.envelope?.target?.space === "sel07" && !(r.envelope?.error?.message ?? "").includes("24711"), shown(r));
    check(`${command} --json there carries what this folder holds as a FOLDER_SPACE_NOT_RUNNING warning`,
      (r.envelope?.warnings ?? []).some((w) => w.code === "FOLDER_SPACE_NOT_RUNNING" && w.message === HELD), shown(r));
  }
  // The selection's broker is down, so a read refuses. sel07 was added by hand, so its Next names no
  // `cotal up`. A selection an `up` started names `cotal up` in its own folder as its Next. Either way
  // the heading keeps this folder's note whole, with the `cotal up` that restarts this folder's space.
  const once = (r: ReturnType<typeof run>) => r.status === 2 && (r.stderr.match(/cotal up/g) ?? []).length === 1;
  const manualRefusal = run(["who"]);
  check("a refusal whose Next names no cotal up keeps this folder's under the heading, so it names one",
    once(manualRefusal) && manualRefusal.stderr.includes(`Mesh: sel07\n  ${HELD}\n`), shown(manualRefusal));
  const upRoot = realpathSync(mkdtempSync(join(home, "selected-up-")));
  const upRecord = join(home, ".cotal", "meshes", `space.${Buffer.from("sel08").toString("hex")}.json`);
  writeFileSync(upRecord, JSON.stringify({ space: "sel08", server: "nats://127.0.0.1:24712", root: upRoot, mode: "open", origin: "up", ts: new Date().toISOString() }) + "\n", { mode: 0o600 });
  check("rig: sel08, started by an up, is selected", run(["use", "sel08"], upRoot).status === 0);
  const upRefusal = run(["who"]);
  check("rig: sel07 is selected again", run(["use", "sel07"], other).status === 0);
  rmSync(upRecord);
  check("a refusal whose Next names cotal up in the selection's folder keeps this folder's whole under the heading",
    upRefusal.status === 2 && upRefusal.stderr.includes(`Mesh: sel08\n  ${HELD}\n`) && upRefusal.stderr.includes("Next\n  run `cotal up` there to restart"), shown(upRefusal));
  const selectedStatus = run(["status", "--json"]), selectedText = run(["status"]);
  check("status there reports the selection, with this folder's stopped space and its up under the heading",
    selectedStatus.envelope?.target?.space === "sel07" && selectedText.stdout.includes(`Mesh: sel07\n  ${HELD}`), shown(selectedText));
  check("status names no default broker address there either", noDefault(selectedStatus) && noDefault(selectedText), shown(selectedStatus));
  // `space show` is about the folder, but this root records no space it can show: `la07` lives only
  // in its stack journal, which `up`, `down` and the refusals above name. So it shows the selection.
  const shownSpace = run(["space", "show"]);
  check("space show there shows the selection, since this folder's space is recorded only in its journal",
    shownSpace.status === 0 && /^ {2}space: +sel07 \(selected\)$/m.test(shownSpace.stdout) && !/la07/.test(shownSpace.stdout), shown(shownSpace));
  check("rig: the selection is cleared again", run(["use", "--clear"], other).status === 0);
}

// A journal cut short or emptied names its path. No space is recorded at this root, so there are no
// saved definitions, and the way out is to remove it and run `cotal up`.
{
  const path = join(root, ".cotal", "stack-controller.json"), whole = readFileSync(path);
  const named = (r: ReturnType<typeof run>) => r.status === 1 && r.envelope?.error?.code === "SCHEMA_INVALID"
    && r.envelope.error.message === `the stack journal ${path} is not valid JSON, as an interrupted write or a full disk can leave it; no stack membership or stopped state was inferred`
    && r.envelope.error.remedy === `no space is recorded at this root, so remove ${path} and run \`cotal up\` from ${root}`;
  writeFileSync(path, whole.subarray(0, 40));
  const cut = run(["up", "--json"]);
  check("up over a truncated journal refuses SCHEMA_INVALID, naming its path and saying to remove it", named(cut), shown(cut));
  writeFileSync(path, "");
  sandbox(root);
  const down = runDown(["down", "--yes", "--json"], root);
  check("down over an empty journal refuses the same way", named(down), shown(down));
  for (const space of ["la07", "other"]) {
    const create = run(["space", "create", space, "--json"]);
    check(`space create ${space} over it refuses the same way, not as a root that already holds a space`, named(create) && !existsSync(join(home, ".cotal", "prepared", `space.${Buffer.from(space).toString("hex")}.json`)), shown(create));
  }
  const clean = run(["clean", "all", "--force"]);
  check("clean all over it refuses, exit 1, naming the path and the way out", clean.status === 1 && clean.stderr.includes(`the stack journal ${path} is not valid JSON`) && clean.stderr.includes(`so remove ${path}`), shown(clean));
  const status = run(["status", "--json"]);
  check("status warns about the journal with its way out", (status.envelope?.warnings ?? []).some((w) => w.code === "STACK_JOURNAL_INVALID" && w.message.includes(path) && w.message.includes("so remove")), shown(status));
  // up and clean store refuse until the journal is fixed, so Next gives its step instead.
  const hints = (status.envelope?.result as { hints?: string[] } | undefined)?.hints ?? [];
  check("status gives that step under Next and offers neither a plain cotal up nor clean store",
    hints.filter((hint) => hint === `no space is recorded at this root, so remove ${path} and run \`cotal up\` from ${root}`).length === 1 && !hints.some((hint) => /start it with `cotal up`|clean store --force/.test(hint)), hints);
  writeFileSync(path, whole);
}

// The journal names the folder that recorded it. In a copy or a moved folder that is another folder,
// whose stack this one does not hold, so the refusal names it rather than calling the shape invalid.
const copy = `${root}-copy`, moved = `${root}-moved`;
spawnSync("cp", ["-a", root, copy]);
const copied = run(["up", "--json"], copy);
check("up in a copied folder refuses CONFLICT, exit 2, naming the folder its journal was recorded at",
  copied.status === 2 && copied.envelope?.error?.code === "CONFLICT" && (copied.envelope.error.message ?? "").includes(`recorded at ${root}, so this folder was copied from there`) && copied.envelope.error.remedy === `use the stack from ${root}, which holds it; this copy does not`, shown(copied));
// A copy's store may be the only copy of the stack's history, so clean refuses there as the reads do,
// naming the original, and removes nothing. The reads head their refusal with the space the journal
// names, as up and down there do.
{
  const store = join(copy, ".cotal", "nats", "jetstream");
  mkdirSync(store, { recursive: true });
  const cleans = [run(["clean", "store", "--dry-run"], copy), run(["clean", "store", "--force"], copy), run(["clean", "all", "--force"], copy)];
  check("clean store and clean all in a copy, dry run included, refuse TARGET_UNAVAILABLE naming the original, and the store stays",
    cleans.every((r) => refusedWith(r, "TARGET_UNAVAILABLE", `the stack journal in ${copy} was recorded at ${root}, so this folder is a copy or was moved from there; nothing was removed`, `use the stack from ${root}, which holds it; this copy does not`)) && existsSync(store), cleans.map(shown));
  rmSync(join(copy, ".cotal", "nats"), { recursive: true, force: true });
  const ps = run(["ps"], copy), psJson = run(["ps", "--json"], copy);
  check("ps in a copy heads its refusal with the space its journal names, and carries it as target.space",
    ps.status === 2 && /^Mesh: la07$/m.test(ps.stdout + ps.stderr) && psJson.status === 2 && psJson.envelope?.target?.space === "la07", { text: shown(ps), json: shown(psJson) });
}
// Another space selected does not release a copy to it: the journal is the stack's that runs from the
// original, which `cotal up` here refuses, so reads still name the original rather than a stopped
// space of this folder and the `cotal up` that would start it.
{
  check("rig: sel07 is selected again", run(["use", "sel07"], copy).status === 0);
  // sel07 was added with --force, so whoami there reports its mode as not checked and exits 4.
  for (const command of ["ps", "whoami"]) {
    const r = run([command, "--json"], copy);
    check(`${command} in a copy targets the explicit selection`,
      command === "ps" ? selectedRefusal(r) : r.status === 4 && r.envelope?.outcome === "partial" && r.envelope.target?.space === "sel07" &&
        (r.envelope.warnings ?? []).some((w) => w.code === "MODE_NOT_CHECKED"), shown(r));
  }
  // Bare cotal reads no broker, so it names what the folder holds from its records, with the step the
  // reads name, and status reports under the space they name, as the reads refuse under it.
  const holds = `this folder holds a copy of "la07" from ${root}`, step = `use the stack from ${root}, which holds it; this copy does not`;
  const entry = run([], copy), status = run(["status"], copy), statusJson = run(["status", "--json"], copy);
  check("bare cotal there says the folder holds a copy of la07 with the step the reads name, and offers no cotal up for it",
    entry.status === 0 && /^sel07 · /m.test(entry.stdout) && entry.stdout.includes(`\n${holds}; ${step}\n`) && !/this folder holds the stopped space/.test(entry.stdout) && !/Start this folder's space/.test(entry.stdout), shown(entry));
  check("status there heads with the explicit selection, not the copied records",
    statusOnSelection(status, statusJson), { text: status.stdout.slice(0, 1400), json: statusJson.envelope?.result?.selected });
  check("rig: the selection is cleared again", run(["use", "--clear"], copy).status === 0);
}
renameSync(root, moved);
// Nothing on this machine records la07 or an instance of its stack, so moving back would not start it.
const adoptOnly = `adopt it with \`cotal space create la07 --adopt --root ${moved}\`; this machine records neither "la07" nor an instance of its stack, so moving the folder back would not start it`;
const movedUp = run(["up", "--json"], moved);
const movedStatus = run(["status", "--json"], moved), movedWho = run(["whoami", "--json"], moved);
// With another space selected the moved folder still refuses, with the same step.
run(["use", "sel07"], moved);
const movedSelected = run(["ps", "--json"], moved);
const movedEntry = run([], moved), movedStatusText = run(["status"], moved), movedStatusSelected = run(["status", "--json"], moved);
run(["use", "--clear"], moved);
mkdirSync(join(moved, ".cotal", "nats", "jetstream"), { recursive: true });
const movedClean = run(["clean", "store", "--force"], moved), movedStore = existsSync(join(moved, ".cotal", "nats", "jetstream"));
rmSync(join(moved, ".cotal", "nats"), { recursive: true, force: true });
// A broker from an earlier release that kept running after the move created empty store folders there.
mkdirSync(join(root, ".cotal", "nats", "jetstream"), { recursive: true });
const recreatedUp = run(["up", "--json"], moved);
rmSync(root, { recursive: true });
renameSync(moved, root);
check("up in a moved folder whose space this machine does not record refuses CONFLICT and names only --adopt",
  movedUp.status === 2 && movedUp.envelope?.error?.code === "CONFLICT" && (movedUp.envelope.error.message ?? "").includes(`recorded at ${root}, so this folder was moved from there`) && movedUp.envelope.error.remedy === readRemedy(adoptOnly), shown(movedUp));
check("status and whoami there name the same next step",
  (movedStatus.envelope?.result?.hints ?? []).includes(readRemedy(adoptOnly)) && movedWho.status === 2 && movedWho.envelope?.error?.remedy === readRemedy(adoptOnly), { status: shown(movedStatus), whoami: shown(movedWho) });
check("ps in a moved folder targets the explicit selection",
  selectedRefusal(movedSelected), shown(movedSelected));
{
  const holds = `this folder holds the records of "la07" and was moved from ${root}`;
  check("bare cotal there says the folder was moved from the recorded folder, with the same step",
    movedEntry.status === 0 && /^sel07 · /m.test(movedEntry.stdout) && movedEntry.stdout.includes(`\n${holds}; ${readRemedy(adoptOnly)}\n`), shown(movedEntry));
  check("status in a moved folder reports the explicit selection",
    statusOnSelection(movedStatusText, movedStatusSelected), { text: movedStatusText.stdout.slice(0, 1400), json: movedStatusSelected.envelope?.result?.selected });
}
check("clean store in that moved folder refuses TARGET_UNAVAILABLE with the same step, and the store stays",
  refusedWith(movedClean, "TARGET_UNAVAILABLE", `the stack journal in ${moved} was recorded at ${root}, so this folder is a copy or was moved from there; nothing was removed`, readRemedy(adoptOnly)) && movedStore, shown(movedClean));
check("with empty folders at the old path it is still moved, and names the same step",
  recreatedUp.status === 2 && (recreatedUp.envelope?.error?.message ?? "").includes(`recorded at ${root}, so this folder was moved from there`) && recreatedUp.envelope?.error?.remedy === readRemedy(adoptOnly), shown(recreatedUp));
// With la07 prepared at the old path, moving back starts it again; adopting it here needs a forget first.
{
  check("rig: prepare la07 at its root again", run(["space", "create", "la07", "--json"]).status === 0);
  renameSync(root, moved);
  sandbox(moved);
  const adopt = `or, to run it from this folder, forget it with \`cotal space forget la07\`, then run \`cotal space create la07 --adopt --root ${moved}\``;
  const back = `move this folder back to ${root}, then run the command again there; ${adopt}`;
  const routes = [run(["up", "--json"], moved), runDown(["down", "--yes", "--json"], moved), run(["whoami", "--json"], moved), run(["whoami", "--space", "la07", "--json"], moved)];
  const status = run(["status", "--space", "la07", "--json"], moved);
  mkdirSync(join(root, ".cotal", "nats", "jetstream"), { recursive: true });
  const recreated = run(["up", "--json"], moved);
  rmSync(root, { recursive: true });
  renameSync(moved, root);
  check("up, down, whoami and whoami --space there all name moving back, or forgetting and adopting",
    routes.every((r) => r.status === 2 && r.envelope?.error?.remedy === readRemedy(back)), routes.map(shown));
  check("status --space there says the folder was moved and names the same step",
    (status.envelope?.result?.selected?.message ?? "") === `"la07" is prepared in ${root}, which no longer exists, and this folder's stack journal was recorded there, so this folder was moved from there` && (status.envelope?.result?.hints ?? []).includes(readRemedy(back)), shown(status));
  check("with empty folders at the old path, up says to move them aside first",
    recreated.status === 2 && recreated.envelope?.error?.remedy === readRemedy(`move what is now at ${root} aside, such as empty folders a running broker created there, then move this folder back to ${root} and run the command again there; ${adopt}`), shown(recreated));
  check("rig: forget la07", run(["space", "forget", "la07", "--json"]).status === 0);
}
// A folder whose .cotal links to this project's is refused by up and down before anything reads through
// the link, and status names the link once.
const linked = `${root}-linked folder`, linkPath = join(linked, ".cotal"), linkTarget = join(root, ".cotal");
mkdirSync(linked);
symlinkSync(linkTarget, linkPath);
sandbox(home);
const linkedUp = run(["up", "--json"], linked), linkedDown = runLinkedDown(["down", "--yes", "--json"], linked);
const linkRefused = (r: ReturnType<typeof run>, command: "up" | "down", effect: string, here: string, retry: string = command) => r.status === 2 && r.envelope?.error?.code === "CONFLICT"
  && r.envelope.error.message === `${linkPath} is a link to ${linkTarget}, and a stack runs only from a folder whose .cotal is its own directory; nothing was ${effect}`
  && r.envelope.error.remedy === `run \`cotal ${retry}\` from ${root}, whose .cotal this links to, or ${here}`;
check("up in a folder whose .cotal is a link refuses CONFLICT, naming the link, where it leads and that project",
  linkRefused(linkedUp, "up", "started", `remove the link and prepare this folder with \`cotal space create <space> --root '${linked}'\``), shown(linkedUp));
check("down --yes --json there refuses the same way, with no stack trace",
  linkRefused(linkedDown, "down", "stopped", "remove the link, then run `cotal down` again", "down --yes --json") && !linkedDown.stderr.includes("    at "), shown(linkedDown));
{
  const store = join(linked, "custom 'store'");
  const requested = runLinkedDown(["down", "--dry-run", "--store-dir", "custom 'store'"], linked);
  const next = /Next\n  run `([^`]+)` from (.*), whose \.cotal this links to, or /.exec(requested.stderr);
  check("down --dry-run --store-dir there keeps the preview and prints the store as an absolute path",
    requested.status === 2 && /Code:\s+CONFLICT/.test(requested.stderr) && next?.[2] === root && next[1]?.endsWith(` down --store-dir '${store.replaceAll("'", `'\\''`)}' --dry-run`) === true && readlinkSync(linkPath) === linkTarget && !existsSync(store), shown(requested));
}
const linkedStatus = run(["status", "--json"], linked);
const linkedCodes = (linkedStatus.envelope?.warnings ?? []).map((w) => w.code);
check("status there warns once that it did not read the attempt inventories through the link, with the next step",
  linkedCodes.includes("COTAL_DIR_LINKED") && !linkedCodes.includes("FRESH_BOOT_RECORD_UNAVAILABLE") && !linkedCodes.includes("ADDITIVE_ATTEMPT_UNAVAILABLE") && (linkedStatus.envelope?.warnings ?? []).some((w) => w.message.includes(`is a link to ${linkTarget}`) && w.message.endsWith(`; run commands for that project from ${root}, or remove the link and prepare this folder with \`cotal space create <space> --root '${linked}'\``)), shown(linkedStatus));
{
  const defaultStore = join(linkTarget, "nats"), customStore = join(linked, "custom 'store'");
  const retry = (result: ReturnType<typeof run>) => /Next\n  run `([^`]+)` from (.*), whose \.cotal this links to, or /.exec(result.stderr);
  for (const [store, flags] of [[defaultStore, []], [customStore, ["--store-dir", "custom 'store'", "--force"]]] as const) {
    const data = join(store, "jetstream");
    mkdirSync(data, { recursive: true });
    const refused = run(["clean", "store", "--dry-run", ...flags], linked);
    const next = retry(refused);
    check("linked clean preview refuses without changing the link or store and names the owning project",
      refused.status === 2 && /Code:\s+CONFLICT/.test(refused.stderr) && next?.[2] === root && readlinkSync(linkPath) === linkTarget && existsSync(data), shown(refused));
    const command = next?.[1];
    const mode = flags.length ? " --dry-run --force" : " --dry-run";
    if (!command?.endsWith(mode)) {
      check("the printed retry keeps the requested preview and force flags", false, shown(refused));
      continue;
    }
    const preview = spawnSync("sh", ["-c", 'node=$1; cli=$2; cotal() { "$node" "$cli" "$@"; }; pnpm() { "$@"; }; eval "$3"', "sh", process.execPath, BIN, command], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    check("the printed retry previews the requested store in the owning project without removing anything",
      preview.status === 0 && preview.stdout.includes(`would remove ${flags.length ? customStore : ".cotal/nats"} (JetStream store:`) && preview.stdout.includes("dry run - nothing was removed") && existsSync(data), preview.stdout + preview.stderr);
  }
  const restore = run(["clean", "restore-fallback", "--attempt=-example", "--force", "--discard-history"], linked);
  check("linked restore cleanup keeps the attempt and force options in the retry",
    restore.status === 2 && retry(restore)?.[1]?.endsWith(" clean restore-fallback --attempt=-example --force --discard-history") === true, shown(restore));
  rmSync(defaultStore, { recursive: true });
}
rmSync(linked, { recursive: true, force: true });
// The project's .cotal moved to another folder and linked back. Through the link each folder seems to
// hold the journal, so both used to name the other. Both now name moving the records back.
{
  const holder = `${root}-holder`, link = join(root, ".cotal"), moved = join(holder, ".cotal");
  mkdirSync(holder);
  renameSync(link, moved);
  symlinkSync(moved, link);
  const listing = () => JSON.stringify([readdirSync(moved).sort(), readFileSync(join(moved, "stack-controller.json"), "utf8")]);
  const before = listing();
  const back = `move the records back to the folder the stack started in: rm ${link}, which removes only the link, then mv ${moved} ${link}, which keeps the history`;
  const rootUp = run(["up", "--json"], root), holderUp = run(["up", "--json"], holder), rootStatus = run(["status", "--json"], root);
  const adopt = run(["space", "create", "la07", "--adopt", "--json"], holder);
  const after = listing();
  rmSync(link);
  renameSync(moved, link);
  rmSync(holder, { recursive: true, force: true });
  check("up in the folder whose .cotal was moved and linked back names moving the records back, not the folder it links to",
    rootUp.status === 2 && rootUp.envelope?.error?.code === "CONFLICT" && rootUp.envelope.error.remedy === `${back}; then run \`cotal up\` again`, shown(rootUp));
  check("up where the records were moved says they were moved there from the project and names the same step, not that folder",
    holderUp.status === 2 && holderUp.envelope?.error?.code === "CONFLICT"
      && holderUp.envelope.error.message === `this folder's stack journal was recorded at ${root}, whose .cotal is a link to this folder's .cotal, so these records were moved here from there; a controller stack runs only from the folder it started in`
      && holderUp.envelope.error.remedy === `${back}; then use the stack from ${root}`, shown(holderUp));
  check("status in the project names the same step", (rootStatus.envelope?.result?.hints ?? []).includes(back), shown(rootStatus));
  check("space create --adopt where the records were moved refuses and names the same step",
    adopt.status === 2 && adopt.envelope?.error?.remedy === back, shown(adopt));
  check("nothing was written through the link or in the folder the records were moved to", after === before);
}
// clean and reset read and remove nothing through a .cotal link, dry runs included. In a subfolder of
// the project whose .cotal leads nowhere, clean is not passed over to the project's records above it.
{
  check("rig: prepare la07 at its root again", run(["space", "create", "la07", "--json"]).status === 0);
  const holder = `${root}-holder`, link = join(root, ".cotal"), moved = join(holder, ".cotal");
  mkdirSync(holder);
  renameSync(link, moved);
  symlinkSync(moved, link);
  const listing = (dir: string) => JSON.stringify([readdirSync(dir).sort(), readFileSync(join(dir, "stack-controller.json"), "utf8")]);
  const before = listing(moved);
  const back = `move the records back to the folder the stack started in: rm ${link}, which removes only the link, then mv ${moved} ${link}, which keeps the history; then run it again`;
  const verbs = [["clean", "all", "--dry-run"], ["clean", "store", "--force"], ["reset", "store", "la07", "--dry-run"], ["reset", "space", "la07", "--yes"]];
  // clean writes no envelope, so its refusal is read from stderr.
  const refused = verbs.map((words) => ({ words, r: run(words[0] === "reset" ? [...words, "--json"] : words, root) }));
  const after = listing(moved);
  rmSync(link);
  renameSync(moved, link);
  rmSync(holder, { recursive: true, force: true });
  for (const { words, r } of refused) {
    const verb = words[0] === "reset" ? `reset ${words[1]}` : "clean";
    check(`${words.join(" ")} through the moved and linked .cotal refuses CONFLICT, exit 2, names moving the records back and removes nothing`,
      refusedWith(r, "CONFLICT", `${link} is a link to ${moved}, and ${verb} reads and removes nothing through a link; nothing was removed`, back), shown(r));
  }
  check("nothing was removed through the link", after === before);
  const sub = join(root, "sub"), nowhere = join(root, "nowhere", ".cotal");
  mkdirSync(sub);
  symlinkSync(nowhere, join(sub, ".cotal"));
  const project = listing(link);
  const cleans = [run(["clean", "store", "--dry-run"], sub), run(["clean", "all", "--force"], sub)];
  const kept = listing(link);
  rmSync(sub, { recursive: true, force: true });
  check("clean in a subfolder whose .cotal leads nowhere refuses TARGET_NOT_FOUND, exit 2, naming the link, dry run and apply",
    cleans.every((r) => refusedWith(r, "TARGET_NOT_FOUND", `${join(sub, ".cotal")} links to ${nowhere}, which does not exist, and clean reads and removes nothing through a link; nothing was removed`, "remove the link, then run it again where the records it should remove are")), cleans.map(shown));
  check("...and the project's records above it are untouched", kept === project);
  check("rig: forget la07", run(["space", "forget", "la07", "--json"]).status === 0);
}
// A link to a folder that is no project's .cotal, and a link that leads nowhere, which the walk to a
// root passes over.
{
  const empty = `${root}-empty`, toEmpty = `${root}-to-empty`, dangling = `${root}-dangling folder`, nowhere = join(`${root}-nowhere`, ".cotal");
  for (const dir of [empty, toEmpty, dangling]) mkdirSync(dir);
  symlinkSync(empty, join(toEmpty, ".cotal"));
  symlinkSync(nowhere, join(dangling, ".cotal"));
  const emptyUp = run(["up", "--json"], toEmpty);
  check("up where .cotal links to a folder that is no project's .cotal names only removing the link",
    emptyUp.status === 2 && emptyUp.envelope?.error?.code === "CONFLICT" && (emptyUp.envelope.error.message ?? "").startsWith(`${join(toEmpty, ".cotal")} is a link to ${empty}, `) && emptyUp.envelope.error.remedy === `remove the link and prepare this folder with \`cotal space create <space> --root ${toEmpty}\``, shown(emptyUp));
  const danglingUp = run(["up", "--json"], dangling), danglingDown = runLinkedDown(["down", "--dry-run", "--json"], dangling), danglingStatus = run(["status", "--json"], dangling);
  const nowhereRefused = (r: ReturnType<typeof run>, effect: string, remedy: string) => r.status === 2 && r.envelope?.error?.code === "TARGET_NOT_FOUND"
    && r.envelope.error.message === `${join(dangling, ".cotal")} links to ${nowhere}, which does not exist; nothing was ${effect}` && r.envelope.error.remedy === remedy;
  check("up where .cotal leads nowhere refuses TARGET_NOT_FOUND, naming the link and where it leads, not the home .cotal",
    nowhereRefused(danglingUp, "started", `remove the link and prepare this folder with \`cotal space create <space> --root '${dangling}'\``), shown(danglingUp));
  check("down --dry-run there refuses the same way", nowhereRefused(danglingDown, "stopped", "remove the link, then run `cotal down` again"), shown(danglingDown));
  check("status there warns COTAL_DIR_DANGLING with the next step and exits 4",
    danglingStatus.status === 4 && (danglingStatus.envelope?.warnings ?? []).some((w) => w.code === "COTAL_DIR_DANGLING" && w.message === `this folder's .cotal links to ${nowhere}, which does not exist, so this folder has no records of its own; remove the link and prepare this folder with \`cotal space create <space> --root '${dangling}'\``), shown(danglingStatus));
  const emptyStatus = run(["status", "--json"], toEmpty), emptyHints = emptyStatus.envelope?.result?.hints ?? [];
  check("status there names the same refusal and next step, and not cotal up",
    emptyStatus.status === 4 && (emptyStatus.envelope?.result?.selected?.message ?? "").startsWith(`${join(toEmpty, ".cotal")} is a link to ${empty}, and a stack runs only from a folder whose .cotal is its own directory, so `)
      && emptyHints.includes(`remove the link and prepare this folder with \`cotal space create <space> --root ${toEmpty}\``) && !emptyHints.some((hint) => hint.includes("to start one")), shown(emptyStatus));
  check("nothing was written through either link", readdirSync(empty).length === 0 && !existsSync(`${root}-nowhere`));
  for (const dir of [empty, toEmpty, dangling]) rmSync(dir, { recursive: true, force: true });
}

// space create in a copy refuses, and names --adopt where the copy may take the journal over.
{
  const original = run(["space", "create", "la07", "--adopt", "--json"], copy);
  check("--adopt in a copy whose original still holds the journal refuses CONFLICT and writes nothing",
    original.status === 2 && original.envelope?.error?.code === "CONFLICT" && original.envelope.error.message === `${root} still holds the stack journal of "la07", so this folder is a copy of a stack that runs from there; it was not adopted and nothing was written` && original.envelope.error.remedy === `use the stack from ${root}, which holds it` && (JSON.parse(readFileSync(join(copy, ".cotal", "stack-controller.json"), "utf8")) as { root: string }).root === root, shown(original));
  // A copy from another machine: the folder its journal names holds no journal on this one.
  const away = `${root}-away`, brought = `${root}-brought`;
  spawnSync("cp", ["-a", root, brought]);
  const path = join(brought, ".cotal", "stack-controller.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), broker: { storeDir: join(root, ".cotal", "nats") } }, null, 2) + "\n", { mode: 0o600 });
  renameSync(root, away);
  const command = `${launcher} space create la07 --adopt --root ${brought}`;
  const plain = run(["space", "create", "la07", "--json"], brought);
  check("space create there without --adopt refuses CONFLICT, exit 2, naming the --adopt command",
    plain.status === 2 && plain.envelope?.error?.code === "CONFLICT" && plain.envelope.error.remedy === command, shown(plain));
  const status = run(["status", "--json"], brought), up = run(["up", "--json"], brought);
  check("status there names the same step as up, which adopts it",
    up.status === 2 && (up.envelope?.error?.remedy ?? "").startsWith(`adopt it with \`${command}\`;`) && (status.envelope?.result?.hints ?? []).includes(up.envelope?.error?.remedy ?? "-"), { status: shown(status), up: shown(up) });
  const adopted = run(["space", "create", "la07", "--adopt", "--json"], brought);
  const journal = JSON.parse(readFileSync(path, "utf8")) as { root: string; space: string; server: string; broker?: { storeDir: string }; members: { instanceId: string | null; state: string }[] };
  renameSync(away, root);
  check("--adopt prepares the space and rewrites the journal to name this folder, its store under it, with no member started",
    adopted.status === 0 && journal.root === brought && journal.space === "la07" && journal.server === RECORDED && journal.broker?.storeDir === join(brought, ".cotal", "nats") && journal.members.every((m) => m.instanceId === null && m.state === "not-attempted"), { adopted: shown(adopted), journal });
  const preparedThere = run(["status", "--json"], brought);
  check("the space is then prepared there, to start with cotal up", (preparedThere.envelope?.result?.selected?.message ?? "").includes(`"la07" is prepared but not started`), shown(preparedThere));
  check("rig: forget the adopted space", run(["space", "forget", "la07", "--json"], brought).status === 0);
  rmSync(brought, { recursive: true, force: true });
}
// A journal recorded in a folder whose path held a tab, before up refused such a path, and then renamed.
{
  const renamed = `${root}-renamed`, path = join(renamed, ".cotal", "stack-controller.json");
  spawnSync("cp", ["-a", root, renamed]);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), root: `${root}\tx` }, null, 2) + "\n", { mode: 0o600 });
  const up = run(["up", "--json"], renamed);
  check("up there refuses CONFLICT and names only the adopt command, since up refuses the recorded path",
    up.status === 2 && up.envelope?.error?.code === "CONFLICT" && (up.envelope.error.message ?? "").includes("so this folder was moved from there") && up.envelope.error.remedy === readRemedy(`to run it from this folder, adopt it with \`cotal space create la07 --adopt --root ${renamed}\`; \`cotal up\` refuses the recorded folder, whose path holds a control character or a bidirectional formatting mark`), shown(up));
  const adopted = run(["space", "create", "la07", "--adopt", "--json"], renamed);
  check("--adopt there rewrites the journal to name this folder", adopted.status === 0 && (JSON.parse(readFileSync(path, "utf8")) as { root: string }).root === renamed, shown(adopted));
  check("rig: forget the adopted space", run(["space", "forget", "la07", "--json"], renamed).status === 0);
  rmSync(renamed, { recursive: true, force: true });
}
writeFileSync(join(copy, ".cotal", "stack-controller.json"), JSON.stringify({ schemaVersion: 1, kind: "cotal-stack-controller", root: copy, space: "la07" }) + "\n", { mode: 0o600 });
const malformed = run(["up", "--json"], copy);
check("a malformed journal is still SCHEMA_INVALID, and its remedy names the journal's own path",
  malformed.status === 1 && malformed.envelope?.error?.code === "SCHEMA_INVALID" && (malformed.envelope.error.remedy ?? "").includes(join(copy, ".cotal", "stack-controller.json")) && !(malformed.envelope.error.remedy ?? "").includes("<root>"), shown(malformed));
rmSync(copy, { recursive: true, force: true });

// A legacy root has no journal, and its `down` drops the registration that named its broker. The
// broker configuration its last start rendered stays, so a one-shot names that address and the bare
// `cotal up` that starts it there again, and never dials the default one.
const legacy = realpathSync(mkdtempSync(join(home, "legacy-")));
mkdirSync(join(legacy, ".cotal"), { mode: 0o700 });
writeFileSync(join(legacy, ".cotal", "server-open.conf"), "# Generated by `cotal up` - do not edit by hand.\nhost: 127.0.0.1\nport: 24712\n", { mode: 0o600 });
for (const command of ["whoami", "ps", "who", "endpoints"]) {
  const r = run([command, "--json"], legacy);
  check(`${command} in a stopped legacy root refuses as not started, exit 2`, r.status === 2 && r.envelope?.outcome === "refused" && r.envelope.error?.code === "TARGET_UNAVAILABLE", shown(r));
  const cmd = command === "whoami" || command === "ps" ? launcher : "cotal";
  check(`${command} names the address its last start configured and the bare up`, (r.envelope?.error?.message ?? "").includes("last ran at nats://127.0.0.1:24712") && r.envelope?.error?.remedy === `start it again with \`${cmd} up\` in ${legacy}`, r.envelope?.error);
  check(`${command} in a stopped legacy root names no default broker address`, noDefault(r), shown(r));
}
// `watch` refuses that target like every other read. It used to end on one red line with exit 1,
// with no mesh heading and no next step, because it took the exiting connect helper while `history`,
// `channel` and `chat` in the same folder threw theirs and got the classified report. Asserted
// against `history` in the same root, so the two cannot drift apart again.
{
  // `history` is the sibling read whose answer this one must equal, so its refusal is the
  // expectation rather than a copy of the sentence, which the two could drift apart from.
  const read = run(["history", "--json"], legacy);
  const expected = read.envelope?.error;
  const watched = run(["watch"], legacy);
  check("the sibling read refuses this target under a classified code", read.status === 2 && expected?.code !== undefined && expected.message !== undefined && expected.remedy !== undefined, shown(read));
  check("watch in a stopped legacy root refuses with that same code, message and next step, exit 2",
    refusedWith(watched, expected?.code ?? "", expected?.message ?? "", expected?.remedy ?? ""), shown(watched));
  // Byte-identical to the sibling's own report, so whatever that report carries in a given root —
  // its mesh heading where a space resolved, its fields, its Next — this one carries too.
  const readText = run(["history"], legacy);
  check("watch's report is the one history prints in that root, to the byte",
    watched.status === readText.status && watched.stderr === readText.stderr && watched.stdout === readText.stdout, { watch: shown(watched), history: shown(readText) });
  // The stream form carries the same code and next step, in place of the generic observer sentence.
  const streamed = run(["watch", "--json"], legacy);
  const records = streamed.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; data: { code?: string; message?: string; remedy?: string } });
  check("watch --json reports that refusal in its error record, under its own code, ahead of end",
    streamed.status === 2 && records[0]?.type === "error" && records[0].data.code === expected?.code && records[0].data.message === expected?.message && records[0].data.remedy === expected?.remedy && records[1]?.type === "end", shown(streamed));
}

// With another space selected the stopped stack does not capture the command: a folder's space is
// the target there only while it runs, so the selection is, and nothing reaches the legacy address.
// `status` names what this folder holds and the `cotal up` that starts it.
{
  const elsewhere = realpathSync(mkdtempSync(join(home, "selected-")));
  const record = join(home, ".cotal", "meshes", `space.${Buffer.from("sel").toString("hex")}.json`);
  mkdirSync(join(home, ".cotal", "meshes"), { recursive: true, mode: 0o700 });
  writeFileSync(record, JSON.stringify({ space: "sel", server: "nats://127.0.0.1:24713", root: elsewhere, mode: "open", origin: "up", ts: new Date().toISOString() }) + "\n", { mode: 0o600 });
  writeFileSync(join(home, ".cotal", "current-mesh"), "sel\n", { mode: 0o600 });
  for (const command of ["ps", "who", "send"]) {
    const r = run(command === "send" ? ["send", "-c", "general", "probe", "--json"] : [command, "--json"], legacy);
    check(`${command} in a stopped legacy root with another space selected targets the selection, not the stopped stack`,
      r.envelope?.target?.space === "sel" && !(r.envelope?.error?.message ?? "").includes("24712"), shown(r));
  }
  // This root rendered an OPEN broker configuration, which records no space name, so there is no
  // space to name under the heading: the folder's own `up` and `down` name its address instead.
  const legacyStatus = run(["status"], legacy);
  check("status there reports the selection, and names no space for a folder whose stopped stack records none",
    /^Mesh: sel$/m.test(legacyStatus.stdout) && !/this folder holds/.test(legacyStatus.stdout) && noDefault(legacyStatus), shown(legacyStatus));
  rmSync(record);
  rmSync(join(home, ".cotal", "current-mesh"));
  rmSync(elsewhere, { recursive: true, force: true });
}
// A legacy broker with several accounts does not identify a single stopped folder space.
{
  const project = realpathSync(mkdtempSync(join(home, "legacy-multi-")));
  const auth = join(project, ".cotal", "auth");
  mkdirSync(auth, { recursive: true, mode: 0o700 });
  writeFileSync(join(auth, "server.conf"), "host: 127.0.0.1\nport: 24714\n", { mode: 0o600 });
  const accountFile = (space: string) => join(auth, `account.${Buffer.from(space).toString("hex")}.json`);
  for (const space of ["a", "b"])
    writeFileSync(accountFile(space), JSON.stringify({ space, account: { pub: "P", jwt: "J", signingSeed: "S", signingPub: "SP" } }), { mode: 0o600 });

  const elsewhere = mkdtempSync(join(home, "legacy-multi-selected-"));
  const selection = join(home, ".cotal", "current-mesh");
  const record = join(home, ".cotal", "meshes", `space.${Buffer.from("alpha").toString("hex")}.json`);
  mkdirSync(join(home, ".cotal", "meshes"), { recursive: true, mode: 0o700 });
  writeFileSync(record, JSON.stringify({ space: "alpha", server: "nats://127.0.0.1:24713", root: elsewhere, mode: "open", origin: "manual", ts: new Date().toISOString() }), { mode: 0o600 });
  try {
    const bare = run(["whoami", "--json"], project);
    check("a legacy root with two accounts still refuses an unselected target",
      bare.status === 2 && bare.envelope?.error?.code === "TARGET_AMBIGUOUS" && bare.envelope.error.remedy?.includes("--space") === true, shown(bare));

    const supervisor = run(["supervise"], project);
    check("supervise refuses an unselected legacy tenant with a typed code and an explicit-space remedy",
      supervisor.status === 2 && /Code:\s+TARGET_AMBIGUOUS/.test(supervisor.stderr) &&
      supervisor.stderr.includes(project) && supervisor.stderr.includes("--space"), shown(supervisor));

    const use = run(["use", "alpha", "--json"], project);
    check("use selects the registered space without naming a folder tenant",
      use.status === 0 && use.envelope?.result?.current === "alpha" && use.envelope.result.folder === null, shown(use));

    for (const source of ["explicit", "adopted"]) {
      if (source === "adopted") writeFileSync(`${selection}.adopted`, "alpha", { mode: 0o600 });
      const identity = run(["whoami", "--json"], project);
      check(`whoami honors the ${source} selection without reporting a stopped folder tenant`,
        identity.status === 0 && identity.envelope?.target?.space === "alpha" && !identity.envelope.warnings?.some((w) => w.code === "FOLDER_SPACE_NOT_RUNNING"), shown(identity));
    }

    const localRecord = join(home, ".cotal", "meshes", "space.61.json");
    writeFileSync(localRecord, JSON.stringify({ space: "a", server: "nats://127.0.0.1:24714", root: project, mode: "open", origin: "manual", ts: new Date().toISOString() }), { mode: 0o600 });
    try {
      const status = run(["status", "--space", "a", "--json"], project);
      check("status --space targets the named and registered tenant in a multi-account legacy folder",
        (status.status === 0 || status.status === 4) && status.envelope?.target?.space === "a" &&
        status.envelope.result?.selected?.resolved === true && status.envelope.result.selected.space === "a", shown(status));
    } finally { rmSync(localRecord); }

    writeFileSync(selection, "previous\n", { mode: 0o600 });
    const previous = readFileSync(selection, "utf8");
    rmSync(accountFile("b"));
    writeFileSync(accountFile("a"), "{", { mode: 0o600 });
    const corrupt = run(["use", "alpha", "--json"], project);
    check("use reports a typed refusal and a repair for an unreadable legacy account without changing the saved selection",
      corrupt.status === 2 && corrupt.envelope?.error?.code === "DEPENDENCY_UNAVAILABLE" &&
      corrupt.envelope.error.message.includes(project) && corrupt.envelope.error.remedy?.includes(accountFile("a")) === true &&
      readFileSync(selection, "utf8") === previous, shown(corrupt));
  } finally {
    for (const path of [record, selection, `${selection}.adopted`]) rmSync(path, { force: true });
  }
}

// A legacy root holding a space's records while this machine registers that space for ANOTHER
// folder: a copy of that folder, the folder a later `up` took the name over from, or this folder
// moved out of its recorded path. The legacy launcher writes no journal, so the registration is the
// only record that names where the stack runs. Reads named this root's own last address and sent
// the operator to `cotal up` here, which then refuses the name or takes it over. They now name that
// folder and the step that reaches it, and a bare `down` says the folder holds records, not a stack.
{
  const legacyAuth = realpathSync(mkdtempSync(join(home, "legacy-auth-")));
  const key = Buffer.from("lg01").toString("hex");
  mkdirSync(join(legacyAuth, ".cotal", "auth"), { recursive: true, mode: 0o700 });
  writeFileSync(join(legacyAuth, ".cotal", "auth", "server.conf"), "# Generated by `cotal up` - do not edit by hand.\nhost: 127.0.0.1\nport: 24714\n", { mode: 0o600 });
  writeFileSync(join(legacyAuth, ".cotal", "auth", `account.${key}.json`), JSON.stringify({ space: "lg01", account: { pub: "P", jwt: "J", signingSeed: "S", signingPub: "SP" } }) + "\n", { mode: 0o600 });
  const lastRan = `the mesh "lg01" in ${legacyAuth} last ran at nats://127.0.0.1:24714`;
  const ownUp = `start it again with \`${launcher} up\` in ${legacyAuth}`;
  const record = join(home, ".cotal", "meshes", `space.${key}.json`);
  mkdirSync(join(home, ".cotal", "meshes"), { recursive: true, mode: 0o700 });
  const registerAt = (at: string, origin: string) =>
    writeFileSync(record, JSON.stringify({ space: "lg01", server: "nats://127.0.0.1:24715", root: at, mode: "auth", origin, ts: new Date().toISOString() }) + "\n", { mode: 0o600 });

  // Control: with the space registered nowhere, the root is one whose own stack is merely stopped.
  const alone = run(["ps", "--json"], legacyAuth);
  check("control: a legacy root no registration names keeps its own address and its own cotal up",
    refusedWith(alone, "TARGET_UNAVAILABLE", `${lastRan}, and no space is registered for it here`, ownUp), shown(alone));

  const reference = join(home, "import.json");
  writeFileSync(reference, JSON.stringify({ schemaVersion: 1, space: "lg01", endpoint: "example.offline" }));
  const add = ["endpoint", "add", "offline", "--file", reference, "--json"];
  const unregistered = run(add, legacyAuth);
  check("a stopped project's endpoint import names its recorded space and an offline retry",
    unregistered.status === 2 && unregistered.envelope?.error?.code === "TARGET_UNAVAILABLE" &&
    unregistered.envelope.error.message.includes(lastRan) && unregistered.envelope.error.remedy?.includes("space create <space> --root .") === true &&
    unregistered.envelope.error.remedy.includes("--space <space>"), shown(unregistered));
  // The recorded folder is still there, so the stack runs from it. A copy and a folder whose name a
  // later `up` took over read the same, because nothing on disk tells the two apart.
  const holder = realpathSync(mkdtempSync(join(home, "holder-")));
  registerAt(holder, "up");
  const copiedImport = run(add, legacyAuth);
  check("an import in a copy does not suggest preparing the space in that copy", copiedImport.status === 2 &&
    !(copiedImport.envelope?.error?.remedy ?? "").includes("space create"), shown(copiedImport));
  const useHolder = `use the stack from ${holder}, where "lg01" is registered`;
  for (const command of ["ps", "who", "whoami", "endpoints"]) {
    const r = run([command, "--json"], legacyAuth);
    check(`${command} in a legacy copy names the folder "lg01" is registered for, and the stack there`,
      refusedWith(r, "TARGET_UNAVAILABLE", `${lastRan}, and "lg01" is registered for ${holder}, not for this folder`, useHolder), shown(r));
    check(`${command} there still names no default broker address`, noDefault(r), shown(r));
  }
  const preview = run(["spawn", "--dry-run", "--json"], legacyAuth);
  check("spawn --dry-run there carries that sentence and the same next step, not only that no target resolved",
    preview.status === 2 && (preview.envelope?.error?.message ?? "").includes(`"lg01" is registered for ${holder}, not for this folder`) && preview.envelope?.error?.remedy === useHolder, shown(preview));
  sandbox(legacyAuth);
  const stop = runDown(["down", "--yes", "--json"], legacyAuth);
  check("a bare down there refuses CONFLICT, says the folder holds records and no stack of its own, and names the same step",
    refusedWith(stop, "CONFLICT", `this folder holds the records of "lg01", which is registered for ${holder}, not for this folder, so there is no stack here to stop`, useHolder), shown(stop));
  // A bare up does not take the name over from the folder it is registered for, as down there does not
  // stop it. Its legacy launcher has no JSON receipt, so --json starts nothing whichever refusal runs.
  const start = run(["up", "--json"], legacyAuth);
  check("a bare up there refuses CONFLICT rather than take the name over, and names the same step",
    refusedWith(start, "CONFLICT", `this folder holds the records of "lg01", which is registered for ${holder}, not for this folder, so up did not start it here`, useHolder), shown(start));
  // Its store may be the only copy of that space's history, so clean refuses there as the reads do.
  const store = join(legacyAuth, ".cotal", "nats", "jetstream");
  mkdirSync(store, { recursive: true });
  const cleans = [run(["clean", "store", "--dry-run"], legacyAuth), run(["clean", "store", "--force"], legacyAuth), run(["clean", "all", "--force"], legacyAuth)];
  check("clean store and clean all there, dry run included, refuse TARGET_UNAVAILABLE as the reads do, and the store stays",
    cleans.every((r) => refusedWith(r, "TARGET_UNAVAILABLE", `${lastRan}, and "lg01" is registered for ${holder}, not for this folder; nothing was removed`, useHolder)) && existsSync(store), cleans.map(shown));
  // A copy of a running project copies its pidfiles, which name the original's live processes. The
  // refusal comes before the liveness check, whose `cotal down` refuses here.
  writeFileSync(join(legacyAuth, ".cotal", "nats.pid"), `${process.pid}\n`, { mode: 0o600 });
  const runningClean = run(["clean", "store", "--force"], legacyAuth);
  rmSync(join(legacyAuth, ".cotal", "nats.pid"));
  check("clean store in a copy whose pidfile names a live process still refuses TARGET_UNAVAILABLE naming the holder, not cotal down",
    refusedWith(runningClean, "TARGET_UNAVAILABLE", `${lastRan}, and "lg01" is registered for ${holder}, not for this folder; nothing was removed`, useHolder) && existsSync(store), shown(runningClean));
  const storedStatus = run(["status", "--json"], legacyAuth);
  check("status there does not offer clean store, which refuses there",
    storedStatus.envelope !== undefined && !(storedStatus.envelope.result?.hints ?? []).some((hint) => hint.includes("clean store")), shown(storedStatus));
  const ps = run(["ps"], legacyAuth), psJson = run(["ps", "--json"], legacyAuth);
  check("ps there heads its refusal with the space the folder's records name, and carries it as target.space",
    ps.status === 2 && /^Mesh: lg01$/m.test(ps.stdout + ps.stderr) && psJson.envelope?.target?.space === "lg01", { text: shown(ps), json: shown(psJson) });
  // Another space selected does not release the folder to it: "lg01" is not a stopped space of this
  // folder that its `cotal up` restarts, so the reads still name the folder it is registered for, and
  // `space show` does not show it as this folder's.
  {
    check("rig: sel07 is selected again", run(["use", "sel07"], legacyAuth).status === 0);
    const r = run(["ps", "--json"], legacyAuth), text = run(["who"], legacyAuth), shownHere = run(["space", "show"], legacyAuth);
    check("ps in a legacy copy targets the explicit selection",
      selectedRefusal(r), shown(r));
    check("who there names no stopped space of this folder and no cotal up that would restart it",
      refusedWith(text, "TARGET_UNAVAILABLE", 'no broker answered at nats://127.0.0.1:24712 from this machine; "sel07" is still registered here', 'check the address and connection to the host; start the broker there if it is stopped. To unregister this space, run `cotal space forget sel07`') && !/this folder holds|restart it with `cotal up`/.test(text.stdout + text.stderr), shown(text));
    check("space show there shows the selection, not \"lg01\" as this folder's stopped space",
      shownHere.status === 0 && /^ {2}space: +sel07 \(selected\)$/m.test(shownHere.stdout) && !/lg01/.test(shownHere.stdout), shown(shownHere));
    // A copy and a folder whose name a later `up` took over hold the same records, so both are named
    // as `up` and `down` there name them.
    const holds = `this folder holds the records of "lg01", which is registered for ${holder}`;
    const entry = run([], legacyAuth), status = run(["status"], legacyAuth), statusJson = run(["status", "--json"], legacyAuth);
    check("bare cotal there names the records the folder holds and the folder they are registered for, with the step the reads name",
      entry.status === 0 && /^sel07 · /m.test(entry.stdout) && entry.stdout.includes(`\n${holds}; ${useHolder}\n`) && !/Start this folder's space/.test(entry.stdout), shown(entry));
    check("status in a legacy copy reports the explicit selection",
      statusOnSelection(status, statusJson), { text: status.stdout.slice(0, 1400), json: statusJson.envelope?.result?.selected });
    check("rig: the selection is cleared again", run(["use", "--clear"], legacyAuth).status === 0);
  }

  // A registration added by hand names a broker this machine does not start, so it never stands for
  // a stack the operator can reach by changing folder: the root keeps its own `cotal up`.
  registerAt(holder, "manual");
  const manual = run(["ps", "--json"], legacyAuth);
  check("a hand-added registration elsewhere does not redirect the folder",
    refusedWith(manual, "TARGET_UNAVAILABLE", `${lastRan}, and no space is registered for it here`, ownUp), shown(manual));

  // The recorded folder is gone, so this folder was moved out of it, and only moving back makes
  // that path exist again for a command to run there.
  const gone = realpathSync(mkdtempSync(join(home, "gone-")));
  rmSync(gone, { recursive: true, force: true });
  registerAt(gone, "up");
  const moved = run(["ps", "--json"], legacyAuth);
  check("a legacy root whose recorded folder no longer exists is told to move back there, not to start one here",
    refusedWith(moved, "TARGET_UNAVAILABLE", `${lastRan}, and "lg01" is registered for ${gone}, not for this folder`, `move this folder back to ${gone}, then run the command again there`), shown(moved));
  // Naming the space gives the read's refusal too, not a missing seed under the gone folder (#7315).
  // From a folder that holds none of its records the move cannot be seen, so the refusal says the
  // registered folder no longer exists and names moving it back or forgetting the space (#7318).
  for (const command of [["send", "--space", "lg01", "-c", "general", "hi"], ["history", "--space", "lg01", "general"]]) {
    const here = run([...command, "--json"], legacyAuth), elsewhere = run([...command, "--json"], holder);
    check(`${command[0]} --space lg01 in that moved folder names the move and the way back, not a missing seed`,
      refusedWith(here, "TARGET_UNAVAILABLE", `${lastRan}, and "lg01" is registered for ${gone}, not for this folder`, `move this folder back to ${gone}, then run the command again there`), shown(here));
    check(`${command[0]} --space lg01 from another folder says the registered folder no longer exists and names space forget`,
      refusedWith(elsewhere, "TARGET_UNAVAILABLE", `mesh "lg01" is registered for ${gone}, which no longer exists`, `if that folder was moved or renamed, move it back to ${gone} and run the command again; otherwise forget the space with \`cotal space forget lg01\``), shown(elsewhere));
  }
  run(["use", "sel07"], legacyAuth);
  const movedSelected = run(["ps", "--json"], legacyAuth);
  const movedEntry = run([], legacyAuth), movedStatusText = run(["status"], legacyAuth), movedStatusSelected = run(["status", "--json"], legacyAuth);
  run(["use", "--clear"], legacyAuth);
  check("a moved legacy folder targets the explicit selection",
    selectedRefusal(movedSelected), shown(movedSelected));
  {
    const holds = `this folder holds the records of "lg01" and was moved from ${gone}`, back = `move this folder back to ${gone}, then run the command again there`;
    check("bare cotal in that moved legacy folder says it was moved from the recorded folder, with the same step",
      movedEntry.status === 0 && /^sel07 · /m.test(movedEntry.stdout) && movedEntry.stdout.includes(`\n${holds}; ${back}\n`), shown(movedEntry));
    check("status in a moved legacy folder reports the explicit selection",
      statusOnSelection(movedStatusText, movedStatusSelected), { text: movedStatusText.stdout.slice(0, 1400), json: movedStatusSelected.envelope?.result?.selected });
  }
  // A moved folder's bare up no longer takes the name over: it names moving back, and the --space that
  // takes the name over to run the stack from here, since that folder is gone and its broker is silent.
  const movedStart = run(["up", "--json"], legacyAuth);
  check("a bare up in a moved legacy folder refuses CONFLICT, naming moving back or the --space takeover",
    refusedWith(movedStart, "CONFLICT", `this folder holds the records of "lg01", which is registered for ${gone}, not for this folder, so up did not start it here`, `move this folder back to ${gone}, then run the command again there; or, to run it from this folder, take the name over with \`cotal up --space lg01\``), shown(movedStart));
  const movedCleans = [run(["clean", "store", "--dry-run"], legacyAuth), run(["clean", "store", "--force"], legacyAuth)];
  const movedStatus = run(["status", "--json"], legacyAuth);
  check("clean store in a moved legacy folder refuses and keeps the store, and status there does not offer it",
    movedCleans.every((r) => refusedWith(r, "TARGET_UNAVAILABLE", `${lastRan}, and "lg01" is registered for ${gone}, not for this folder; nothing was removed`, `move this folder back to ${gone}, then run the command again there`)) && existsSync(store) &&
      movedStatus.envelope !== undefined && !(movedStatus.envelope.result?.hints ?? []).some((hint) => hint.includes("clean store")), { cleans: movedCleans.map(shown), status: shown(movedStatus) });
  // Control: the store is removable once the folder holds its own space's records again.
  rmSync(record);
  const ownClean = run(["clean", "store", "--dry-run"], legacyAuth);
  check("control: with lg01 registered nowhere, clean store's dry run there would remove the store",
    ownClean.status === 0 && ownClean.stdout.includes("would remove .cotal/nats"), shown(ownClean));
  registerAt(gone, "up");

  rmSync(record);
  rmSync(holder, { recursive: true, force: true });
  rmSync(legacyAuth, { recursive: true, force: true });
}

// A service instance record of a prepared space cut short, as an interrupted write leaves it, is named
// with its path and the move that sets it aside, and left as it is. Status warns about it and gives
// that step under Next, in place of `cotal up`. A definition of a service you added is named with its
// way out by service and its verbs. Any other saved record cut short keeps the plain refusal, with no
// step to move it.
{
  const prepared = realpathSync(mkdtempSync(join(home, "records-")));
  check("rig: prepare sr there", run(["space", "create", "sr", "--json"], prepared).status === 0);
  const control = run(["status", "--json"], prepared);
  check("control: status names no unreadable instance record", !(control.envelope?.warnings ?? []).some((w) => w.code === "SERVICE_INSTANCES_UNAVAILABLE"), shown(control));
  const instances = join(home, ".cotal", "services", Buffer.from("sr").toString("hex"), "instances");
  const file = join(instances, `${Buffer.from(randomUUID()).toString("hex")}.json`), cut = Buffer.from(`{\n  "recordVersion": 1,\n  "revision": "`);
  mkdirSync(instances, { recursive: true, mode: 0o700 });
  writeFileSync(file, cut, { mode: 0o600 });
  const message = `the saved local record ${file} is not valid JSON, as an interrupted write or a full disk can leave it; nothing was inferred from it and it was left as it is`;
  const remedy = `move it aside, as mv ${file} ${file}.old does; Cotal then no longer tracks the process it recorded, so stop that process yourself if it still runs`;
  const named = (r: ReturnType<typeof run>) => r.status === 1 && r.envelope?.error?.code === "SCHEMA_INVALID" && r.envelope.error.message === message && r.envelope.error.remedy === remedy && (r.envelope.target as { path?: string } | null)?.path === file;
  for (const args of [["service", "--space", "sr"], ["service", "list", "--space", "sr"]]) {
    const r = run([...args, "--json"], prepared);
    check(`${args.join(" ")} refuses SCHEMA_INVALID, exit 1, naming the record and the move that sets it aside`, named(r), shown(r));
  }
  // With no stack run here, down reads the space's records as a whole and names that service list as its step.
  sandbox(prepared);
  const down = runDown(["down", "--dry-run", "--json"], prepared);
  check("down --dry-run refuses SCHEMA_INVALID, its cause naming the record", down.status === 1 && down.envelope?.error?.code === "SCHEMA_INVALID" && (down.envelope.error as { cause?: { detail?: string } }).cause?.detail === message && down.envelope.error.remedy === "inspect them with `cotal service list --space sr`", shown(down));
  const status = run(["status", "--json"], prepared);
  check("status is partial and warns about the record with its way out", status.status === 4 && status.envelope?.outcome === "partial" && (status.envelope.warnings ?? []).some((w) => w.code === "SERVICE_INSTANCES_UNAVAILABLE" && w.message === `${message}; ${remedy}`), shown(status));
  const hints = status.envelope?.result?.hints ?? [];
  check("status gives that step under Next and no cotal up", hints.includes(remedy) && !hints.some((hint) => hint.includes("cotal up")), hints);
  check("the record is left as it was", readFileSync(file).equals(cut));
  renameSync(file, `${file}.old`);
  const moved = run(["service", "--space", "sr", "--json"], prepared);
  check("moved aside as the step says, service reads the space again", moved.status === 0 && moved.envelope?.outcome === "ok", shown(moved));
  check("…and status no longer warns about it", !(run(["status", "--json"], prepared).envelope?.warnings ?? []).some((w) => w.code === "SERVICE_INSTANCES_UNAVAILABLE"));
  // A definition of a service you added, cut short, is named by service and its verbs with its path,
  // the move that sets it aside and the add that saves it again. A stack member's keeps the plain refusal.
  {
    const definitions = join(home, ".cotal", "services", Buffer.from("sr").toString("hex"), "definitions");
    mkdirSync(definitions, { recursive: true, mode: 0o700 });
    const added = join(definitions, `${Buffer.from("echo").toString("hex")}.json`);
    writeFileSync(added, cut, { mode: 0o600 });
    const step = `move it aside, as mv ${added} ${added}.old does, then add the service again from its declaration with \`cotal service add echo --space sr --file <declaration>\``;
    const definitionMessage = `the saved local record ${added} is not valid JSON, as an interrupted write or a full disk can leave it; nothing was inferred from it and it was left as it is`;
    for (const args of [["service", "--space", "sr"], ["service", "show", "echo", "--space", "sr"], ["service", "stop", "echo", "--space", "sr", "--yes"]]) {
      const r = run([...args, "--json"], prepared);
      check(`a cut definition of a service you added: ${args.slice(0, args[1] === "--space" ? 1 : 2).join(" ")} refuses SCHEMA_INVALID, exit 1, naming the record, the move and the add`,
        r.status === 1 && r.envelope?.error?.code === "SCHEMA_INVALID" && r.envelope.error.message === definitionMessage && r.envelope.error.remedy === step && (r.envelope.target as { path?: string } | null)?.path === added, shown(r));
    }
    check("…and the definition record is left as it was", readFileSync(added).equals(cut));
    rmSync(added);
    const member = join(definitions, `${Buffer.from("stack-manager").toString("hex")}.json`);
    writeFileSync(member, cut, { mode: 0o600 });
    const r = run(["service", "--space", "sr", "--json"], prepared);
    check("a cut stack member's definition keeps the plain refusal and no step",
      r.status === 1 && r.envelope?.error?.code === "SCHEMA_INVALID" && r.envelope.error.message === "local record input is not valid UTF-8 JSON; document contents are not echoed" && r.envelope.error.remedy === undefined, shown(r));
    rmSync(member);
  }
  // Any other saved record cut short keeps the plain refusal and no step: an install, uninstall or
  // unit-action attempt, or a supervisor receipt, can be what holds a native step back.
  // `service` reads the attempts; down's census reads the receipts, and carries the refusal as its cause.
  for (const [family, args] of [["install-intents", ["service", "--space", "sr"]], ["uninstall-intents", ["service", "--space", "sr"]], ["unit-actions", ["service", "--space", "sr"]], ["supervisors", ["down", "--dry-run"]]] as const) {
    const dir = join(home, ".cotal", "services", Buffer.from("sr").toString("hex"), family);
    const record = join(dir, `${Buffer.from(randomUUID()).toString("hex")}.json`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(record, cut, { mode: 0o600 });
    const r = run([...args, "--json"], prepared);
    const error = r.envelope?.error as { code?: string; message?: string; remedy?: string; cause?: { detail?: string } } | undefined;
    check(`a cut ${family} record refuses ${args[0]} SCHEMA_INVALID with the plain refusal and no step to move it`,
      r.status === 1 && error?.code === "SCHEMA_INVALID" && (error.cause?.detail ?? error.message) === "local record input is not valid UTF-8 JSON; document contents are not echoed" && !(error.remedy ?? "").includes("mv ") && !`${r.stdout}${r.stderr}`.includes(record), shown(r));
    check(`…and the ${family} record is left as it was`, readFileSync(record).equals(cut));
    rmSync(record);
  }
  check("rig: forget sr", run(["space", "forget", "sr", "--json"], prepared).status === 0);
}

finish();
process.exit(process.exitCode ?? 0);
