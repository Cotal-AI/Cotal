/**
 * `cotal up` in a fresh folder under an ancestor holding an empty `.cotal` must not adopt that
 * ancestor as the project root: a first `up` keeps the invoking folder as its root, matching the
 * home-folder carve-out and the no-ancestor baseline. An ancestor whose `.cotal` holds personas or a
 * channels file is a real project root and is still adopted, and `up` names an adopted root on stderr
 * before anything starts, never in --json. `up -f` and `up --restore` under an empty ancestor refuse
 * as they do under the home.
 *
 * Drives the built CLI with `--no-manager --json` on port 1 so `up` resolves and verifies its root
 * through the real entry point and stops at the retained-launcher presentation refusal with a
 * structured target root, without starting any broker or daemon.
 *
 * Run: pnpm smoke:up-ancestor-root
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel, smokeTelemetryOff } from "@cotal-ai/smoke-kit";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
const HOST_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "FORCE_COLOR" && k !== "NO_COLOR"),
);

interface UpEnvelope {
  outcome?: string;
  target?: { root?: string };
  error?: { code?: string };
}

let passed = 0;
let failed = 0;
const check = (label: string, cond: boolean): void => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.log(`  ✗ FAIL: ${label}`);
  }
};
const notReached = (label: string): void => {
  failed++;
  console.log(`  ✗ NOT REACHED: ${label}`);
};

const mkPrivate = (...dirs: string[]): void => {
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(dir, 0o700);
  }
};

const runUp = (caseDir: string, homeDir: string, workDir: string, space: string): { status: number | null; envelope: UpEnvelope | undefined } => {
  const xdg = join(caseDir, "xdg");
  mkPrivate(xdg);
  const res = spawnSync(
    process.execPath,
    [BIN, "up", "--space", space, "--server", "nats://127.0.0.1:1", "--no-manager", "--json"],
    {
      cwd: workDir,
      env: {
        ...HOST_ENV,
        ...smokeTelemetryOff,
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_CONFIG_HOME: xdg,
        COTAL_SKIP_CONNECTOR_SEED: "1",
        NO_COLOR: "1",
      },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  let envelope: UpEnvelope | undefined;
  try {
    envelope = JSON.parse(res.stdout ?? "") as UpEnvelope;
  } catch {
    envelope = undefined;
  }
  return { status: res.status, envelope };
};

/** Run `cotal <args>` from `workDir` with a private home, keeping stdout and stderr apart. */
const runCli = (caseDir: string, homeDir: string, workDir: string, args: string[]) => {
  const xdg = join(caseDir, "xdg");
  mkPrivate(xdg);
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: workDir,
    env: { ...HOST_ENV, ...smokeTelemetryOff, HOME: homeDir, USERPROFILE: homeDir, XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
  let envelope: (UpEnvelope & { error?: { code?: string; message?: string } }) | undefined;
  try { envelope = JSON.parse(res.stdout ?? ""); } catch { envelope = undefined; }
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", envelope };
};

/** A case folder with a private home, an ancestor and a fresh folder two levels below it. */
const layout = (name: string) => {
  const caseDir = join(scratch, name), homeDir = join(caseDir, "home"), ancDir = join(caseDir, "anc");
  const workDir = join(ancDir, "sub1", "sub2");
  mkPrivate(caseDir, homeDir, ancDir, join(ancDir, ".cotal"), join(ancDir, "sub1"), workDir);
  return { caseDir, homeDir, ancDir, workDir };
};

const SPLIT_LINE = "up is using this folder as its own project root, because the .cotal in a folder above it is empty. To use another prepared folder, run up with --root <dir>.";

const LABELS = {
  ancestor: "up in a fresh folder under a non-home ancestor with an empty .cotal selects the invoking folder, not the ancestor",
  home: "control: up in a fresh folder under a private home with an empty .cotal selects the invoking folder",
  none: "control: up in a fresh folder with no ancestor .cotal selects the invoking folder",
} as const;

if (!existsSync(BIN)) {
  notReached(LABELS.ancestor);
  notReached(LABELS.home);
  notReached(LABELS.none);
  emitSentinel({ passed, failed });
  process.exit(1);
}

const scratch = mkdtempSync(join(tmpdir(), "cotal-up-ancestor-root-"));
if (process.platform !== "win32") chmodSync(scratch, 0o700);

try {
  // Cell 1: non-home temp ancestor holding an empty `.cotal`, fresh subfolder two levels below.
  {
    const caseDir = join(scratch, "case-a");
    const homeDir = join(caseDir, "home");
    const ancDir = join(caseDir, "anc");
    const sub1 = join(ancDir, "sub1");
    const workDir = join(sub1, "sub2");
    mkPrivate(caseDir, homeDir, ancDir, join(ancDir, ".cotal"), sub1, workDir);
    const r = runUp(caseDir, homeDir, workDir, "anc-empty");
    const root = r.envelope?.target?.root;
    if (r.status !== 2 || r.envelope?.outcome !== "refused" || r.envelope.error?.code !== "UNSUPPORTED" || typeof root !== "string") {
      notReached(LABELS.ancestor);
    } else {
      check(
        LABELS.ancestor,
        realpathSync(root) === realpathSync(workDir) && readdirSync(join(ancDir, ".cotal")).length === 0,
      );
    }
  }

  // Cell 2: control — private HOME holding an empty `.cotal`, fresh subfolder two levels below.
  {
    const caseDir = join(scratch, "case-b");
    const homeDir = join(caseDir, "home");
    const workParent = join(homeDir, "work");
    const workDir = join(workParent, "proj");
    mkPrivate(caseDir, homeDir, join(homeDir, ".cotal"), workParent, workDir);
    const r = runUp(caseDir, homeDir, workDir, "anc-home");
    const root = r.envelope?.target?.root;
    if (r.status !== 2 || r.envelope?.outcome !== "refused" || r.envelope.error?.code !== "UNSUPPORTED" || typeof root !== "string") {
      notReached(LABELS.home);
    } else {
      check(
        LABELS.home,
        realpathSync(root) === realpathSync(workDir)
          && ["auth", "nats", "agents"].every((entry) => !existsSync(join(homeDir, ".cotal", entry))),
      );
    }
  }

  // Cell 3: control — no ancestor holds `.cotal`.
  {
    const caseDir = join(scratch, "case-c");
    const homeDir = join(caseDir, "home");
    const fresh = join(caseDir, "fresh");
    const sub1 = join(fresh, "sub1");
    const workDir = join(sub1, "sub2");
    mkPrivate(caseDir, homeDir, fresh, sub1, workDir);
    const r = runUp(caseDir, homeDir, workDir, "anc-none");
    const root = r.envelope?.target?.root;
    if (r.status !== 2 || r.envelope?.outcome !== "refused" || r.envelope.error?.code !== "UNSUPPORTED" || typeof root !== "string") {
      notReached(LABELS.none);
    } else {
      check(LABELS.none, realpathSync(root) === realpathSync(workDir));
    }
  }

  // Cell 4: the run under an empty ancestor says it made the folder's own records and did not use the ancestor's.
  {
    const { caseDir, homeDir, ancDir, workDir } = layout("case-d");
    const r = runCli(caseDir, homeDir, workDir, ["up", "--space", "anc-line", "--runtime", "nosuch", "--server", "nats://127.0.0.1:1"]);
    const made = join(realpathSync(workDir), ".cotal"), ancestor = join(realpathSync(ancDir), ".cotal");
    const line = SPLIT_LINE;
    if (r.status !== 2 || !/DEPENDENCY_UNAVAILABLE/.test(r.stderr)) notReached("an empty ancestor run says it started this folder as its own root, before its first refusal");
    else {
      const at = r.stderr.indexOf(line), refusal = r.stderr.search(/DEPENDENCY_UNAVAILABLE/);
      check("an empty ancestor run says it started this folder as its own root, before its first refusal", at >= 0 && at < refusal);
      check("that line and the run's output name no local path", !r.stderr.includes(ancestor) && !r.stdout.includes(ancestor) && !r.stderr.includes(realpathSync(ancDir)));
      check("that refused run removed the .cotal it made and left the ancestor empty", !existsSync(made) && readdirSync(ancestor).length === 0);
    }
  }

  // Cells 5 and 6: an ancestor with personas or a channels file is a project root and is still adopted.
  for (const [name, label, plant] of [
    ["case-e", "control: an ancestor whose .cotal holds personas is still adopted from a subfolder", (control: string) => { mkPrivate(join(control, "agents")); writeFileSync(join(control, "agents", "default.md"), "# default\n"); }],
    ["case-f", "control: an ancestor whose .cotal holds a channels file is still adopted from a subfolder", (control: string) => { writeFileSync(join(control, "channels.json"), "{\"channels\":{}}\n", { mode: 0o600 }); }],
  ] as const) {
    const { caseDir, homeDir, ancDir, workDir } = layout(name);
    plant(join(ancDir, ".cotal"));
    const r = runCli(caseDir, homeDir, workDir, ["up", "--space", `anc-${name}`, "--server", "nats://127.0.0.1:1", "--no-manager", "--json"]);
    const root = r.envelope?.target?.root;
    if (r.status !== 2 || typeof root !== "string") notReached(label);
    else check(label, realpathSync(root) === realpathSync(ancDir) && !existsSync(join(workDir, ".cotal")));
  }

  // Cells 7 and 8: an adopted root is named on stderr before anything starts, and never in --json.
  {
    const { caseDir, homeDir, ancDir, workDir } = layout("case-g");
    mkPrivate(join(ancDir, ".cotal", "agents"));
    writeFileSync(join(ancDir, ".cotal", "agents", "default.md"), "# default\n");
    const notice = "up is using the project root in a folder above this one. To choose the root, run up with --root <dir>.";
    const plain = runCli(caseDir, homeDir, workDir, ["up", "--space", "anc-notice", "--server", "nats://127.0.0.1:1", "--no-manager", "--plain"]);
    if (plain.status !== 2 || !/retained native launcher/.test(plain.stdout + plain.stderr)) notReached("an adopted ancestor root is announced on stderr before the run's first refusal");
    else {
      const at = plain.stderr.indexOf(notice), refusal = plain.stderr.indexOf("retained native launcher");
      check("an adopted ancestor root is announced on stderr before the run's first refusal", at >= 0 && (refusal < 0 || at < refusal) && !plain.stdout.includes(notice));
      check("the adopted-root notice names no local path", !plain.stderr.includes(realpathSync(ancDir)));
    }
    const json = runCli(caseDir, homeDir, workDir, ["up", "--space", "anc-notice", "--server", "nats://127.0.0.1:1", "--no-manager", "--json"]);
    if (json.status !== 2 || json.envelope === undefined) notReached("an adopted ancestor root is not announced in a --json run");
    else check("an adopted ancestor root is not announced in a --json run", !json.stderr.includes(notice) && !json.stdout.includes("folder above this one"));
  }

  // Cells 9 and 10: up -f and up --restore under an empty ancestor refuse before anything is written, as under the home.
  for (const [name, args, label] of [
    ["case-h", ["up", "-f", "cotal.yaml", "--json"], "up -f under an empty ancestor refuses and writes nothing"],
    ["case-i", ["up", "--restore", "fixture-cut", "--json"], "up --restore under an empty ancestor refuses and writes nothing"],
  ] as const) {
    const { caseDir, homeDir, ancDir, workDir } = layout(name);
    const r = runCli(caseDir, homeDir, workDir, [...args]);
    if (r.status === null || r.envelope === undefined) notReached(label);
    else check(label, r.status === 2 && r.envelope.error?.code === "CONFLICT" && r.envelope.error.message === "the .cotal in a folder above this one is empty, so up did not start a stack in that folder"
      && readdirSync(join(ancDir, ".cotal")).length === 0 && !existsSync(join(workDir, ".cotal")));
  }

  // Cells 12 and 13: the split notice is a human line, so a --json run and a manifest preview print it on neither stream.
  {
    const { caseDir, homeDir, workDir } = layout("case-k");
    const r = runCli(caseDir, homeDir, workDir, ["up", "--space", "anc-json", "--server", "nats://127.0.0.1:1", "--no-manager", "--json"]);
    if (r.status !== 2 || r.envelope === undefined) notReached("an empty ancestor --json run prints the split notice on neither stream");
    else check("an empty ancestor --json run prints the split notice on neither stream", !r.stdout.includes("its own project root") && !r.stderr.includes("its own project root"));
  }
  {
    const { caseDir, homeDir, workDir } = layout("case-l");
    // A broker-only manifest with no agents needs no connector, so a preview that runs prints its plan and exits 0.
    writeFileSync(join(workDir, "cotal.yaml"), "apiVersion: cotal/v1\nkind: Mesh\nspace: anc-preview\nbroker:\n  auth: false\n  servers: nats://127.0.0.1:1\nchannels: {}\nagents: {}\n");
    const r = runCli(caseDir, homeDir, workDir, ["up", "-f", "cotal.yaml", "--dry-run"]);
    if (r.status !== 0 || !r.stdout.includes("Dry run - nothing was changed.")) notReached("an empty ancestor manifest preview prints the split notice on neither stream");
    else check("an empty ancestor manifest preview prints the split notice on neither stream", !r.stdout.includes("its own project root") && !r.stderr.includes("its own project root") && !existsSync(join(workDir, ".cotal")));
  }

  // Cell 11: control, the home sentence stays as it was.
  {
    const caseDir = join(scratch, "case-j"), homeDir = join(caseDir, "home"), workDir = join(homeDir, "Desktop", "fresh");
    mkPrivate(caseDir, homeDir, join(homeDir, ".cotal"), join(homeDir, "Desktop"), workDir);
    const r = runCli(caseDir, homeDir, workDir, ["up", "--space", "home-line", "--runtime", "nosuch", "--server", "nats://127.0.0.1:1"]);
    if (r.status !== 2) notReached("control: the home sentence is unchanged");
    else check("control: the home sentence is unchanged", r.stderr.includes(`made ${join(realpathSync(workDir), ".cotal")} for this folder's records; the machine's home .cotal was not used`));
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

emitSentinel({ passed, failed });
process.exit(failed ? 1 : 0);
