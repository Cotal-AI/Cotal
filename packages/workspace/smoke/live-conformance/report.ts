/** The live conformance suite's results as markdown: one table per harness, one row per cell. */
import type { CellResult } from "./cells.js";

const MARK: Record<CellResult["verdict"], string> = { pass: "pass", fail: "**fail**", "not-served": "not served", "no-evidence": "no evidence" };
const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderResults(route: string, results: { harness: string; version: string; model: string; cells: CellResult[]; error?: string }[]): string {
  const lines = [`# Live conformance results (plan 8.2)`, "", `Route: ${route === "mock" ? "the suite's own scripted provider (mock)" : "the operator's real credentials and routes"}. ${new Date().toISOString()}`, ""];
  const tally = (r: { cells: CellResult[] }) => (["pass", "fail", "not-served", "no-evidence"] as const).map((v) => `${r.cells.filter((c) => c.verdict === v).length} ${MARK[v].replace(/\*/g, "")}`).join(", ");
  for (const r of results) {
    lines.push(`## ${r.harness}${r.version ? ` (${r.version})` : ""}`, "");
    if (r.model) lines.push(`Model: \`${r.model}\`. ${tally(r)}.`, "");
    if (r.error) lines.push(`> ${esc(r.error)}`, "");
    if (r.cells.length) {
      lines.push("| # | Cell | Result | Detail |", "| --- | --- | --- | --- |");
      for (const c of r.cells) lines.push(`| ${c.n} | ${esc(c.cell)} | ${MARK[c.verdict]} | ${esc(c.detail)} |`);
      lines.push("");
    }
  }
  return lines.join("\n");
}
