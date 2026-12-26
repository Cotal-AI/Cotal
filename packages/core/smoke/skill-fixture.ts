export const skillText = (name: string, body = "A useful instruction.") => `---\nname: ${name}\ndescription: Help with ${name}.\n---\n${body}\n`;

export const manifest = { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "example", version: "1.0.0", description: "Example package" };

export const model = {
  format: "cotal-operating-model/v1", purpose: "Work together", roles: { writer: { guidance: "writer.md", skills: ["check-copy"] } },
  values: { lead: { ask: "Who leads?", neededBy: ["writer"] } },
  choices: { count: { default: 2, minimum: 1 }, style: { default: "plain", allowed: ["plain", "formal"] } },
};

export function fixture(extra: Record<string, string | Uint8Array> = {}): Map<string, Uint8Array> {
  return new Map(Object.entries({ "plugin.json": JSON.stringify(manifest), "skills/write-copy/SKILL.md": skillText("write-copy"), ...extra })
    .map(([path, text]) => [path, typeof text === "string" ? Buffer.from(text) : text]));
}

export function modelFiles(value = model): Record<string, string> {
  return {
    "ai.cotal/operating-model.json": JSON.stringify(value),
    "ai.cotal/writer.md": "Ask {{ lead }} for {{count}} reviews in {{style}} language.\n",
    "ai.cotal/skills/check-copy/SKILL.md": skillText("check-copy"),
  };
}
