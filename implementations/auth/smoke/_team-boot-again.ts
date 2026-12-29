import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentDef } from "@cotal-ai/core";

interface Context {
  cotal: (args: string[]) => Promise<{ status: number | null; out: string }>;
  check: (name: string, cond: boolean, extra?: unknown) => void;
  home: string;
  root: string;
  space: string;
  server: string;
  idp: string;
  /** Sign this machine in as one of the IdP's two people. The sign-in before it is replaced. Returns their subject. */
  signIn: (person: "first" | "second") => Promise<string>;
  /** The account name that the IdP gives for the first person. */
  firstName: string;
  /** The scope of an agent's own grant, of any owner or of one. */
  readScope: (actor: string, owner?: string) => string[] | undefined;
  /** Whether the broker of the stack answers. */
  reachable: () => Promise<boolean>;
}

type Envelope = { error?: { code?: string; message?: string; remedy?: string }; result?: { kind?: string; route?: string; deploymentId?: string } };

/** A team that a signed-in person booted is stopped and booted again: by the same person, with fewer
 *  permissions, without a record of who booted it before, and by another person of the same space. */
export async function checkTeamBootAgain({ cotal, check, home, root, space, server, idp, signIn, firstName, readScope, reachable }: Context): Promise<void> {
  const agent = "files_team_again", witness = join(home, `${agent}.channels.json`), file = join(root, "team.yaml");
  writeFileSync(file, `apiVersion: cotal/v1\nkind: Mesh\nspace: ${space}\nagent: claude\nbroker: { servers: "${server}", auth: user, idp: "${idp}" }\nchannels:\n  general: { description: Open coordination. }\nagents:\n  ${agent}: { instructions: Witness. }\n`);
  const done = async (...args: string[]) => {
    const run = await cotal(args);
    if (run.status !== 0) throw new Error(`cotal ${args.join(" ")} ended with ${run.status}:\n${run.out}`);
  };
  const grant = (sub: string, scope: string) => done("actor", "grant", "cli", "--sub", sub, "--scope", scope, "--allow-subscribe", "general", "--allow-publish", "general");
  const boot = async (...more: string[]) => {
    rmSync(witness, { force: true });
    const run = await cotal(["team", "boot", file, ...more, "--json"]);
    return { out: run.out, status: run.status, envelope: JSON.parse(run.out.split("\n").find((line) => line.startsWith("{")) ?? "null") as Envelope | null };
  };
  type Boot = Awaited<ReturnType<typeof boot>>;
  /** What the agent holds in its session, when its own grant says the same. */
  const holds = async (owner?: string): Promise<string> => {
    for (const end = Date.now() + 90_000; !existsSync(witness) && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 200));
    const session = existsSync(witness) ? ((JSON.parse(readFileSync(witness, "utf8")) as AgentDef).capabilities ?? []).join() : "no session", row = readScope(agent, owner)?.join();
    return session === row ? session : `session ${session}, grant ${row}`;
  };
  const started = (run: Boot, route: string) => run.envelope?.result?.kind === "fresh-team-boot" && [undefined, "OPERATION_PARTIAL"].includes(run.envelope.error?.code) && run.envelope.result.route === route;
  const refused = async (run: Boot, code: string, why: RegExp) =>
    run.status !== 0 && run.envelope?.error?.code === code && why.test(run.envelope.error.message ?? "") && !await reachable() && !existsSync(witness);
  /** Stop the stack, which ends its agent with and without `--with-agents`. While the agent is still being started or ended the Manager refuses, so it is asked again. */
  const stop = async (...more: string[]) => {
    let run = await cotal(["down", "--yes", ...more, "--json"]);
    for (const end = Date.now() + 90_000; run.status !== 0 && run.out.includes("LIFECYCLE_BLOCKED") && Date.now() < end; run = await cotal(["down", "--yes", ...more, "--json"]))
      await new Promise((resolve) => setTimeout(resolve, 3000));
    if (run.status !== 0) throw new Error(`the stack was not stopped:\n${run.out}`);
  };

  // The space is prepared as the first boot's own refusal says: up without a Manager, a grant, down.
  await done("space", "create", space);
  await done("up", "--space", space, "--server", server, "--user-auth", "--idp", idp, "--no-manager");
  const first = await signIn("first"), second = await signIn("second");
  await signIn("first");
  await grant(first, "spawn,run,artifacts");
  await grant(second, "spawn,run,artifacts");
  await done("down", "--yes");

  const one = await boot(), oneHolds = await holds();
  check("control: a signed-in person boots a team, and its agent holds their file permission", started(one, "service-controller-resume") && oneHolds === "artifacts", { one, oneHolds });
  await stop();
  // The names of what a plain stop left in the space's seat records: nothing, or the next boot refuses.
  const seats = join(root, ".cotal", "seat-records", space), left = existsSync(seats) ? readdirSync(seats) : [];
  const same = await boot(), sameHolds = await holds();
  check("after a plain cotal down, which ends the agent, the same person starts it again without a question, and its agent holds the same",
    started(same, "service-controller-resume") && same.envelope?.result?.deploymentId !== one.envelope?.result?.deploymentId && sameHolds === "artifacts", { seatRecords: left, same, sameHolds });

  await grant(first, "spawn,run");
  await stop("--with-agents");
  const less = await boot(), lessHolds = await holds();
  check("after the person lost the file permission, the team starts again without it", started(less, "service-controller-resume") && lessHolds === "", { less, lessHolds });
  await stop();

  await signIn("second");
  const stranger = await boot(), insisting = await boot("--yes");
  check("another person of the space with a grant of their own is refused, also with --yes, and nothing starts",
    await refused(stranger, "CONFLICT", /another person booted this team before/) && await refused(insisting, "CONFLICT", /another person booted this team before/), { stranger, insisting });
  await signIn("first");

  // A boot whose launch spec names nobody, and one whose launch spec is gone, count the same.
  const specOf = (run: Boot) => join(root, ".cotal", "run", `${run.envelope?.result?.deploymentId}.json`), read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { owner?: string };
  const spec = specOf(less), { owner, ...unnamed } = read(spec);
  const question = new RegExp(`no readable record of who started it, and the team will run as ${firstName} \\(u_`);
  writeFileSync(spec, JSON.stringify(unnamed), { mode: 0o600 });
  const nobody = await boot();
  rmSync(spec);
  const gone = await boot();
  check("a boot that left no record of who started it is refused without --yes, naming that and the account the team will run as",
    owner !== undefined && await refused(nobody, "USAGE_INVALID", question) && await refused(gone, "USAGE_INVALID", question) && !nobody.envelope?.error?.message?.includes("changed"), { owner: owner !== undefined, nobody, gone });
  const said = await boot("--yes"), saidHolds = await holds();
  check("with --yes it starts with what that person holds now", started(said, "service-controller-resume") && saidHolds === "", { said, saidHolds });
  await stop();

  // The first person lost the file permission above, and the second one holds it.
  rmSync(specOf(said));
  await signIn("second");
  const asked = await boot(), unstarted = await refused(asked, "USAGE_INVALID", /left no readable record of who started it/);
  const taken = await boot("--yes"), other = taken.envelope?.result?.deploymentId ? read(specOf(taken)).owner : undefined, takenHolds = await holds(other);
  check("without that record another person is refused without --yes, and with --yes the agent holds the file permission of that person, not of the first one",
    unstarted && other !== undefined && other !== owner && asked.envelope?.error?.message?.includes(other) === true && started(taken, "service-controller-resume") && takenHolds === "artifacts",
    { asked, taken, others: other !== undefined && other !== owner, takenHolds });
  await stop();
}
