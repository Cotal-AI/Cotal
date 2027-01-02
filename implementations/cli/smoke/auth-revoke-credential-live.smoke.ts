/**
 * LIVE: `auth revoke-credential` stops one minted credential and keeps the store.
 *
 *  1. On a running stack it refuses LIFECYCLE_BLOCKED (exit 2), naming `cotal down`, the revocation
 *     and `cotal up`, and the account record is unchanged.
 *  2. After `down`, without `--yes` it refuses USAGE_INVALID (exit 1). With `--yes` it records the
 *     key from the creds file in the account JWT's revocations, and again by public key it reports
 *     the same time and changes nothing. doctor auth lists the file as revoked, naming a mint with a
 *     new key and the file's read, post and role grants, and its heading says one exported file needs
 *     attention. A creds file another account
 *     issued refuses CONFLICT. A word that is no public key and names no file, and a missing file,
 *     refuse TARGET_NOT_FOUND naming the path; a 0644 file refuses with its chmod. The stack's own
 *     system-account credentials refuse UNSUPPORTED, naming `cotal up --rotate-sys`.
 *  3. After `up`, the broker refuses the revoked credential, and the refusal names the revocation and
 *     a new key with the file's grants, for `who` and `send`; `whoami --creds` reports when the key
 *     was revoked. Another minted credential still reads, and the channel history is kept. `auth mint
 *     --identity` refuses the revoked key, CONFLICT, and a fresh mint works; it also refuses a key recorded
 *     single-use, as a daemon's serve key is. A post that fresh file
 *     may not make names its post grant, read from the file. A label's own revoked standing file is a
 *     revoked finding in doctor auth, whose repair is --replace with its grants, and --replace gives
 *     the label a new key that posts.
 *  4. With another space selected, a credential minted under a path a shell would split is refused
 *     `LIFECYCLE_BLOCKED` while its own space runs, and the refusal quotes that path and the folder.
 *     After `down` there, the same revoke with `--yes` revokes that space, not the selected one. The
 *     next `up` makes the broker refuse the key.
 *
 * Sandboxes COTAL_HOME and every project root. Run: pnpm smoke:auth-revoke-credential:live
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { accountRevocations, createSpaceAuth, mintCreds, mintLifecycleUid, newIdentity } from "@cotal-ai/core";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox, type SmokeSandboxAnchor } from "@cotal-ai/smoke-kit";

const WT = resolve(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
const TSX_IMPORT = import.meta.resolve("tsx");
const home = mkdtempSync(join(tmpdir(), "cotal-revoke-credential-"));
const configDir = join(home, "xdg");
// The CLI children must not inherit a managed session's mesh identity from whatever runs this
// suite; they get only the private home and the values set below.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = home;
const env: NodeJS.ProcessEnv = { ...process.env, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1" };
const { authDir, codeSpan, getSpaceAuth, recordSingleUseKey, shellPath, spaceSegment, workspaceSecretStore } = await import("@cotal-ai/workspace");

const { check, finish } = createSuite();
const anchors = new Map<string, SmokeSandboxAnchor>();
const roots: string[] = [];

type Envelope = { outcome: string; error?: { code: string; message: string; remedy?: string }; result?: Record<string, unknown>; warnings?: { code: string; message: string }[] };
type Run = { status: number | null; signal: NodeJS.Signals | null; spawnError: string | null; stdout: string; stderr: string; env?: Envelope };
const cli = (cwd: string, ...args: string[]): Run => {
  const options = { cwd, env, encoding: "utf8" as const, timeout: 180_000 };
  assertSmokeSandboxDown(anchors.get(cwd), args, options);
  const run = spawnSync(process.execPath, ["--import", TSX_IMPORT, CLI, ...args], options);
  let parsed: Envelope | undefined;
  try { parsed = JSON.parse(run.stdout) as Envelope; } catch { parsed = undefined; }
  return { status: run.status, signal: run.signal, spawnError: run.error?.message ?? null, stdout: run.stdout, stderr: run.stderr, env: parsed };
};
const shown = (run: Run) => ({ status: run.status, signal: run.signal, spawnError: run.spawnError, error: run.env?.error, out: run.stdout.slice(-1000), err: run.stderr.slice(-1500) });
const accountDigest = (root: string) => {
  const dir = join(root, ".cotal", "auth");
  if (!existsSync(dir)) return "absent";
  const hash = createHash("sha256");
  for (const name of readdirSync(dir).filter((file) => file.startsWith("account.")).sort()) hash.update(name).update(readFileSync(join(dir, name)));
  return hash.digest("hex");
};
// Project roots and the private credential folder sit beside COTAL_HOME, never inside it.
const folder = (name: string) => {
  const root = mkdtempSync(join(tmpdir(), `cotal-revoke-credential-${name}-`));
  roots.push(root);
  return root;
};
// A remedy printed for another folder names the `cotal` on PATH, else this process's own node and loader, so the children run with a launcher first on PATH.
const launcher = folder("launcher");
writeFileSync(join(launcher, "cotal"), `#!/bin/sh\nexec ${shellPath(process.execPath)} --import ${shellPath(TSX_IMPORT)} ${shellPath(CLI)} "$@"\n`, { mode: 0o700 });
env.PATH = `${launcher}${delimiter}${process.env.PATH ?? ""}`;

process.on("exit", () => { for (const path of [home, ...roots]) rmSync(path, { recursive: true, force: true }); });

const space = "revoke1";
const root = folder(space);
const creds = folder("creds");
const server = `nats://127.0.0.1:${await freePort()}`;
try {
  const created = cli(home, "space", "create", space, "--root", root, "--json");
  check("space create prepares a root", created.status === 0, shown(created));
  anchors.set(root, recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir }));
  const started = cli(root, "up", "--server", server, "--json");
  check("up starts the stack", started.status === 0, shown(started));
  const sent = cli(root, "send", "-c", "general", "kept through the revocation", "--json");
  check("a message is stored on general", sent.status === 0, shown(sent));
  const leaked = join(creds, "leaked.creds"), kept = join(creds, "kept.creds");
  const mintLeaked = cli(root, "auth", "mint", "leaked", "--no-expiry", "--provision", "--allow-subscribe", "general", "--allow-publish", "general", "--role", "rev", "--out", leaked, "--json");
  const mintKept = cli(root, "auth", "mint", "kept", "--no-expiry", "--out", kept, "--json");
  const key = String(mintLeaked.env?.result?.identity ?? "");
  check("auth mint writes two credentials", mintLeaked.status === 0 && mintKept.status === 0 && /^U[A-Z2-7]{55}$/.test(key), { leaked: shown(mintLeaked), kept: shown(mintKept) });
  for (const command of ["console", "watch"]) {
    const observed = cli(root, command, "--creds", kept, "--plain");
    check(`${command} refuses an agent credential before announcing a feed`, observed.status === 2 && !observed.stdout.includes("watching space") && observed.stderr.includes("agent-profile credential") && observed.stderr.includes("--profile observer") && !observed.stderr.includes("Permissions Violation"), shown(observed));
  }
  // A label's own standing file, at the path auth mint writes without --out.
  const mintLabel = cli(root, "auth", "mint", "standing", "--allow-subscribe", "general", "--allow-publish", "general", "--json");
  const labelFile = String(mintLabel.env?.result?.output ?? ""), labelKey = String(mintLabel.env?.result?.identity ?? "");
  check("auth mint writes a label's standing credential", mintLabel.status === 0 && existsSync(labelFile) && /^U[A-Z2-7]{55}$/.test(labelKey), shown(mintLabel));
  const blockedFile = join(creds, "history-blocked.creds");
  const blockedMint = cli(root, "auth", "mint", "history_blocked", "--out", blockedFile, "--json");

  // 1. A running stack refuses, naming the route, and changes nothing.
  {
    const before = accountDigest(root);
    const live = cli(root, "auth", "revoke-credential", leaked, "--yes", "--json");
    check("on a running stack it refuses LIFECYCLE_BLOCKED, exit 2", live.status === 2 && live.env?.error?.code === "LIFECYCLE_BLOCKED", shown(live));
    check("its next step is down, the revocation, then up, and says the store stays, with each path one shell word",
      live.env?.error?.remedy === `cotal down --yes, then ${codeSpan(`cotal auth revoke-credential ${shellPath(leaked)} --yes`)}, then ${codeSpan("cotal up")}, from ${shellPath(root)}; the store stays`, live.env?.error);
    check("and the account record is unchanged", accountDigest(root) === before);
  }

  const stopped = cli(root, "down", "--yes", "--json");
  check("down --yes stops the stack", stopped.status === 0, shown(stopped));

  // 2. After down: confirmation, the revocation, a repeat, and a foreign credential.
  let revocation: unknown;
  {
    const before = accountDigest(root);
    const unconfirmed = cli(root, "auth", "revoke-credential", leaked, "--json");
    check("without --yes it refuses USAGE_INVALID, exit 1, and changes nothing", unconfirmed.status === 1 && unconfirmed.env?.error?.code === "USAGE_INVALID" && accountDigest(root) === before, shown(unconfirmed));
    const revoked = cli(root, "auth", "revoke-credential", leaked, "--yes", "--json");
    const result = revoked.env?.result ?? {};
    revocation = result.revokedAt;
    check("with --yes it revokes the creds file's key, to take effect at the next up",
      revoked.status === 0 && result.publicKey === key && result.source === "creds-file" && result.alreadyRevoked === false && result.takesEffect === "next-up" && typeof result.revokedAt === "number", shown(revoked));
    const auth = await getSpaceAuth(workspaceSecretStore(root), space);
    check("the space's account JWT now revokes that key at that time", auth !== undefined && accountRevocations(auth.account.jwt)[key] === result.revokedAt);
    const again = cli(root, "auth", "revoke-credential", key, "--yes", "--json");
    check("by public key again it reports the same time and changes nothing",
      again.status === 0 && again.env?.outcome === "no-op" && again.env.result?.alreadyRevoked === true && again.env.result.revokedAt === result.revokedAt, shown(again));
    const doctor = cli(root, "doctor", "auth", "--json");
    const exported = (doctor.env?.result?.exported ?? []) as { path: string; state: string; repair: string | null }[];
    const listed = exported.find((row) => row.path === leaked);
    check("doctor auth lists the revoked file, and its repair is a mint with a new key and the file's grants, since --identity refuses that key",
      listed?.state === "revoked" && listed.repair?.includes("auth mint --identity refuses that key; mint a new key with the grants this file holds:") === true
        && listed.repair.includes("auth mint leaked --provision --allow-subscribe general --allow-publish general --role rev --no-persona --out <new file>")
        && exported.find((row) => row.path === kept)?.state === "unbounded", { exported, doctor: shown(doctor) });
    const heading = cli(root, "doctor", "auth");
    check("  and its heading says there are no findings and that one exported file needs attention",
      heading.status === 0 && heading.stdout.includes("No findings; 1 exported credential file needs attention") && !heading.stdout.includes("No local credential findings"), shown(heading));
    const foreign = join(creds, "foreign.creds");
    writeFileSync(foreign, await mintCreds(await createSpaceAuth("elsewhere"), newIdentity(), "agent", { lifecycleUid: mintLifecycleUid() }), { mode: 0o600 });
    const other = cli(root, "auth", "revoke-credential", foreign, "--yes", "--json");
    check("a creds file another account issued refuses CONFLICT, exit 2", other.status === 2 && other.env?.error?.code === "CONFLICT", shown(other));
    const unchanged = accountDigest(root);
    const word = cli(root, "auth", "revoke-credential", "UNOTAKEY", "--yes", "--json");
    check("a word that is no public key and names no file refuses TARGET_NOT_FOUND, saying both",
      word.status === 2 && word.env?.error?.code === "TARGET_NOT_FOUND" && word.env.error.message === `"UNOTAKEY" is not a user public key, and no file is at ${join(realpathSync.native(root), "UNOTAKEY")}; nothing was revoked`, shown(word));
    const missing = join(creds, "missing.creds");
    const absent = cli(root, "auth", "revoke-credential", missing, "--yes", "--json");
    check("a creds file that does not exist refuses TARGET_NOT_FOUND, naming it",
      absent.status === 2 && absent.env?.error?.code === "TARGET_NOT_FOUND" && absent.env.error.message === `the referenced credential ${missing} does not exist`, shown(absent));
    const loose = join(creds, "loose.creds");
    copyFileSync(kept, loose);
    chmodSync(loose, 0o644);
    const open = cli(root, "auth", "revoke-credential", loose, "--yes", "--json");
    check("a creds file other accounts can read refuses PERMISSION_DENIED, with the chmod that fixes it",
      open.status === 2 && open.env?.error?.code === "PERMISSION_DENIED" && open.env.error.remedy === `chmod 600 ${shellPath(loose)}`, shown(open));
    const spaceDir = readdirSync(join(root, ".cotal")).find((name) => name.startsWith("space."));
    for (const file of ["connection-evictor.creds", "membership-observer.creds"]) {
      const sys = cli(root, "auth", "revoke-credential", join(root, ".cotal", spaceDir ?? "", file), "--yes", "--json");
      check(`the stack's own ${file} refuses UNSUPPORTED as a system-account credential, with --rotate-sys as its Next`,
        sys.status === 2 && sys.env?.error?.code === "UNSUPPORTED"
          && sys.env.error.message === `the credential was issued by space ${space}'s system account, and auth revoke-credential revokes only credentials the space's own account issued; nothing was revoked`
          && sys.env.error.remedy === `cotal down --yes, then ${codeSpan("cotal up --rotate-sys")}, from ${shellPath(root)}, issues a new system account and retires this one's credentials; full backups taken before it can no longer be restored`, shown(sys));
    }
    check("  and none of them changes the account record", accountDigest(root) === unchanged);
    const labelRevoked = cli(root, "auth", "revoke-credential", labelFile, "--yes", "--json");
    check("the label's standing file is revoked by its path", labelRevoked.status === 0 && labelRevoked.env?.result?.publicKey === labelKey, shown(labelRevoked));

    const history = join(authDir(root), spaceSegment(space), "account-history.json");
    const blockedKey = blockedMint.env?.result?.identity;
    const name = "auth revoke-credential saves the revocation and warns once when account-history.json is a directory";
    try {
      renameSync(history, `${history}.kept`);
      let blocked: Run;
      try {
        mkdirSync(history, { mode: 0o700 });
        blocked = cli(root, "auth", "revoke-credential", blockedFile, "--yes", "--json");
      } finally {
        rmSync(history, { recursive: true, force: true });
        renameSync(`${history}.kept`, history);
      }
      const saved = await getSpaceAuth(workspaceSecretStore(root), space);
      const warnings = blocked.env?.warnings?.filter((warning) => warning.code === "ACCOUNT_HISTORY_NOT_RECORDED") ?? [];
      check(name, blockedMint.status === 0 && typeof blockedKey === "string" && blocked.status === 0 && blocked.env?.outcome === "ok" &&
        blocked.env.result?.publicKey === blockedKey && typeof blocked.env.result.revokedAt === "number" && saved !== undefined &&
        accountRevocations(saved.account.jwt)[blockedKey] === blocked.env.result.revokedAt && warnings.length === 1 &&
        warnings[0]?.message.includes("full backups taken before this revocation will not restore") === true,
        { mintExit: blockedMint.status, revokeExit: blocked.status, warnings: warnings.length });
    } catch {
      check(name, false, "the fixture could not complete");
    }
  }

  // 3. The next up loads it: the one credential is refused, the rest and the store stay.
  {
    const restarted = cli(root, "up", "--server", server, "--json");
    check("up starts the stack again", restarted.status === 0, shown(restarted));
    const refused = cli(root, "who", "--json", "--creds", leaked, "--space", space, "--server", server);
    check("the broker refuses the revoked credential, PERMISSION_DENIED", refused.status === 2 && refused.env?.error?.code === "PERMISSION_DENIED", shown(refused));
    // The account here records the revocation, so the refusal names it and a mint with the file's grants.
    const revokedAt = new Date(Number(revocation) * 1000).toISOString();
    check("  and names the revoked key, its file and when it was revoked",
      refused.env?.error?.message === `credentials rejected at ${server}: the key ${key} in ${leaked} was revoked at ${revokedAt} with auth revoke-credential`, refused.env?.error);
    // A revoked label file is no healthy row, and --replace gives the label a new key at once.
    const labelDoctor = cli(root, "doctor", "auth", "--json");
    const labelRow = ((labelDoctor.env?.result?.items ?? []) as { label: string; state: string; problem: string | null; repair: string | null; revokedAt: number | null }[]).find((row) => row.label === "standing.creds");
    check("doctor auth reports the revoked label file as a revoked finding, with when it was revoked",
      labelRow?.state === "revoked" && typeof labelRow.revokedAt === "number" && labelRow.problem?.startsWith(`REVOKED - its key ${labelKey} was revoked at `) === true && labelDoctor.env?.outcome === "failed", { labelRow, doctor: shown(labelDoctor) });
    check("  and its repair is --replace with a new key and the file's grants",
      labelRow?.repair?.includes(`auth mint standing --replace --space ${space} --allow-subscribe general --allow-publish general --no-persona\``) === true && labelRow.repair.startsWith("a revoked key is not signed again"), labelRow);
    check("  the standing replacement can stay file-only or use --provision before joining",
      /file-only replacement.*join-ready replacement.*`--provision`/.test(labelRow?.repair ?? ""), labelRow);
    const replaced = cli(root, "auth", "mint", "standing", "--replace", "--allow-subscribe", "general", "--allow-publish", "general", "--json");
    const replacedBy = replaced.env?.result as { identity?: string; replaced?: { state?: string; publicKey?: string; revokedAt?: number } } | undefined;
    check("auth mint --replace replaces the revoked label credential under a new key, naming the revocation",
      replaced.status === 0 && replacedBy?.replaced?.state === "revoked" && replacedBy.replaced.publicKey === labelKey && replacedBy.replaced.revokedAt === labelRow?.revokedAt && replacedBy.identity !== labelKey, shown(replaced));
    const labelSend = cli(root, "send", "-c", "general", "with the new label key", "--json", "--creds", labelFile, "--space", space, "--server", server);
    check("  and the label's file posts again", labelSend.status === 0, shown(labelSend));
    check("  and its Next is a new key with the grants the file held",
      refused.env?.error?.remedy === "a revoked key is not signed again; mint a new key with the grants it held: `cotal auth mint <label> --allow-subscribe general --allow-publish general --role rev --no-persona --out <new file>`", refused.env?.error);
    const sendRevoked = cli(root, "send", "-c", "general", "after the revocation", "--json", "--creds", leaked, "--space", space, "--server", server);
    check("send with the revoked file names the revocation too", sendRevoked.status === 2 && sendRevoked.env?.error?.message === refused.env?.error?.message, shown(sendRevoked));
    const joined = cli(root, "join", "--space", space, "--name", "leaked", "--creds", leaked, "--lifecycle-uid", String(mintLeaked.env?.result?.lifecycleUid));
    check("join with the revoked file names its space and revocation and gives a provisioned replacement",
      joined.status === 2 && /Code: +PERMISSION_DENIED/.test(joined.stderr) && joined.stderr.includes(`Space:   ${space}`) &&
      joined.stderr.includes(refused.env?.error?.message ?? "missing one-shot diagnosis") &&
      joined.stderr.includes(`cotal auth mint <label> --space ${space} --provision --allow-subscribe general --allow-publish general --role rev --no-persona --out <new file>`) &&
      joined.stderr.includes("join with the lifecycle UID that mint reports"), shown(joined));
    const whoRevoked = cli(root, "whoami", "--creds", leaked, "--json");
    const whoKept = cli(root, "whoami", "--creds", kept, "--json");
    check("whoami --creds reports when the file's key was revoked, and null for a key that was not",
      whoRevoked.env?.result?.revokedAt === revokedAt && whoKept.status === 0 && whoKept.env?.result?.revokedAt === null, { revoked: shown(whoRevoked), kept: shown(whoKept) });
    const reads = cli(root, "who", "--json", "--creds", kept, "--space", space, "--server", server);
    check("another minted credential still reads", reads.status === 0 && reads.env?.outcome === "ok", shown(reads));
    const history = cli(root, "history", "general", "--json");
    const items = (history.env?.result?.items ?? []) as { text?: string }[];
    check("the channel history is kept", history.status === 0 && items.some((item) => item.text === "kept through the revocation"), shown(history));
    const reuse = cli(root, "auth", "mint", "again", "--identity", leaked, "--out", join(creds, "again.creds"), "--json");
    check("auth mint --identity refuses the revoked key, CONFLICT, naming the revocation",
      reuse.status === 2 && reuse.env?.error?.code === "CONFLICT" && reuse.env.error.message.includes(`${key} was revoked at`) && reuse.env.error.remedy === "mint a fresh key: run auth mint without --identity", shown(reuse));
    const fresh = cli(root, "auth", "mint", "fresh", "--out", join(creds, "fresh.creds"), "--json");
    check("a fresh mint works", fresh.status === 0 && fresh.env?.result?.identity !== key, shown(fresh));
    // A key recorded single-use, as a daemon records each serve key it mints, is never signed a second time.
    const freshKey = String(fresh.env?.result?.identity ?? "");
    await recordSingleUseKey(workspaceSecretStore(root), space, freshKey, Math.floor(Date.now() / 1000) + 3600);
    const second = cli(root, "auth", "mint", "twice", "--identity", join(creds, "fresh.creds"), "--out", join(creds, "twice.creds"), "--json");
    check("auth mint --identity refuses a key recorded single-use, CONFLICT, and writes nothing",
      second.status === 2 && second.env?.error?.code === "CONFLICT" && second.env.error.message.includes(`${freshKey} is a serve key that signs exactly one JWT`) && !existsSync(join(creds, "twice.creds")), shown(second));
    // A --creds agent file holds its own post grant, so a refused post names it.
    const unposted = cli(root, "send", "-c", "general", "no post grant", "--json", "--creds", join(creds, "fresh.creds"), "--space", space, "--server", server);
    check("a post the fresh file may not make names its post grant, read from the file",
      unposted.status === 2 && unposted.env?.outcome === "refused" && unposted.env.error?.code === "PERMISSION_DENIED"
        && unposted.env.error.message.includes("it was not stored")
        && unposted.env.error.remedy?.startsWith(`this identity may post to no channel in ${space}.`) === true, shown(unposted));
  }
} finally {
  if (anchors.has(root)) cli(root, "down", "--yes", "--json");
}

// 4. Another space stays selected. The folder's stopped space is still the one revoked, and a path
//    a shell would split is one word in the printed route.
{
  const selected = "revoke-selected", own = "revoke-own";
  const selectedRoot = folder(selected), ownRoot = folder(`${own} dir`);
  const selectedServer = `nats://127.0.0.1:${await freePort()}`, ownServer = `nats://127.0.0.1:${await freePort()}`;
  const credsFile = join(ownRoot, "out dir", "obs.creds");
  try {
    const madeSelected = cli(home, "space", "create", selected, "--root", selectedRoot, "--json");
    check("the selected space is prepared", madeSelected.status === 0, shown(madeSelected));
    anchors.set(selectedRoot, recordSmokeSandbox({ root: selectedRoot, cotalHome: home, xdgConfigHome: configDir }));
    const startedSelected = cli(selectedRoot, "up", "--server", selectedServer, "--json");
    check("the selected space starts, and it is the selection", startedSelected.status === 0, shown(startedSelected));
    const madeOwn = cli(ownRoot, "space", "create", own, "--json");
    check("the folder's own space is prepared", madeOwn.status === 0, shown(madeOwn));
    anchors.set(ownRoot, recordSmokeSandbox({ root: ownRoot, cotalHome: home, xdgConfigHome: configDir }));
    const startedOwn = cli(ownRoot, "up", "--server", ownServer, "--json");
    check("the folder's own space starts", startedOwn.status === 0, shown(startedOwn));
    const minted = cli(ownRoot, "auth", "mint", "observer", "--no-expiry", "--out", credsFile, "--json");
    const ownKey = String(minted.env?.result?.identity ?? "");
    check("a credential is minted under a path a shell would split", minted.status === 0 && /^U[A-Z2-7]{55}$/.test(ownKey), shown(minted));
    const running = cli(ownRoot, "auth", "revoke-credential", credsFile, "--json");
    check("while that space runs, the revoke refuses LIFECYCLE_BLOCKED and quotes the path and the folder",
      running.status === 2 && running.env?.error?.code === "LIFECYCLE_BLOCKED"
        && running.env.error.remedy === `cotal down --yes, then ${codeSpan(`cotal auth revoke-credential ${shellPath(credsFile)} --yes`)}, then ${codeSpan("cotal up")}, from ${shellPath(ownRoot)}; the store stays`
        && shellPath(credsFile).startsWith("'") && shellPath(ownRoot).startsWith("'"), shown(running));
    const stoppedOwn = cli(ownRoot, "down", "--yes", "--json");
    check("down --yes stops the folder's own space and leaves the selection", stoppedOwn.status === 0, shown(stoppedOwn));
    const beforeConfirm = accountDigest(ownRoot);
    const outside = folder("outside");
    const plainConfirm = cli(outside, "auth", "revoke-credential", credsFile, "--space", own, "--plain");
    const jsonConfirm = cli(outside, "auth", "revoke-credential", credsFile, "--space", own, "--json");
    const retry = `cotal auth revoke-credential ${shellPath(credsFile)} --space ${own}`;
    check("confirmation from outside the issuing root keeps the explicit space, quoted path and output format without revoking",
      plainConfirm.status === 1 && plainConfirm.stderr.replace(/\s+/g, " ").includes(codeSpan(`${retry} --plain --yes`)) &&
      jsonConfirm.status === 1 && jsonConfirm.env?.error?.code === "USAGE_INVALID" && jsonConfirm.env.error.remedy === `run ${codeSpan(`${retry} --json --yes`)}` &&
      accountDigest(ownRoot) === beforeConfirm, { plain: shown(plainConfirm), json: shown(jsonConfirm) });
    const explicit = cli(outside, "auth", "revoke-credential", credsFile, "--space", own, "--plain", "--yes");
    check("the confirmed retry revokes the credential in the explicitly named issuing space",
      explicit.status === 0 && explicit.stdout.includes("Credential revoked") && explicit.stdout.includes(ownKey), shown(explicit));
    const revokedOwn = cli(ownRoot, "auth", "revoke-credential", credsFile, "--yes", "--json");
    check("after down, the revoke in that folder finds its own space's revocation, not the selected space",
      revokedOwn.status === 0 && revokedOwn.env?.result?.space === own && revokedOwn.env.result.publicKey === ownKey && revokedOwn.env.result.alreadyRevoked === true, shown(revokedOwn));
    const restartedOwn = cli(ownRoot, "up", "--server", ownServer, "--json");
    check("the folder's own space starts again", restartedOwn.status === 0, shown(restartedOwn));
    const refusedOwn = cli(ownRoot, "who", "--json", "--creds", credsFile, "--space", own, "--server", ownServer);
    check("the broker then refuses that key, PERMISSION_DENIED, naming the revocation",
      refusedOwn.status === 2 && refusedOwn.env?.error?.code === "PERMISSION_DENIED" && refusedOwn.env.error.message.includes("was revoked") && refusedOwn.env.error.message.includes("auth revoke-credential"), shown(refusedOwn));
    const tickedDir = join(ownRoot, "it's `id`");
    const ticked = join(tickedDir, "obs.creds");
    mkdirSync(tickedDir, { recursive: true, mode: 0o700 });
    chmodSync(tickedDir, 0o700);
    const tickedMint = cli(ownRoot, "auth", "mint", "ticked", "--no-expiry", "--out", ticked, "--json");
    const tickedRun = cli(ownRoot, "auth", "revoke-credential", ticked, "--json");
    const tickedRoute = `cotal auth revoke-credential ${shellPath(ticked)} --yes`;
    check("a backtick in the path lengthens the code span instead of closing it",
      tickedMint.status === 0 && tickedRun.status === 2 && tickedRun.env?.error?.code === "LIFECYCLE_BLOCKED"
        && tickedRun.env.error.remedy === `cotal down --yes, then ${codeSpan(tickedRoute)}, then ${codeSpan("cotal up")}, from ${shellPath(ownRoot)}; the store stays`
        && codeSpan(tickedRoute).startsWith("``") && !codeSpan(tickedRoute).slice(2, -2).includes("``"), { mint: shown(tickedMint), run: shown(tickedRun) });
  } finally {
    if (anchors.has(ownRoot)) cli(ownRoot, "down", "--yes", "--json");
    if (anchors.has(selectedRoot)) cli(selectedRoot, "down", "--yes", "--json");
  }
}

{
  const name = "revoke-retained", project = folder(name);
  const broker = `nats://127.0.0.1:${await freePort()}`;
  const key = "UAQGWOEVJKMIO4WXSYOTLARXYOZTCXFK67JASEH6AFFFYK6FOPSKQCAD";
  mkdirSync(join(project, ".cotal"), { mode: 0o700 });
  anchors.set(project, recordSmokeSandbox({ root: project, cotalHome: home, xdgConfigHome: configDir }));
  try {
    const started = cli(project, "up", "--no-manager", "--space", name, "--server", broker);
    check("an unprepared static stack starts", started.status === 0, shown(started));
    const stopped = cli(project, "down", "--yes");
    check("the unprepared static stack stops", stopped.status === 0, shown(stopped));
    const digest = accountDigest(project);
    const args = ["auth", "revoke-credential", key];
    const named = cli(project, ...args, "--space", name, "--plain");
    const retry = `cotal auth revoke-credential ${key} --space ${name} --plain --yes`;
    check("named offline revocation reaches confirmation without changing the account",
      named.status === 1 && named.stderr.includes("USAGE_INVALID") && named.stderr.replace(/\s+/g, " ").includes(codeSpan(retry)) && accountDigest(project) === digest, shown(named));
    const wrong = cli(project, ...args, "--space", "other-space", "--plain");
    check("a different name does not resolve or recommend starting the broker",
      wrong.status === 2 && wrong.stderr.includes("TARGET_NOT_FOUND") && !wrong.stderr.includes("cotal up"), shown(wrong));
    const confirmed = cli(project, ...retry.split(" ").slice(1));
    check("the printed retry revokes the key offline", confirmed.status === 0 && confirmed.stdout.includes("Credential revoked") && accountDigest(project) !== digest, shown(confirmed));
  } finally {
    cli(project, "down", "--yes");
  }
}

finish();
