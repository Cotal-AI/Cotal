import { readdirSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync, tmpdir, delimiter, join, REPO, HOST_ENV, check, cotal, freshCfg, readJson, rmSync, track, finishScenario } from "./harness.js";

// An earlier seed run under a umask of 0002 left Cotal's config folder and its extension tree
// group-writable, and the web seed's protected-path check refused them, failing `cotal update`.
// The update removes that write from the folders Cotal owns, as it does for its install, and the
// check still refuses a folder above them. PATH holds only node and npm, so `getent` is missing and
// the private-group proof is unavailable on every host, as it is under SSSD.
try {
  const npmOnPath = (HOST_ENV.PATH ?? "").split(delimiter).map((dir) => join(dir, "npm")).find((path) => existsSync(path));
  if (!npmOnPath) throw new Error("npm is not on PATH");
  const bin = track(mkdtempSync(join(tmpdir(), "cotal-seed-modes-bin-")));
  symlinkSync(process.execPath, join(bin, "node"));
  // The registry's latest tag is this build, so the update has nothing to fetch.
  const version = readJson(join(REPO, "bin", "package.json")).version as string;
  writeFileSync(join(bin, "npm"), `#!/bin/sh\nif [ "$1" = view ]; then printf '"%s"\\n' '${version}'; exit 0; fi\nexec '${realpathSync(npmOnPath)}' "$@"\n`);
  chmodSync(join(bin, "npm"), 0o755);
  const env = { PATH: bin };
  // Use a searchable parent for the refusal controls, even if the runner's TMPDIR is private.
  const reachableCfg = () => track(mkdtempSync(join(process.platform === "linux" ? "/tmp" : tmpdir(), "cotal-seed-modes-config-")));
  /** A config folder whose extension tree an earlier seed created under a umask of 0002. */
  const seededUnder0002 = (cfg = track(freshCfg())): { cfg: string; tree: string[] } => {
    const tree = ["", "extensions", "extensions/node_modules", "extensions/node_modules/@cotal-ai"].map((path) => join(cfg, "cotal", path));
    const prior = process.umask(0o002);
    try { mkdirSync(tree.at(-1)!, { recursive: true }); } finally { process.umask(prior); }
    return { cfg, tree };
  };
  const mode = (path: string) => statSync(path).mode & 0o777;
  const repairLine = (cfg: string) => `✓ removed group and other write from 4 entries in Cotal's config at ${join(cfg, "cotal")}`;

  {
    const { cfg, tree } = seededUnder0002();
    const run = cotal(cfg, ["update"], env);
    check("config modes: update repairs Cotal's group-writable config folder and exits 0", run.status === 0 && !run.stderr.includes("not protected against other local writers"), run.stderr);
    check("config modes: the repair is reported as the install repair is", run.stdout.includes(repairLine(cfg)), run.stdout);
    // The repair takes write from the config folder that stands. The extension tree is written anew, so a stricter umask keeps its bits there.
    check("config modes: the config folder is 0755 after the repair, and its extension tree 0755 less the umask",
      tree.every((path, i) => mode(path) === (i === 0 ? 0o755 : 0o755 & ~process.umask())), tree.map(mode));
    check("config modes: the web dashboard was seeded into the repaired tree", cotal(cfg, ["ext", "list"]).stdout.includes("service-preset:web"));
  }

  {
    const { cfg } = seededUnder0002(reachableCfg());
    // XDG_CONFIG_HOME itself is a folder the operator chose, not one Cotal manages.
    chmodSync(cfg, 0o775);
    const run = cotal(cfg, ["update"], env);
    check("config modes: update refuses a group-writable folder above the config folder before replacing the binary", run.status === 1 && run.stderr.includes("✗ config folder protection:") && run.stderr.includes(`Next\n  chmod g-w ${realpathSync(cfg)}`), run.stderr);
    check("config modes: the refusal does not seed or repair after the binary would have moved", !run.stderr.includes("failed to seed") && !run.stdout.includes(repairLine(cfg)), run.stdout + run.stderr);
    check("config modes: the folder Cotal does not manage stays group-writable", mode(cfg) === 0o775, mode(cfg));
    // The check reads the physical path. The ancestor is outside the folders update repairs.
    const physical = realpathSync(cfg);
    check("config modes: the refusal names that folder, with chmod g-w as its next step",
      run.stderr.includes(`the Cotal config folder is not protected against other local writers: ${physical} is group-writable`) && run.stderr.includes(`Next\n  chmod g-w ${physical}`),
      run.stderr);
  }

  {
    const cfg = reachableCfg();
    chmodSync(cfg, 0o775);
    const run = cotal(cfg, ["ext", "seed"], env);
    check("config modes: seed refusal names the folder and the command that fixes it",
      run.status === 1 && run.stderr.includes(`${realpathSync(cfg)} is group-writable`) && run.stderr.includes(`↳ chmod g-w ${realpathSync(cfg)}, then run`) && !run.stderr.includes("\\u000a"), run.stderr);
    const other = reachableCfg();
    chmodSync(other, 0o775);
    const refused = cotal(other, ["space", "create", "modes", "--json"], env);
    const { error } = JSON.parse(refused.stdout) as { error: { code: string; remedy?: string } };
    check("config modes: the command that seeds first keeps the refusal's permission code and next command",
      refused.status === 2 && error.code === "PERMISSION_DENIED" && error.remedy?.startsWith(`chmod g-w ${realpathSync(other)}, then run`) === true, error);
    check("config modes: seed refusal does not relax the unsafe ancestor", mode(cfg) === 0o775, mode(cfg));
  }

  {
    // A write replaces the extensions folder by renaming, so one that is a link refuses before anything is staged.
    const cfg = track(freshCfg()), real = track(freshCfg());
    const extensions = join(cfg, "cotal", "extensions");
    mkdirSync(join(cfg, "cotal"));
    symlinkSync(real, extensions);
    const linked = cotal(cfg, ["ext", "seed"], env);
    check("linked extensions folder: the seed refuses, names it and writes nothing through it",
      linked.status === 1 && linked.stderr.includes(`the extensions folder ${extensions} is a symbolic link`) && readdirSync(real).length === 0 &&
        readdirSync(join(cfg, "cotal")).every((name) => !name.startsWith(".extensions")), linked.stderr);
    writeFileSync(join(real, "extensions.json"), "{ damaged");
    const damaged = cotal(cfg, ["ext", "seed", "--repair"], env);
    check("linked extensions folder: a repair refuses before it moves the damaged inventory behind the link", damaged.status === 1 && damaged.stderr.includes("is a symbolic link") &&
      /in place of the link, then run `[^`]*ext seed --repair`/.test(damaged.stderr) && readdirSync(real).join() === "extensions.json", { stderr: damaged.stderr, left: readdirSync(real) });
    rmSync(join(real, "extensions.json"));
    unlinkSync(extensions);
    renameSync(real, extensions);
    const repaired = cotal(cfg, ["ext", "seed", "--repair"], env);
    check("linked extensions folder: with the folder in its place the repair it names succeeds", /in place of the link, then run `[^`]*ext seed --repair`/.test(linked.stderr) && repaired.status === 0, { linked: linked.stderr, repaired: repaired.stderr });
  }

  {
    const cfg = track(freshCfg());
    chmodSync(cfg, 0o775);
    const idp = "https://example.test/api/auth";
    const sessions = join(HOST_ENV.COTAL_HOME!, "idp-sessions.json");
    writeFileSync(sessions, JSON.stringify({ ver: 1, sessions: { [idp]: { token: "logout-seed-token", expiresAt: Date.now() + 3_600_000 } } }), { mode: 0o600 });
    const run = cotal(cfg, ["logout", "--idp", idp, "--local", "--plain"], env);
    const left = existsSync(sessions) ? readFileSync(sessions, "utf8") : "";
    check("config modes: logout skips the seed and clears the cached login when the config ancestor is group-writable",
      run.status === 0 && !left.includes("logout-seed-token") && !run.stderr.includes("failed to seed") && !run.stderr.includes("not protected against other local writers"),
      { status: run.status, stderr: run.stderr.slice(0, 600), left: left.slice(0, 200) });
  }

  {
    // An owned private config root may be reached through a symlink. The seed resolves that
    // physical directory before its protection walk, and update follows the same path.
    const real = track(freshCfg());
    chmodSync(real, 0o700);
    const link = track(join(tmpdir(), `cotal-seed-xdg-link-${real.split("/").at(-1)}`));
    symlinkSync(real, link);
    const run = cotal(link, ["update"], env);
    check("config modes: update accepts an owned private config root reached through a symlink", run.status === 0 && !run.stderr.includes("symbolic link"), run.stderr);
    check("config modes: the web dashboard was seeded through the symlinked config root", cotal(link, ["ext", "list"]).stdout.includes("service-preset:web"));
  }
} finally {
  finishScenario();
}
