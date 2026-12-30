import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentDef } from "@cotal-ai/core";
import { LEGACY_WILDCARD_DEFAULT_AGENT } from "@cotal-ai/workspace";

export function installLaunchWitness(home: string): string {
  const bin = join(home, "bin");
  mkdirSync(bin);
  const fixture = join(import.meta.dirname, "fixtures", "default-persona-seat.mjs");
  writeFileSync(join(bin, "claude"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo 2.1.0; exit 0; fi
case "$COTAL_NAME" in
  foreground_default|managed_default|full_default|default_agent|launch_parent|empty_default|local_default|legacy_full_fg|legacy_full_managed|files_*) exec node '${fixture}' '${home}' ;;
  *) echo COTAL_PLACEMENT_NATIVE_REACHED ;;
esac
`, { mode: 0o700 });
  return bin;
}

type Context = {
  cotal: (args: string[]) => Promise<{ status: number | null; out: string }>;
  check: (name: string, cond: boolean, extra?: unknown) => void;
  home: string;
  root: string;
  space: string;
  grantFull: () => Promise<void>;
  /** The member's grant, narrow in its channels, with this scope. */
  grantScope: (scope: string) => Promise<void>;
  readGrant: (actor: string) => (Pick<AgentDef, "allowSubscribe" | "allowPublish"> & { scope: string[] }) | undefined;
};

/** `cotal up -f` on the member's stopped mesh, with one agent that names no capabilities and one that opts out. */
export async function checkTeamFilePermission({ cotal, check, home, root, space, grantScope, readGrant, server, idp }: Omit<Context, "grantFull"> & { server: string; idp: string }): Promise<void> {
  const file = join(root, "files-team.yaml"), names = ["files_team_default", "files_team_none"];
  writeFileSync(file, `apiVersion: cotal/v1\nkind: Mesh\nspace: ${space}\nagent: claude\nbroker: { servers: "${server}", auth: user, idp: "${idp}" }\nchannels:\n  general: { description: Open coordination. }\nagents:\n  ${names[0]}: { instructions: Witness. }\n  ${names[1]}: { instructions: Witness., capabilities: [] }\n`);
  const seen = async (name: string): Promise<string> => {
    const path = join(home, `${name}.channels.json`);
    for (const end = Date.now() + 90_000; !existsSync(path) && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 200));
    const session = existsSync(path) ? ((JSON.parse(readFileSync(path, "utf8")) as AgentDef).capabilities ?? []).join() : "no session", row = readGrant(name)?.scope.join();
    return session === row ? session : `session ${session}, grant ${row}`;
  };
  for (const [held, files] of [["role:default", ""], ["artifacts-read", "artifacts-read"], ["artifacts", "artifacts"]] as const) {
    await grantScope(`spawn,run,${held}`);
    const down = await cotal(["down", "--yes"]);
    for (const name of names) rmSync(join(home, `${name}.channels.json`), { force: true });
    const up = await cotal(["up", "-f", file]);
    const got = { default: await seen(names[0]!), none: await seen(names[1]!) };
    check(`the agents of a team file start with what the member holds, here ${files || "nothing"}, and one with an empty list without it`,
      up.status === 0 && got.default === files && got.none === "", { got, down: down.status, up: up.out });
  }
  // `up -f` starts a team once. A Manager service that is given the saved team starts it again at each of its own starts,
  // and asks the grant that the permission came from. `down` removes the saved team, so it is put back for the service.
  const runs = join(root, ".cotal", "run"), saved = readdirSync(runs).filter((name) => name.endsWith(".json")).map((name) => join(runs, name))
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs).at(-1)!;
  const team = readFileSync(saved), service = (...args: string[]) => cotal(["service", ...args, "--space", space]);
  const down = await cotal(["down", "--yes"]);
  const up = await cotal(["up", "--user-auth", "--idp", idp, "--detach", "--no-manager", "--server", server, "--space", space]);
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  writeFileSync(saved, team, { mode: 0o600 });
  const add = await service("add", "team-manager", "--preset", "manager", "--root", root, "--runtime", "pty", "--launch", saved,
    "--launch-sha256", createHash("sha256").update(team).digest("hex"));
  // A Manager that still starts or retires an agent refuses to stop, and says to try again once that is done.
  const settled = async (...args: string[]) => {
    let run = await service(...args);
    for (const end = Date.now() + 60_000; run.status !== 0 && run.out.replace(/\s+/g, " ").includes("has pending blockers") && Date.now() < end; run = await service(...args))
      await new Promise((resolve) => setTimeout(resolve, 1000));
    return run;
  };
  const starts = async (...args: string[]) => {
    for (const name of names) rmSync(join(home, `${name}.channels.json`), { force: true });
    const run = await settled(...args);
    const [holds, none] = run.status === 0 ? [await seen(names[0]!), await seen(names[1]!)] : ["not started", "not started"];
    return { status: run.status, holds, none, out: run.out, log: (await service("logs", "team-manager")).out.slice(-3000) };
  };
  const kept = await starts("start", "team-manager");
  check("control: a Manager that starts the saved team again gives its agent the same file permission while the member's grant is the same one",
    kept.status === 0 && kept.holds === "artifacts" && kept.none === "", { kept, down: down.out, up: up.out, add: add.out });
  await grantScope("spawn,run,role:default");
  const lost = await starts("restart", "team-manager", "--with-agents", "--yes");
  check("after the member lost the permission, the restarted Manager starts the team's agent without it", lost.status === 0 && lost.holds === "" && lost.none === "", lost);
  // What comes next starts another mesh at this address.
  const stopped = await settled("stop", "team-manager", "--with-agents", "--yes"), off = await cotal(["down", "--yes"]);
  if (stopped.status !== 0 || off.status !== 0) throw new Error(`the team's Manager or its stack did not stop:\n${stopped.out}\n${off.out}`);
}

export async function checkDefaultPersonaLaunches({ cotal, check, home, root, space, grantFull, grantScope, readGrant }: Context): Promise<void> {
  const cli = (...args: string[]) => cotal([...args, "--space", space]);
  const writePersona = (name: string, frontmatter: string) =>
    writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\n${frontmatter}\n---\nLaunch witness.\n`);
  const witness = (name: string) => {
    const path = join(home, `${name}.channels.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Pick<AgentDef, "subscribe" | "allowSubscribe" | "allowPublish" | "capabilities"> : undefined;
  };
  const inherited = (name: string) => {
    const got = witness(name);
    return got !== undefined && JSON.stringify([got.subscribe, got.allowSubscribe, got.allowPublish]) === '[[],["general"],["general"]]';
  };
  // An ordinary prompt edit must leave the policy declared by the file intact.
  const defaultPath = join(root, ".cotal", "agents", "default.md");
  writeFileSync(defaultPath, `${readFileSync(defaultPath, "utf8")}\nEdited prompt for the launch smoke.\n`);
  const fg = await cli("spawn", "--name", "foreground_default");
  check("a narrow member launches the standard persona in the foreground with only their channels", fg.status === 0 && inherited("foreground_default"), { out: fg.out, acl: witness("foreground_default") });
  const managed = await cli("spawn", "-d", "--name", "managed_default");
  check("a narrow member launches the standard persona through the Manager with only their channels", managed.status === 0 && inherited("managed_default"), { out: managed.out, acl: witness("managed_default") });
  const narrowRow = readGrant("managed_default");
  check("the managed row carries the same narrow grant as the launched connector", JSON.stringify([narrowRow?.allowSubscribe, narrowRow?.allowPublish]) === '[["general"],["general"]]', narrowRow);
  // The shipped persona asks for its starter's files. This member holds none, then only opening, then both.
  let started = 0;
  const files = async (route: "fg" | "managed", persona: string | undefined, ...more: string[]): Promise<string> => {
    const name = `files_${route}_${++started}`;
    const run = await cli("spawn", ...(route === "managed" ? ["-d"] : []), ...(persona === undefined ? [] : [persona]), "--name", name, "--no-events", ...more);
    const seen = witness(name)?.capabilities, row = route === "managed" ? readGrant(name)?.scope : seen;
    if (route === "managed" && run.status === 0) await cli("stop", "--name", name);
    return run.status === 0 && JSON.stringify([...(row ?? [])].sort()) === JSON.stringify([...(seen ?? [])].sort()) ? [...(seen ?? [])].sort().join() : `status ${run.status}, session ${seen}, grant ${row}: ${run.out}`;
  };
  if (managed.status === 0) await cli("stop", "--name", "managed_default");
  writePersona("own_list", "capabilities: [spawn]"); writePersona("no_list", ""); writePersona("none_at_all", "capabilities: []"); writePersona("lists_files", "capabilities: [artifacts]");
  for (const route of ["fg", "managed"] as const) {
    await grantScope("spawn,run,role:default");
    const without = await files(route, undefined);
    await grantScope("spawn,run,role:default,artifacts-read");
    const opening = await files(route, undefined);
    await grantScope("spawn,run,role:default,artifacts");
    const sending = await files(route, undefined);
    check(`the standard persona starts with the member's own file permission, and without one where the member has none (${route})`,
      without === "run,spawn" && opening === "artifacts-read,run,spawn" && sending === "artifacts,run,spawn", { without, opening, sending });
    const own = { list: await files(route, "own_list"), unnamed: await files(route, "no_list"), none: await files(route, "none_at_all") };
    check(`a file with a list of its own keeps it, an empty one too, and one without a list takes the permission (${route})`, own.list === "spawn" && own.none === "" && own.unnamed === "artifacts", own);
    const optedOut = { standard: await files(route, undefined, "--no-files"), listed: await files(route, "lists_files", "--no-files"), control: await files(route, "lists_files") };
    check(`--no-files starts the standard persona and one that lists the permission without it (${route})`, optedOut.standard === "run,spawn" && optedOut.listed === "" && optedOut.control === "artifacts", optedOut);
  }
  await grantScope("spawn,run,tags,role:default");
  writePersona("explicit_wide", 'allowSubscribe: [">"]\nallowPublish: [">"]');
  const wide = await cli("spawn", "explicit_wide", "--no-events");
  check("a written wildcard remains a delegation refusal for a narrow member", wide.status !== 0 && wide.out.includes("delegation only narrows") && wide.out.includes("read [>]"), wide.out);
  const wideManaged = await cli("spawn", "-d", "explicit_wide", "--no-events");
  check("the Manager also refuses a written wildcard for that member", wideManaged.status !== 0 && wideManaged.out.includes("delegation only narrows") && wideManaged.out.includes("read [>]"), wideManaged.out);
  writePersona("empty_default", "");
  const empty = await cli("spawn", "-d", "empty_default", "--no-events");
  const emptyChannels = witness("empty_default");
  check("a custom file with no channel fields still grants nothing through the CLI", empty.status === 0 && JSON.stringify([emptyChannels?.subscribe, emptyChannels?.allowSubscribe, emptyChannels?.allowPublish]) === '[[],[],[]]', { out: empty.out, emptyChannels });
  if (empty.status === 0) await cli("stop", "--name", "empty_default");
  const starterFile = readFileSync(defaultPath, "utf8");
  const catalog = join(root, ".cotal", "agents");
  writeFileSync(defaultPath, LEGACY_WILDCARD_DEFAULT_AGENT);
  chmodSync(catalog, 0o500);
  try {
    for (const [route, flags] of [["fg", []], ["managed", ["-d"]]] as const) {
      const refused = await cli("spawn", ...flags, "--name", `legacy_narrow_${route}`, "--no-events");
      check(`a read-only legacy default with a narrow starter keeps its old delegation refusal (${route})`, refused.status !== 0
        && refused.out.includes("delegation only narrows") && !refused.out.includes("cannot read persona"), refused);
    }
    await grantFull();
    for (const [route, flags] of [["fg", []], ["managed", ["-d"]]] as const) {
      const name = `legacy_full_${route}`;
      const launched = await cli("spawn", ...flags, "--name", name, "--no-events");
      const channels = witness(name);
      check(`a read-only legacy default with a full starter still launches (${route})`, launched.status === 0
        && JSON.stringify([channels?.subscribe, channels?.allowSubscribe, channels?.allowPublish]) === '[[],[">"],[">"]]'
        && readFileSync(defaultPath, "utf8") === LEGACY_WILDCARD_DEFAULT_AGENT, { launched, channels });
      if (route === "managed" && launched.status === 0) await cli("stop", "--name", name);
    }
  } finally {
    chmodSync(catalog, 0o700);
    writeFileSync(defaultPath, starterFile);
  }
  const full = await cli("spawn", "--name", "full_default", "--no-events");
  const fullChannels = witness("full_default");
  check("a full operator keeps wildcard channel access and starts with no subscriptions", full.status === 0 && JSON.stringify([fullChannels?.subscribe, fullChannels?.allowSubscribe, fullChannels?.allowPublish]) === '[[],[">"],[">"]]', { out: full.out, fullChannels });
  writePersona("launch_parent", "allowSubscribe: [general]\nallowPublish: [general]\ncapabilities: [spawn, run, role:default]");
  const parent = await cli("spawn", "-d", "launch_parent", "--no-events");
  const ready = parent.status === 0 && inherited("launch_parent");
  check("the narrow parent agent joins before calling cotal_spawn", ready, parent.out);
  if (ready) {
    writeFileSync(join(home, "spawn.request"), "default");
    const result = join(home, "spawn.result.json");
    for (let i = 0; i < 450 && !existsSync(result); i++) await new Promise(resolve => setTimeout(resolve, 100));
    const reply = existsSync(result) ? JSON.parse(readFileSync(result, "utf8")) as { isError?: boolean } : undefined;
    check("a narrow agent launches the standard persona via cotal_spawn with only its channels", reply !== undefined && !reply.isError && inherited("default_agent"), { reply, acl: witness("default_agent") });
    const childGrant = readGrant("default_agent");
    check("the helper's ledger grant is narrow even though its parent's owner holds everything", JSON.stringify([childGrant?.allowSubscribe, childGrant?.allowPublish]) === '[["general"],["general"]]', childGrant);
    if (reply && !reply.isError) await cli("stop", "--name", "default_agent");
  }
  if (parent.status === 0) await cli("stop", "--name", "launch_parent");
}

export async function checkLocalDefaultPersona(cotal: Context["cotal"], check: Context["check"], home: string, space: string, server: string, mode: string[]): Promise<void> {
  try {
    const start = await cotal(["up", "--no-manager", "--space", space, "--server", server, ...mode]);
    if (start.status !== 0) throw new Error(start.out);
    const path = join(home, "local_default.channels.json");
    rmSync(path, { force: true });
    const result = await cotal(["spawn", "--space", space, "--name", "local_default", "--no-events"]);
    const acl = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Pick<AgentDef, "subscribe" | "allowSubscribe" | "allowPublish"> : undefined;
    check(`${mode.length ? "open" : "fixed-credential"} foreground keeps wildcard channels without joining any`, result.status === 0 && JSON.stringify([acl?.subscribe, acl?.allowSubscribe, acl?.allowPublish]) === '[[],[">"],[">"]]', { out: result.out, acl });
  } finally { await cotal(["down", "--yes"]); }
}
