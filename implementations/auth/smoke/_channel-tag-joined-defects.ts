import assert from "node:assert/strict";
import { decide, memberKey, person, pin } from "./_channel-tag-decision-fixture.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";

async function landedSaveStaysSilent(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const variant of ["visible", "hidden", "left"] as const) {
    const { f } = await effectFixture(broker, account, neutralSave);
    try {
      const original = await f.register(person, "7");
      const before = await f.read(), basis = await pin(f);
      if (variant === "hidden") f.beforeHandoff(() => f.setVisibility("absent"));
      if (variant === "left") f.beforeHandoff(() => f.editHere(head => ({ ...head, members: { ...head.members, [memberKey]: "interval-2" } })));
      const result = await decide(f, original, basis);
      const after = await f.read();
      const terminal = after.head.registrations[original.key]?.terminal;
      assert.equal(terminal?.kind, "stored", `${variant}: the Save landed`);
      assert.equal(after.position, before.position + (variant === "left" ? 3 : 2), `${variant}: marker, Save${variant === "left" ? " and the member edit" : ""}`);
      if (variant === "visible") {
        assert.deepEqual(result, { kind: "stored", terminal, application: { kind: "reply", reply: { v: 1, id: original.transportId, ok: true,
          data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } } });
      } else {
        assert.deepEqual(result, { kind: "unresolved", application: { kind: "silent" } }, `${variant}: a silent application discloses no stored result`);
      }
      assert.deepEqual(await f.read(), after);
    } finally { await f.close(); }
  }
}

export function joinedDefectCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["P1 a landed Save is returned as stored only with a replied application", () => landedSaveStaysSilent(broker, account)],
  ] as const;
}
