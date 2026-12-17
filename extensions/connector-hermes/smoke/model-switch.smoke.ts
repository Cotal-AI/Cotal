/**
 * The owner's `set-model` on a Hermes seat, inside the gateway (plugin/cotal/model_switch.py and the
 * adapter's `model` request): the model and reasoning effort the whole gateway runs from its next
 * turn, written to the managed profile, every chat's own `/model` and `/reasoning` cleared, and the
 * answer read back through Hermes's resolution. Refusals write nothing.
 *
 * The probe (model-switch.probe.py) runs the real switch and adapter over a stubbed Hermes that
 * resolves from the real file, once as 0.19 and once as the 0.18 floor, which has no per-model
 * reasoning resolution. This side grades them. The switch was also run against real Hermes 0.18.2 and
 * 0.19.0 gateway runners; that run is recorded in the pull request.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") skipSuite("the Hermes connector is Unix-only");

const { check, finish } = createSuite();
const python = ["python3", "python"].find((bin) => spawnSync(bin, ["-c", ""], { stdio: "ignore" }).status === 0);
if (!python) throw new Error("python is not on PATH, so the model switch cannot be verified");
const probe = fileURLToPath(new URL("./model-switch.probe.py", import.meta.url));
const plugin = fileURLToPath(new URL("../plugin", import.meta.url));

type Attempt = { ok?: Record<string, unknown>; refused?: string; message?: string };
type Out = Record<string, unknown> & {
  bad_effort: Attempt; unlisted: Attempt; unreadable: Attempt; both: Attempt; variant_only: Attempt; model_only: Attempt; block: Attempt; no_effort: Attempt;
  overrides_after_both: { model: object; reasoning: object; stored: Record<string, unknown> };
  adapter_answers: { id: string; data: unknown; error: string | null; code: string | null }[];
  adopted: { switched: unknown; unchanged: boolean; confirmation: string | null; cleared: boolean; reasoning: string };
};

for (const mode of ["full", "floor"] as const) {
  const res = spawnSync(python, ["-I", probe, plugin, mode], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH } });
  const line = res.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  if (res.status !== 0 || !line) throw new Error(`the probe did not run (${mode}):\n${res.stdout}\n${res.stderr}`);
  const out = JSON.parse(line.slice("RESULT ".length)) as Out;
  const at = (name: string) => `${mode}: ${name}`;

  check(at("an effort Hermes does not take is refused failed-precondition, naming the efforts"),
    out.bad_effort.refused === "failed-precondition" && /none, minimal, low/.test(out.bad_effort.message ?? ""), out.bad_effort);
  check(at("a model the provider does not list is refused not-found"), out.unlisted.refused === "not-found" && /nope/.test(out.unlisted.message ?? ""), out.unlisted);
  check(at("a model list Hermes cannot read is refused, not trusted"), out.unreadable.refused === "failed-precondition" && /no provider/.test(out.unreadable.message ?? ""), out.unreadable);
  check(at("a refusal writes nothing and clears no chat's override"), out.refused_untouched === true);

  check(at("the switch answers the model and effort Hermes resolves afterwards"), isDeepStrictEqual(out.both.ok, { model: "m-two", variant: "xhigh" }), out.both);
  check(at("the profile holds them, keeps the rest, and gets none of the gateway's overlay"),
    isDeepStrictEqual(out.file_after_both, { plugins: { enabled: ["cotal"] }, approvals: { mode: "manual" }, agent: { reasoning_effort: "xhigh" }, model: "m-two" }), out.file_after_both);
  check(at("every chat's own /model and /reasoning are cleared, the stored one too"),
    isDeepStrictEqual(out.overrides_after_both.model, {}) && isDeepStrictEqual(out.overrides_after_both.reasoning, {})
      && Object.values(out.overrides_after_both.stored).every((v) => v === null), out.overrides_after_both);
  check(at("each of those chats' cached agents is dropped"), isDeepStrictEqual(out.evicted_after_both, ["chat-a", "chat-c"]), out.evicted_after_both);

  check(at("a variant-only switch keeps the model and turns thinking off with none"), isDeepStrictEqual(out.variant_only.ok, { model: "m-two", variant: "none" }), out.variant_only);
  check(at("it reads no model list and leaves the chats' /model"), out.variant_only_catalog_reads === 0 && out.variant_only_kept_model_overrides === true && out.variant_only_cleared_reasoning === true, out);
  check(at("a model-only switch keeps the effort and the chats' /reasoning"),
    isDeepStrictEqual(out.model_only.ok, { model: "m-one", variant: "none" }) && out.model_only_kept_reasoning_overrides === true, out.model_only);
  check(at("a model block (a Windows custom endpoint) keeps its provider and endpoint"),
    isDeepStrictEqual(out.block.ok, { model: "m-two" }) && isDeepStrictEqual(out.block_file, { model: { default: "m-two", provider: "custom", base_url: "http://x/v1" } }), out.block_file);
  check(at("with no effort set the answer names no variant"), isDeepStrictEqual(out.no_effort.ok, { model: "m-two" }), out.no_effort);

  const [r1, r2, r3] = out.adapter_answers;
  check(at("the adapter's model request answers the switch's result"), r1?.id === "r1" && isDeepStrictEqual(r1.data, { model: "m-one" }) && r1.error === null, r1);
  check(at("a refusal reaches the sidecar with its code"), r2?.code === "failed-precondition" && /bogus/.test(r2.error ?? ""), r2);
  check(at("without the gateway's runner the request fails with no refusal code"), r3?.code === null && /no runner/.test(r3.error ?? ""), r3);
  check(at("adopted model and effort affect only the operator chat"),
    isDeepStrictEqual(out.adopted.switched, { model: "m-one", variant: "low" }) && out.adopted.unchanged, out.adopted);
  check(at("an expensive model requiring native confirmation never leaves a deferred typed mutation"),
    out.adopted.confirmation === "failed-precondition" && out.adopted.cleared && out.adopted.reasoning === "low", out.adopted);
}

finish();
