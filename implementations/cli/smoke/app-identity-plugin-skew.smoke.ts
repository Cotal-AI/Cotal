/** A plugin that names its release is refused by a CLI of another release, with the remedy and
 *  nothing run, so a plugin an update left loaded never runs against a newer CLI quietly. The command
 *  runs in process, and a refusal sets `process.exitCode` as the CLI would exit; each call reads it
 *  and puts back the code it found, so the suite's own exit is its checks' and an earlier failure is
 *  never reset.
 *  Run: tsx implementations/cli/smoke/app-identity-plugin-skew.smoke.ts */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const home = mkdtempSync(join(tmpdir(), "cotal-appid-skew-"));
process.env.COTAL_HOME = home;

const { appIdentity, pluginSkew } = await import("../src/commands/app-identity.js");
const { cliVersion } = await import("../src/seed/paths.js");

let pass = 0;
const check = (name: string, ok: unknown) => { assert.ok(ok, name); pass++; console.log(`  ✓ ${name}`); };

async function run(positionals: string[], values: Record<string, unknown>): Promise<Record<string, unknown> & { code: number }> {
  const chunks: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
  const prior = process.exitCode;
  let code = 0;
  try { await appIdentity({ positionals, values, raw: [] } as Parameters<typeof appIdentity>[0]); }
  finally {
    process.stdout.write = write;
    code = Number(process.exitCode ?? 0);
    process.exitCode = prior;
  }
  return { ...(JSON.parse(chunks.join("").trim().split("\n").at(-1)!) as Record<string, unknown>), code };
}

try {
  const cli = cliVersion();
  check("a plugin of this CLI's release, or one that names none, is not refused", pluginSkew(cli, cli) === undefined && pluginSkew(undefined, cli) === undefined);
  const text = pluginSkew("0.0.1", cli);
  check("another release is refused with the restart remedy and its warning",
    !!text && text.includes("Restart OpenCode to finish the Cotal update") && text.includes("restarts every OpenCode chat you have open"));

  const refused = await run(["provision"], { name: "oc_chat", session: "ses_skew", "plugin-release": "0.0.1" });
  check("provision from a skewed plugin is refused before any work, and not retried", refused.ok === false && refused.retryable === false && refused.code === 1 &&
    String(refused.error).includes("Restart OpenCode to finish the Cotal update"));
  for (const verb of ["retire", "retire-session", "saved-approval", "reap"]) {
    const r = await run([verb], { dir: join(home, "none"), session: "ses_skew", "plugin-release": "0.0.1" });
    check(`${verb} from a skewed plugin is refused the same way`, r.ok === false && r.code === 1 && String(r.error).includes("Restart OpenCode"));
  }
  const matched = await run([], { "plugin-release": cli });
  check("a matching plugin reaches the command itself", matched.ok === false && matched.code === 1 && String(matched.error).startsWith("usage:"));
  console.log(`app-identity-plugin-skew: ${pass} checks passed`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
