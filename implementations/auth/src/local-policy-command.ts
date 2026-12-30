import type { Command } from "@cotal-ai/core";
import { CommandFailure, resolveMeshTarget, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { requestLocalPolicy, type LocalPolicyUnix } from "./local-policy-socket.js";
import { loadOwnerSecret, loadPinnedIdp } from "./store.js";

const usage = "cotal local-read-rule <set|remove> <person> <channel> --revision <revision> [--space <space>]";

/** Private command definition; stock registration does not expose it. */
export function localReadRuleCommand(unix: LocalPolicyUnix): Command {
  return {
    kind: "command",
    name: "local-read-rule",
    summary: "set or remove one person's channel read forbid from the auth host",
    prepareMeshTarget: false,
    flags: [
      { name: "space", type: "string", value: "<space>", description: "local self-hosted space" },
      { name: "revision", type: "string", value: "<revision>", description: "expected policy revision" },
    ],
    async run(args) {
      const [action, person, channel, extra] = args.positionals;
      const { space, revision } = args.values;
      if ((action !== "set" && action !== "remove") || !person || !channel || extra !== undefined || typeof revision !== "string")
        throw new CommandFailure("refused", "USAGE_INVALID", usage);
      const target = resolveMeshTarget(process.cwd(), { space: typeof space === "string" ? space : undefined, readOnly: true });
      if (target.mode !== "user" || target.userAuth?.remote)
        throw new CommandFailure("refused", "UNSUPPORTED", "local read rules require the self-hosted user-auth service");
      const dir = userAuthStateDir(target.root, target.space, { readOnly: true });
      if (!(await loadOwnerSecret(workspaceSecretStore(target.root), target.space)) || !loadPinnedIdp(dir))
        throw new CommandFailure("refused", "UNSUPPORTED", "this root does not hold the space's authoritative user-auth ledger; no rule request was sent");
      const written = await requestLocalPolicy(dir, { action, person, channel, revision }, unix);
      process.stdout.write(`Policy revision ${written}\n`);
    },
  };
}
