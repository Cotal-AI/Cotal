/**
 * The launch-material file - how a launcher hands a spawned session its connection material and
 * control key WITHOUT putting either into an environment every descendant process inherits.
 *
 * THE FAILURE THIS EXISTS TO CLOSE. A process environment is inherited transitively and invisibly.
 * A seat launched with `COTAL_CREDS` / `COTAL_SERVERS` / `COTAL_CONTROL_TOKEN` in its environment
 * hands all three to every build script, linter, test suite and third-party CLI it ever shells out
 * to. Measured on a sandbox mesh: an ordinary `node` process run by a seat's shell tool inherited
 * the whole set, read the creds file, and opened an authenticated broker connection AS THE SEAT,
 * having done no credential handling of any kind. `COTAL_SERVERS` pointing at a live broker is the
 * same defect wearing a test-isolation costume: a suite that defaults its server from the
 * environment silently targets production instead of its own fixture, and passes.
 *
 * THE SHAPE, and it is the repo's own precedent rather than a new invention: the secret rides a
 * FILE, never argv (ps-visible) and never the ambient environment (inherited). `cotal agent-bearer`
 * already reads its spawn-time secret from a 0600 token file for exactly this reason. Here the
 * launcher writes ONE 0600 JSON file inside a 0700 private directory and puts only its PATH in the
 * child environment ({@link LAUNCH_MATERIAL_ENV}); the session reads it once at startup.
 *
 * WHAT THAT DOES AND DOES NOT BUY, stated plainly so nobody reads more into it. It removes the
 * values from every descendant's environment: an `env` dump, a CI log capture, a suite that reads
 * `COTAL_SERVERS`, a tool handed the credential it never asked for. It does NOT hide the material
 * from a process running as the same user that deliberately opens the referenced file, and no
 * environment-level control can - that is the filesystem boundary the spawned-agent env allow-list
 * already documents as out of its scope. What changes is that reaching the material becomes a
 * deliberate act instead of an inheritance nobody chose. Connectors whose session runs IN the seat
 * process close the remaining hop by dropping the reference once it has been read (see
 * `scrubLaunchMaterial` in the connector runtime).
 *
 * HOW LONG THE FILE LIVES, split by connector, because there is no single answer and writing one
 * would be the overclaim this file is otherwise careful to avoid. Where the session runs in the
 * process that executes the tool calls (pi, codex, and OpenCode inside the server its shim starts)
 * there is no later reader, so that session calls {@link discardLaunchMaterial} at startup and the
 * file and its private directory cease to exist. Where readers start LATER (the Claude connector's
 * MCP server and its one-process-per-hook relays, the Hermes launcher's gateway child) the file has
 * to outlive startup. For every connector the launch also lists the private directory on
 * `LaunchSpec.artifacts` (see `materialEnv` in the connector runtime), so the launcher that spawns
 * the spec removes it once the child has exited, as it does a persona carrier (core
 * launch-artifacts). The second file the Hermes launcher writes for its gateway child is not on that
 * list. A file whose launcher and watcher were both killed, or whose spawn failed before any child
 * started, is left to the OS temp reaper.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hardenPrivate, writeSecretFile } from "./secret-fs.js";
import type { UserAuthLaunch } from "./connector.js";
import { parseFixedOptions, type FixedOptions } from "./fixed-options.js";
import { assertControlVersion } from "./control-exchange.js";

/** The prefix {@link writeLaunchMaterial} gives its private directory, and the single filename it
 *  puts inside. Named constants because {@link discardLaunchMaterial} has to recognise this module's
 *  own work, and a cleanup that recognises it by a string typed out twice is a cleanup that will one
 *  day delete something else. */
const DIR_PREFIX = "cotal-launch-";
const MATERIAL_FILE = "material.json";

/** The env var naming the launch-material file. It carries a PATH, never a secret. */
export const LAUNCH_MATERIAL_ENV = "COTAL_LAUNCH_MATERIAL";

/** What a launcher hands one spawned session. Every field is optional because the modes differ
 *  (open mesh has no creds; a static-auth launch has no user-mode identity; a launch with no
 *  control endpoint has no key), but an empty material file is refused at write time - an empty
 *  file would be a launcher bug that reads downstream as "open mode". */
export type LaunchMaterial = {
  /** Broker URL(s) the session dials. */
  servers?: string;
  /** Path to the session's NATS creds file (static auth). */
  creds?: string;
  /** Auth token (token / open modes). */
  token?: string;
  /** The session's local control endpoint key. It keys the exchange's MACs and never crosses the
   *  socket (see `control-exchange.ts`). Always paired with {@link controlVersion}. A release before
   *  the exchange carried the key as `controlToken` and sent it to whatever listened on the control
   *  path; the new name means such a reader finds no key in this material and refuses the launch. */
  controlKey?: string;
  /** The control exchange version this launch speaks. Travels with the key, so a reader of another
   *  release refuses the launch instead of falling back. */
  controlVersion?: number;
  /** The selected registration requires this session's structured event plane. */
  eventsRequired?: boolean;
  /** Trusted decision to withhold tool payloads while retaining status events. */
  eventPayloadsWithheld?: boolean;
  /** The launch asked the harness to ask before it uses a tool (`LaunchOpts.askPermissions`). */
  askPermissions?: boolean;
  /** The launch asked for the model's reasoning on the event plane (`LaunchOpts.reasoningEvents`). */
  reasoningEvents?: boolean;
  /** What the launcher allows the owner to choose for each setting that widens what the harness may
   *  do (`LaunchOpts.fixedOptions`, see `fixed-options.ts`). A setting it does not name, and every
   *  setting when it is absent or `{}`, stays as launched. Only this file carries it, so nothing the
   *  agent runs and no caller of its commands can set it. */
  fixedOptions?: FixedOptions;
  /** User-mode launch identity: principal, sentinel creds path, and the exec-able bearer command. */
  userAuth?: UserAuthLaunch;
};

/**
 * Write one launch's material to a fresh 0600 file in a fresh 0700 directory and return its path.
 *
 * `mkdtemp` rather than a predictable name: a pre-created or symlinked path in the world-writable
 * tmpdir cannot be raced, and a fresh file guarantees the private mode applies at CREATE (a mode
 * argument is ignored on an overwrite). {@link hardenPrivate} covers win32, where the Unix mode is
 * a no-op.
 *
 * REFUSES AN EMPTY MATERIAL rather than writing a file that says nothing. A launcher that computed
 * no material has a bug, and the downstream reader cannot tell that apart from a deliberate open
 * launch - which is precisely the silent-degradation this contract is not allowed to have.
 */
export function writeLaunchMaterial(material: LaunchMaterial): string {
  const present = Object.values(material).some((v) => v !== undefined);
  if (!present)
    throw new Error(
      "launch material: refusing to write an empty material file - a launch with nothing to hand the session must not reference one at all",
    );
  const dir = mkdtempSync(join(tmpdir(), DIR_PREFIX));
  hardenPrivate(dir, "dir"); // win32: mkdtemp's 0700 is a no-op, harden the ACL before the file lands
  const path = join(dir, MATERIAL_FILE);
  writeSecretFile(path, JSON.stringify(material));
  return path;
}

/**
 * Read a launch-material file, or throw a sentence naming the path.
 *
 * FAIL-CLOSED ON A PERMISSIVE MODE. A material file readable by group or other is not a material
 * file: it is the same disclosure this carrier exists to prevent, wearing a different hat. Refusing
 * is the only honest answer, because the alternative (read it anyway, warn) leaves the operator with
 * a session that works and a disclosure they will never look at again. Checked on POSIX only, where
 * the mode bits mean what they say; win32 privacy is the ACL {@link hardenPrivate} set at write.
 */
export function readLaunchMaterial(path: string): LaunchMaterial {
  let raw: string;
  try {
    if (process.platform !== "win32") {
      const mode = statSync(path).mode & 0o777;
      if (mode & 0o077)
        throw new Error(
          `is readable beyond its owner (mode ${mode.toString(8)}) - refusing to read connection material out of a file other local users can open`,
        );
    }
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`launch material: cannot read ${path} (${e instanceof Error ? e.message : String(e)})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`launch material: ${path} is not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`launch material: ${path} must contain a JSON object`);
  return validate(parsed as Record<string, unknown>, path);
}

/**
 * Grade what came off disk, because the WRITE-side refusal is not a read-side guarantee.
 *
 * {@link writeLaunchMaterial} refuses to write an empty material, and for a while that was the only
 * check. It is the wrong place for it to be alone: the reader is handed a path by an environment
 * variable, and a file that is empty, truncated, half-written or shaped wrong reaches it without
 * ever passing through the writer. `{}` parsed cleanly, produced a material with every field
 * undefined, and `configFromEnv` then filled in its defaults - so a launch that REFERENCED material
 * and got nothing usable resolved to the default broker with no credential. Open mode, silently,
 * on a launch that asked for the opposite. That is the exact silent degradation this carrier is
 * supposed to make impossible, arriving through the one door the write-side rule does not cover.
 *
 * So every field is graded here and a bad one throws. Unknown keys are ignored on purpose (a newer
 * launcher may carry a field this reader does not know), but a material with nothing this reader
 * RECOGNISES is refused: there is no launch it could correctly describe.
 */
function validate(raw: Record<string, unknown>, path: string): LaunchMaterial {
  const material: LaunchMaterial = {};
  const str = (key: "servers" | "creds" | "token" | "controlKey"): void => {
    const v = raw[key];
    if (v === undefined) return;
    if (typeof v !== "string" || !v.trim())
      throw new Error(`launch material: ${path} has a ${key} that is not a non-empty string`);
    // A key is used as given by every reader, the Hermes Python one included, so one that a reader
    // could be tempted to trim is refused instead.
    if (key === "controlKey" && v !== v.trim())
      throw new Error(`launch material: ${path} has a controlKey with whitespace around it`);
    material[key] = v;
  };
  str("servers");
  str("creds");
  str("token");
  str("controlKey");
  // `controlToken` is where a launcher from before the control exchange put the key, for a reader
  // that sends it to whatever listens on the control path. Refused rather than read under either
  // protocol.
  if (raw.controlToken !== undefined)
    throw new Error(
      `launch material: ${path} carries controlToken, the control key field of a release before the control exchange. ` +
        "This build reads controlKey and refuses the old field; launch with a launcher from the same release.",
    );
  if (raw.controlVersion !== undefined) {
    assertControlVersion(raw.controlVersion, `launch material ${path}`);
    material.controlVersion = raw.controlVersion;
  }
  // The key and its version travel together, and this reader will not guess which exchange a key
  // without one meant.
  if ((material.controlKey === undefined) !== (material.controlVersion === undefined))
    throw new Error(
      `launch material: ${path} has ${material.controlKey === undefined ? "a controlVersion without a controlKey" : "a controlKey without a controlVersion"}. ` +
        "The control key and its protocol version travel together; a launcher and connector from different releases refuse each other.",
    );
  if (raw.eventsRequired !== undefined) {
    if (raw.eventsRequired !== true)
      throw new Error(`launch material: ${path} has eventsRequired that is not exactly true`);
    material.eventsRequired = true;
  }
  if (raw.eventPayloadsWithheld !== undefined) {
    if (raw.eventPayloadsWithheld !== true) throw new Error(`launch material: ${path} has eventPayloadsWithheld that is not true`);
    material.eventPayloadsWithheld = true;
  }
  for (const key of ["askPermissions", "reasoningEvents"] as const) {
    if (raw[key] === undefined) continue;
    if (raw[key] !== true) throw new Error(`launch material: ${path} has ${key} that is not true`);
    material[key] = true;
  }
  if (raw.fixedOptions !== undefined) {
    try {
      material.fixedOptions = parseFixedOptions(raw.fixedOptions);
    } catch (e) {
      throw new Error(`launch material: ${path} carries an invalid fixedOptions: ${(e as Error).message}`);
    }
  }
  if (raw.userAuth !== undefined) {
    const u = raw.userAuth;
    if (typeof u !== "object" || u === null || Array.isArray(u))
      throw new Error(`launch material: ${path} has a userAuth that is not an object`);
    const { owner, actor, sentinelCredsPath, bearerCmd, managerOwnerMatch, mediatedManagerIngress, mediatedArtifacts,
      channelProfile, checkedEndpointIngress } = u as Record<string, unknown>;
    const named = { owner, actor, sentinelCredsPath };
    for (const [k, v] of Object.entries(named))
      if (typeof v !== "string" || !v.trim())
        throw new Error(`launch material: ${path} has a userAuth.${k} that is not a non-empty string`);
    if (!Array.isArray(bearerCmd) || bearerCmd.length === 0 || !bearerCmd.every((a) => typeof a === "string" && a))
      throw new Error(`launch material: ${path} has a userAuth.bearerCmd that is not a non-empty array of strings`);
    if (managerOwnerMatch !== undefined && typeof managerOwnerMatch !== "boolean")
      throw new Error(`launch material: ${path} has a userAuth.managerOwnerMatch that is not a boolean`);
    if (mediatedManagerIngress !== undefined && mediatedManagerIngress !== true)
      throw new Error(`launch material: ${path} has a userAuth.mediatedManagerIngress that is not true`);
    if (mediatedArtifacts !== undefined && mediatedArtifacts !== true)
      throw new Error(`launch material: ${path} has a userAuth.mediatedArtifacts that is not true`);
    if (channelProfile !== undefined && channelProfile !== "service-checked")
      throw new Error(`launch material: ${path} has an unsupported channel profile. Update the connector before launching this agent.`);
    if (checkedEndpointIngress !== undefined && (checkedEndpointIngress !== true || channelProfile !== "service-checked"))
      throw new Error(`launch material: ${path} requires a service-checked profile for checked endpoint ingress`);
    material.userAuth = {
      owner: owner as string,
      actor: actor as string,
      sentinelCredsPath: sentinelCredsPath as string,
      bearerCmd: bearerCmd as string[],
      ...(managerOwnerMatch === undefined ? {} : { managerOwnerMatch }),
      ...(mediatedManagerIngress === true ? { mediatedManagerIngress } : {}),
      ...(mediatedArtifacts === true ? { mediatedArtifacts } : {}),
      ...(checkedEndpointIngress === true ? { checkedEndpointIngress } : {}),
      ...(channelProfile === "service-checked" ? { channelProfile } : {}),
    } satisfies UserAuthLaunch;
  }
  if (Object.keys(material).length === 0)
    throw new Error(
      `launch material: ${path} carries nothing this reader recognises. A launch that references material and supplies none is a broken launcher, not an open-mode launch, so it is refused rather than defaulted.`,
    );
  return material;
}

/**
 * Discard one launch's material: unlink the file, and remove the private directory ONLY when this
 * module can tell it wrote that directory itself.
 *
 * THIS FUNCTION EXISTS BECAUSE ITS FIRST VERSION WAS DANGEROUS, and the shape of that mistake is
 * worth keeping in front of whoever edits it next. The first version removed the parent RECURSIVELY
 * whenever its basename began with the writer's prefix, under a comment claiming that proved the
 * directory came from here. It proved that a string starts with another string. A pointer set by
 * hand at any path whose parent happened to be named `cotal-launch-anything` took that parent and
 * every sibling file with it, and the gap between the unlink and the removal turned a concurrent
 * create into collateral deletion. A cleanup added to a security change must not be the most
 * destructive thing in it.
 *
 * So the directory removal is structural rather than a name test, and all four conditions hold or
 * the directory simply stays:
 *
 *  - the file is named exactly what {@link writeLaunchMaterial} names it;
 *  - its parent carries the writer's prefix;
 *  - that parent sits DIRECTLY in the OS temp root, resolved through symlinks on both sides so
 *    `/tmp` and a `/private/tmp` style real path compare equal;
 *  - and the removal is `rmdir`, which cannot recurse at all, so a directory holding anything else
 *    fails to go and is left exactly as it was found. That is the load-bearing one: the other three
 *    are defence in depth, while this one makes "anything else in here means this is not ours" true
 *    by construction rather than by intention. It is also what closes the race, because a file
 *    created between the file's removal and the directory's makes the directory's FAIL rather than
 *    making it destroy more.
 *
 * THE FILE, BY CONTRAST, IS UNLINKED UNCONDITIONALLY, and the asymmetry is deliberate rather than an
 * oversight. {@link LAUNCH_MATERIAL_ENV} names material for ONE launch, and by the time a discard
 * runs the session has already read it, so a pointer is a statement about a file that has served its
 * purpose, wherever it happens to live. A hand-set pointer at a file somebody wanted to keep is a
 * misuse of that variable rather than a case to defend. Deleting the named file is the operation the
 * caller asked for; deleting a directory is an inference about something the caller never named, and
 * an inference needs proof.
 *
 * Both halves are best effort: a discard that throws would turn tidy-up into a failed session, and
 * the state it would fail into is the state every launch had before this function existed.
 */
export function discardLaunchMaterial(path: string): void {
  const file = resolve(path);
  try {
    rmSync(file, { force: true });
  } catch {
    /* not ours to remove; the directory check below still refuses to guess */
  }
  const dir = dirname(file);
  if (basename(file) !== MATERIAL_FILE || !basename(dir).startsWith(DIR_PREFIX)) return;
  try {
    if (realpathSync(dirname(dir)) !== realpathSync(tmpdir())) return;
    // rmdir cannot recurse: anything else inside means this is not ours to delete.
    rmdirSync(dir);
  } catch {
    /* not empty, not there, or not resolvable: leaving it is always the safe answer */
  }
}
