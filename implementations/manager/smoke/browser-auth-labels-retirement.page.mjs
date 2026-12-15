import { epCall } from "../../../packages/core/dist/endpoint-call.js";

export async function attemptRetirement(nc, cfg, ordinary, caller) {
  const command = "retire-lifecycle";
  const { contract } = caller.service.commands.get(command);
  const bind = caller.service.responder;
  return epCall(nc, cfg.space, { mode: "one" }, {
    endpoint: "auth", command, contract, caller: ordinary, bind,
    target: { mode: "exact", ...cfg.retirement.target }, args: cfg.retirement.args,
  }, { deadlineMs: 5000, currentEpoch: () => bind.epoch });
}
