/**
 * §3.1's mapping, driven against a REAL Claude session JSONL — not a fixture.
 *
 * **Why a real session is the requirement and not a preference.** This lane's founding defect was a
 * class whose entire purpose was "never consume a partial record" passing a full mutation sweep,
 * because every hand-written fixture happened to end on a record boundary. A fixture author writes
 * the records the spec describes; a real session contains the records the harness actually emits.
 * Everything this suite found, it found in the gap between those two sets.
 *
 * ---------------------------------------------------------------------------------------------
 * THREE RULES GOVERN WHAT THIS SUITE MAY READ AND SAY. **RULES 1 AND 2 ARE INDEPENDENT CONTROLS
 * AND NEITHER IS REDUNDANT WITH THE OTHER — do not remove one on the grounds that the other covers
 * it.** Rule 1 bounds WHICH files may be opened; rule 2 bounds WHAT may leave this process. A
 * suite that obeyed only rule 1 would still print the contents of whatever it was pointed at; a
 * suite that obeyed only rule 2 would still open files it has no business opening, and "we read it
 * but printed nothing" is not a defence for reading it. They fail in different directions.
 *
 *   1. **Never glob a session directory.** A session is addressed by an exact path: the committed
 *      fixture, or one file named by `COTAL_AGUI_SESSION`. Walking `~/.claude/projects/` would make
 *      the suite's input whatever the operator happened to be doing that afternoon.
 *   2. **Never print record content.** Failures report counts, byte offsets, type names and key
 *      names. Never a text body, a prompt, a tool input, or a tool result. A smoke that dumps the
 *      offending record on failure is a content exfiltration path that only fires when something
 *      goes wrong, which is the worst possible time for it to fire.
 *   3. **Another session only behind an explicit env var, never a default and never a glob.**
 *      `COTAL_AGUI_SESSION` names one file. There is no search, no "latest", no directory.
 * ---------------------------------------------------------------------------------------------
 *
 * **TWO ARMS, ONE SUITE, AND ONLY ONE OF THEM RUNS IN CI.**
 *
 *   `pnpm smoke:agui-map`       GATED. Points this suite at `fixtures/session-shape.jsonl`, a
 *                               fixture DERIVED from a real session by
 *                               `scripts/redact-claude-session.mjs`. Every cell runs.
 *   `pnpm smoke:agui-map:real`  UNGATED, and declared so in the gate inventory. Names an
 *                               operator's own session through `COTAL_AGUI_SESSION`.
 *
 * **The derived fixture does not undermine this suite's founding argument, and it is worth being
 * precise about why, because a fixture is exactly what the argument objects to.** The objection is
 * to an AUTHORED fixture: a person writes the records the spec describes, and the spec is what was
 * wrong. This fixture is not authored. It is a real session with every field it carries built into
 * a fresh object from the declared field set, identifiers replaced through a stable pseudonym map
 * so every equality relation survives, and free text collapsed to a placeholder that preserves only
 * emptiness. The RECORDS are the harness's; only the strings are gone. All 46 shape cells passed
 * against it unchanged on the first run, which is the evidence that the derivation preserved what
 * they assert.
 *
 * **What the real arm still buys, since it would otherwise be ceremony.** Two things, and both are
 * failures the fixture cannot have. A fixture is a SNAPSHOT: a harness that starts emitting a new
 * `origin.kind` tomorrow throws in production, and the committed file will never show it, because
 * the file cannot change on its own. And the redactor itself encodes a belief about which fields
 * matter, which is the SAME belief the mapper encodes, so a fixture built by it cannot catch a
 * field they are both wrong about. The real arm shares neither property.
 *
 * A green from the real arm is only ever a claim about the session it names, and it names it.
 *
 * **What this suite does NOT re-prove: that the emitted events conform to the AG-UI schemas.** The
 * mapper never hand-builds an event object — every event leaves through a `connector-core`
 * constructor, and `agui-conformance.smoke.ts` parses every one of those constructors' output with
 * the real zod schema that owns it. Re-parsing here would be a second mechanism preventing one
 * outcome, and this lane's rule is that two mechanisms make a cell asserting the outcome prove
 * neither. What is unproven WITHOUT a real session, and therefore what this suite is for, is
 * SELECTION (which records become events), IDENTITY (what the ids are keyed on), and BRACKETING
 * (whether the sequence a real session produces is well-formed).
 *
 * MUTATION LEDGER — verdicts as NAMES, never counts, and **this header goes stale silently every
 * time a cell is added, so re-measure before trusting it**. All restores verified by the tool, and
 * the tree swept clean afterwards with an instrument first proven able to see dirt (plant → detect
 * → remove); "clean" is also what a blind sweep returns.
 *
 * **THE ARM IS PART OF EACH VERDICT.** `[A]` is the 30-record headless capture, `[B]` the
 * 5938-record interactive one. A kill on `[A]` says little about a cell whose subject barely occurs
 * there: the tool-call and bracket cells see a handful of blocks on `[A]` and hundreds on `[B]`, so
 * grading them on `[A]` alone would have been the "green list you choose" mistake in miniature.
 *
 *   M1  [A] pass `signature` into `reasoningMessageContent`  -> **SURVIVED**, and that is recorded
 *       rather than deleted: the constructor returns an explicit field literal (in `agui.ts`), so
 *       an unknown ARGUMENT key cannot reach the output at all. The outcome cell was riding a
 *       barrier it did not assert. It is why `mechanism:*` exists, and M1 stays in the ledger
 *       because a survivor that produced a fix is the most useful line in it.
 *   M1b [A] put the signature into `cotal` instead (the real channel — passed by reference)
 *       -> KILLED `real:no-signature-KEY-is-emitted-by-any-event-of-a-real-session`
 *   M2  [A] skip thinking blocks that carry a signature
 *       -> KILLED `real:a-signed-thinking-block-still-EMITS-its-reasoning-minus-the-signature`
 *   M3  [A] force the read offset to 0 -> **WRONG-RED**, not a kill: the seal is verified at the
 *       cursor offset (`JsonlFileSource.read`), so it threw before reaching the cell it named.
 *       Red is not proof, and the tool refusing to score it is the only reason that is known.
 *   M3b [A] make each record's cursor point at its own START instead of its end
 *       -> KILLED `source:resuming-from-record-k-yields-exactly-the-records-after-k`
 *   M4  [A] drop the `origin.kind === "human"` test from the prompt rule
 *       -> KILLED `defect-B:so-the-rule-AS-SPECIFIED-opens-no-run-on-THIS-real-session`
 *       **STALE: that cell no longer exists.** The A/B split replaced the `defect-B:*` block, so
 *       this row grades a suite that is gone. Kept visible rather than deleted, because a ledger
 *       row silently outliving its cell is exactly the drift this header warns about — and it is
 *       re-run below as M8 against what replaced it.
 *   M5  [A] make the constructor spread its input (`...o`)
 *       -> KILLED `mechanism:the-event-constructor-DROPS-an-unknown-key`
 *   M6  [B] drop `TOOL_CALL_END` — graded on B because A carries too few tool blocks for the cell
 *       to be doing work -> KILLED `real:every-tool_use-block-became-a-START-ARGS-END-triple`
 *   M7  [B] make the RESULT name an id no START opened
 *       -> KILLED `real:every-RESULT-names-a-toolCallId-that-a-START-opened`
 *
 *   ⚠️ M8/M9 — **BOTH PREDICTIONS WERE WRONG, AND THE PAIR IS THE MOST INSTRUCTIVE ROW HERE.**
 *       M8 (drop the `promptSource` run-opening test) was predicted to KILL and **SURVIVED**. M9
 *       (drop the compaction exclusion) was predicted to survive as a one-sided redundancy, and did
 *       — but so did M8, which is the part I did not see coming. **The two exclusions MASK EACH
 *       OTHER.** On every capture available, a string-content `user` entry either carries
 *       `promptSource` (all 67 mesh deliveries) or is the compaction summary, so whichever check is
 *       removed the other still excludes exactly the same records. Each mutant was EQUIVALENT over
 *       the real population — and **equivalent is the HIGHER-severity outcome, not the lower one**:
 *       survival is the single case where a blind cell and an absent mutation are indistinguishable.
 *       No outcome cell over a real session can ever discriminate this pair.
 *   M8b [B] same mutation, graded against a record only the run-opening test can refuse
 *       -> KILLED `mechanism:promptSource-ALONE-excludes-a-record-the-compaction-marker-does-not`
 *       **STALE — that cell is gone.** `promptSource` is no longer the gate, so the record it
 *       used (origin `channel`, no `promptSource`) now correctly OPENS a run. Re-graded as M12.
 *   M9b [B] same mutation, graded against a stamped compaction record the run-opening test admits
 *       -> KILLED `mechanism:the-compaction-marker-ALONE-excludes-a-record-promptSource-does-not`
 *
 *       **Those two cells build their records BY HAND, and that limit is theirs:** they prove each
 *       mechanism discriminates, and prove nothing about a real entry point reaching it. The
 *       population cell (`split:every-run-opened-came-from-an-ATTRIBUTABLE-record`) is the
 *       half that walks 5938 real records. **Neither is sufficient alone and the pair is stated as
 *       a pair** — the same shape as the `[P5]` probe composing with `smoke:cas-preflight-cluster`.
 *
 * RE-GRADED UNDER THE ENUMERATION — all `[B]`, all KILLED on the cell named:
 *   M10 remove `channel` from `ORIGIN_RULE` -> `split:the-real-session-DOES-open-runs-without-a-synthetic-opener`
 *   M11 make `task-notification` open a run -> `split:a-task-notification-opens-NO-run`
 *   M12 make an absent origin open a run    -> **RE-AIMED.** Its cell was retired when the
 *       absent-origin table landed — see M17, which is the same claim at the record the new rule
 *       cannot open: origin-less with NO `promptSource` at all.
 *   M13 drop the compaction exclusion       -> `mechanism:the-compaction-marker-ALONE-excludes-a-record-promptSource-does-not`
 *
 * **AND THE MASKING IS GONE, which is the result worth reading.** Under the old `promptSource` gate,
 * M9 SURVIVED: the compaction record was excluded twice over, so removing either check changed
 * nothing. Under the enumeration its `origin.kind` is `channel`, which now opens a run, so the
 * compaction marker is the ONLY thing refusing it — and M13 kills. **The same mutation flipped from
 * equivalent to lethal because the surrounding rule changed, not because the cell did.** A kill set
 * is a property of the code as it stands, and this pair is the demonstration.
 *
 * **⚠️ THE HUMAN ARM IS DECLARED-UNMEASURED.** Every capture available contains ZERO human-typed
 * prompts — `~/.claude/history.jsonl` reports 0 for all three sessions and 0 for this project — so
 * `UNMEASURED:a-spec-shaped-human-prompt-opens-a-run-attributed-human` drives a record built from
 * §3.1's measurement rather than read from a file. **It grades the code path, not the harness's real
 * shape. A green here must NOT be read as "human prompts work."**
 *
 * BRACKETING — graded on `[B]`, both KILLED `real:the-WHOLE-real-sequence-brackets`:
 *   M14 assistant text emits CONTENT with no START
 *   M15 assistant text emits START with no END
 *
 *   M15 first came back **ERROR, not a verdict**: `textMessageEnd({ messageId, timestamp: ts }),`
 *   appears twice (user and assistant), and the tool **refused an ambiguous target rather than
 *   mutating both**. Worth a line, because the wrong outcome there is not a false red — it is a
 *   mutation that quietly breaks a second call site and a kill you then attribute to the first.
 *   Narrowed to a two-line anchor including the CONTENT call, and it killed.
 *
 * THE ABSENT-ORIGIN TABLE — graded on `[B]`, both KILLED on the cell named, both PREDICTED:
 *   M16 `sdk: "sdk"` -> `sdk: null`     -> `mechanism:an-sdk-prompt-opens-a-run-REGARDLESS-of-entrypoint`
 *   M17 origin-less + no `promptSource` returns `"sdk"`
 *                                       -> `mechanism:an-origin-less-record-with-NO-promptSource-opens-no-run`
 *
 *   M20 delete the `system` row       -> `mechanism:an-origin-less-record-with-promptSource-system-is-refused-WITHOUT-throwing`
 *
 *   M20 is the one that grades a row entered on someone ELSE'S measurement. `"system"` on an
 *   absent-origin record appears 0× in my 129,910-record corpus and 81× in §3.1's, on a capture that
 *   is not on this machine. Deleting the row makes the mapper throw, and the cell catches the throw
 *   rather than letting it escape — uncaught it would kill the process before the cell name printed,
 *   which is red and unattributable.
 *
 *   M16 is `sdk: null` and not a deletion ON PURPOSE. Deleting the key makes the value unmeasured,
 *   so the mapper THROWS and the suite dies before the cell — red, and the wrong red. `null` keeps
 *   the value known and flips only the answer, which is the thing under test.
 *
 * BUILD PROVENANCE — graded by a CONTROL, not by a mutation, and the difference is stated rather
 * than filed under one heading. Staleness was PLANTED (`touch connector-core/src/agui.ts`) before
 * the guard was trusted: rc=1, zero cells executed, refusal naming the package and both timestamps.
 * An unfired guard and an absent guard are otherwise indistinguishable.
 *
 * WHICH ARTIFACT RAN — established by EXECUTION, not by reading import lines. `connector-core/dist`
 * renamed away: the mapper fails `ERR_MODULE_NOT_FOUND`. `packages/core/dist` renamed away: it fails
 * again, and the failing importer is `connector-core/dist/config.js` — **a transitive crossing that
 * no audit of this file's imports could have seen.** Both restored; tree clean after. The three
 * relevant symlinks all resolve inside this worktree, so no other lane's build can change what runs
 * here — measured with `readlink -f`, not inherited.
 *
 * **EVERY ROW IN THIS LEDGER NOW CARRIES A VERDICT** — the ones that are not kills (M1, M3, M8, M9)
 * are explained above rather than dropped. **That is a claim about the ROWS, not about the cells:**
 * it says no mutation was written and left unrun, NOT that every cell in this file has been shown
 * to depend on the code it names. A cell with no mutation aimed at it is still ungraded, and the
 * `UNMEASURED:` cell is additionally unmeasured — a different defect from an ungraded one.
 *
 * ---------------------------------------------------------------------------------------------
 * THE DENOMINATOR, stated because every "88 sessions" claim in this file rests on it.
 *
 * The session set is every `*.jsonl` file one level inside a directory of `~/.claude/projects`, on
 * this machine, at the time of the sweep: **88 files, 129,910 records.** A session is counted if it
 * parses line-by-line as JSON; unparseable lines are skipped, whole files are not. **Nothing outside
 * that shape is counted, and a session stored differently would be invisible to it in exactly the
 * way a `*.ts`-only search is invisible to a JS renderer.** Every count below — `entrypoint` × 2
 * values, `promptSource: "sdk"` × 21, absent × 66, `"system"`-on-absent-origin × 0 — is a claim
 * about that set and not about the harness in general.
 * ---------------------------------------------------------------------------------------------
 *
 * Run: pnpm smoke:agui-map           (needs a session; see the refusal message)
 */
import { readFileSync, existsSync, writeFileSync, appendFileSync, mkdtempSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { AguiBrackets, reasoningMessageContent, type AguiEvent } from "../../connector-core/src/agui.js";
import { JsonlFileSource } from "../../connector-core/src/durable-source.js";
import { createClaudeMapper, type ClaudeEntry, type ClaudeMapper } from "../src/agui-map.js";
/** The unit a record mapped to, or `null`: a turn the mapper opens no run for maps to none. */
const unitOf = (r: ReturnType<ReturnType<typeof createClaudeMapper>["map"]>) => (r !== null && "runId" in r ? r : null);

let pass = 0;
let fail = 0;
const c = (n: string, v: boolean, extra?: unknown): void => {
  if (v) {
    pass += 1;
    return;
  }
  fail += 1;
  // Rule 2 lives HERE, at the only place a failure can print anything. `extra` is supplied by each
  // cell as counts/names; nothing in this file passes a record or an event body into it.
  console.error(`  x FAIL: ${n}${extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`);
};

/**
 * The session under test. Rule 3, taken literally: ONE exact path from ONE env var. No glob, no
 * directory walk, no "most recent" — and **no default**, because a default path is a default, and a
 * checked-in one would also be a machine-specific string in a public tree.
 */
const SESSION = process.env.COTAL_AGUI_SESSION ?? "";

if (SESSION === "" || !existsSync(SESSION)) {
  // No fallback to a fixture. A mapping suite that quietly degraded to hand-written records would
  // be asserting exactly the thing the plan forbids it to assert.
  console.error(
    `agui-map smoke: COTAL_AGUI_SESSION names no readable session JSONL, so there is nothing real ` +
      `to map.\n` +
      `  This suite refuses rather than falling back to a fixture.\n` +
      `  Produce one:  mkdir -p /tmp/agui-scratch-session && cd /tmp/agui-scratch-session &&\n` +
      `                claude -p "<some prompt that uses a tool>" --allowedTools Read,Bash\n` +
      `  Or name one:  COTAL_AGUI_SESSION=/exact/path/to/<session>.jsonl pnpm smoke:agui-map:real\n` +
      `  The GATED arm, \`pnpm smoke:agui-map\`, points this same suite at the committed fixture and\n` +
      `  needs no environment at all.`,
  );
  process.exit(1);
}

/**
 * BUILD PROVENANCE — a REFUSAL, not a discipline, and it runs before the first cell.
 *
 * This suite's imports look relative, and two of them are. **The mapper's are not.** `agui-map.ts`
 * imports its event constructors from `@cotal-ai/connector-core`, whose `exports` map resolves to
 * `./dist/index.js` — a directory that is **gitignored and carries zero tracked files**. So every
 * event this suite grades is CONSTRUCTED BY `dist`, and `dist` is invisible to `git status`, to the
 * porcelain sweep, and to `pnpm typecheck`'s idea of what changed. A suite cannot tell "the source
 * is right" from "the source was never run": it reports the same green for both.
 *
 * Worse for this file specifically: it imports `AguiBrackets` from connector-core's **src** while
 * the mapper builds events from connector-core's **dist**. Two copies of one module. Let them drift
 * and the bracket cell grades src's machine over dist's events — a green about a pairing that does
 * not exist anywhere a user runs.
 *
 * So: refuse when any crossed `dist` is missing or older than its `src`. A refusal is self-enforcing
 * and a rule in a header is not. **Aiming the suite at `src/` instead would be worse, not better** —
 * the published entry point resolves through `dist`, so that trades a provenance gap for a coverage
 * gap: green about code no user runs.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
/** Every package this suite reaches THROUGH A SPECIFIER, transitively. Enumerated, not guessed:
 *  the mapper imports `@cotal-ai/connector-core`, and connector-core's dist imports `@cotal-ai/core`.
 *  Nothing else in the runtime graph crosses one. */
const CROSSED = ["extensions/connector-core", "packages/core"];

const newestMtime = (dir: string, ext: string[]): number => {
  let newest = 0;
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
        continue;
      }
      if (!ext.some((x) => e.name.endsWith(x))) continue;
      const m = statSync(p).mtimeMs;
      if (m > newest) newest = m;
    }
  };
  walk(dir);
  return newest;
};

const provenance: string[] = [];
for (const pkg of CROSSED) {
  const src = join(REPO, pkg, "src");
  const dist = join(REPO, pkg, "dist");
  if (!existsSync(dist)) {
    console.error(
      `agui-map smoke: REFUSING — ${pkg}/dist does not exist, and this suite executes that package ` +
        `through a package specifier. There is nothing to grade.\n  Fix:  pnpm build`,
    );
    process.exit(1);
  }
  const sm = newestMtime(src, [".ts"]);
  const dm = newestMtime(dist, [".js", ".d.ts"]);
  if (dm < sm) {
    console.error(
      `agui-map smoke: REFUSING — ${pkg}/dist is OLDER than ${pkg}/src, and this suite executes that ` +
        `package through a package specifier, so a green here would be about an artifact that no ` +
        `longer matches its source.\n` +
        `  newest src: ${new Date(sm).toISOString()}\n  newest dist: ${new Date(dm).toISOString()}\n` +
        `  Fix:  pnpm build`,
    );
    process.exit(1);
  }
  provenance.push(`${pkg}/dist +${Math.round((dm - sm) / 1000)}s`);
}

const THREAD = "sess-under-test";
let minted = 0;
const mint = (): string => `run-${(minted += 1)}`;

// ---------------------------------------------------------------------------------------------
// PART 1 — the real session, read through the SHIPPED durable source.
//
// Read through `JsonlFileSource` rather than `readFileSync().split()` on purpose: the production
// path is the one that has to survive a partial trailing record, and a suite that split the file
// itself would be grading a reader nothing ships.
//
// **ADOPT-THEN-APPEND, because a fresh adopt is not a read of the file.** An earlier revision of
// this suite called `source.read(undefined)` and asserted it returned every record. It returns
// ZERO — `undefined` is a fresh adopt, defined in `JsonlFileSource.read` to start at the last
// complete record boundary rather than replay history, which is what an emitter attaching to a
// live session must do. Against a real 30-record session that read 0 and took eleven downstream
// cells with it. The suite was wrong, not the source.
//
// This suite therefore isolates the MAPPER with an empty adopt followed by real session bytes. It is
// NOT the complete startup lifecycle: Claude can write a positional startup prompt before
// SessionStart, which is the production order `smoke:claude-run-error` drives through the real
// hook/emitter and `smoke:claude-start-source` grades across startup/resume/fork/clear/compact.
// Generic adoption still starts at the current boundary; only Claude's explicit `source: "startup"`
// opens the connector-specific from-zero door. The bytes here stay on the same inode, and no cursor
// is hand-built: constructing `<dev>:<ino>:0:<seal>` would duplicate `JsonlFileSource`'s contract.
// ---------------------------------------------------------------------------------------------
const raw = readFileSync(SESSION);
const rawLines = raw.toString("utf8").split("\n").filter((l) => l.trim() !== "").length;

const replay = join(mkdtempSync(join(tmpdir(), "agui-map-")), "session.jsonl");
writeFileSync(replay, "");
const source = new JsonlFileSource<ClaudeEntry>(replay);

const adopt = await source.read(undefined);
c("source:a-fresh-adopt-yields-NO-records", adopt.records.length === 0, { records: adopt.records.length });

appendFileSync(replay, raw);
const read = await source.read(adopt.cursor);

c("source:reads-every-complete-record", read.records.length === rawLines, {
  viaSource: read.records.length,
  completeLines: rawLines,
});
// A cursor is OPAQUE (the `durable-source.ts` module doc), so the thing to assert is the property
// the contract actually promises — RESUMABILITY — not an ordering of the token's bytes.
//
// The cell that used to sit here compared cursors with `>`, i.e. lexicographically. It failed on a
// real session at record 3, where the offset goes 902 -> 2767: strictly increasing as a number,
// inverted as a string. It was asserting a property of the ENCODING that the interface declines to
// promise, and it would have gone red on any session crossing a digit-width boundary — which is to
// say, essentially all of them. That is the "comment asserting something outside its own function"
// rule applied to a cell: the suite does not get to know what is inside the token.
c("source:cursors-are-distinct-per-record", new Set(read.records.map((r) => r.cursor)).size === read.records.length, {
  records: read.records.length,
});

// Resume from record k and require exactly the records after k. That is the property the contract
// promises and the one production depends on.
//
// THE CAP IS REAL AND IT IS NAMED, because a silent cap reads as "covered everything". Each read
// returns the WHOLE remainder, so walking every k is quadratic in bytes — on a 9.6MB session that
// is tens of GB of reads and the suite simply stops finishing. So: every k up to `FULL_WALK`, and
// above it a deterministic subset that always includes both ends and **every offset digit-width
// transition** — those transitions are exactly where the lexicographic cell this replaced actually
// broke (902 -> 2767), so the sample is chosen to contain the known failure shape rather than to be
// evenly spread. `walked` is reported so a green states how much of the session it walked.
const FULL_WALK = 200;
const ks: number[] = (() => {
  const n = read.records.length;
  if (n <= FULL_WALK) return [...Array(n).keys()];
  const off = (i: number): number => Number(read.records[i]!.cursor.split(":")[2]);
  const picked = new Set<number>([0, 1, n - 2, n - 1]);
  for (let i = 1; i < n; i += 1)
    if (String(off(i)).length !== String(off(i - 1)).length) { picked.add(i - 1); picked.add(i); }
  for (let i = 0; i < n; i += Math.ceil(n / 50)) picked.add(i);
  return [...picked].filter((i) => i >= 0 && i < n).sort((a, b) => a - b);
})();

c("source:resuming-from-record-k-yields-exactly-the-records-after-k", await (async () => {
  for (const k of ks) {
    const rest = await source.read(read.records[k]!.cursor);
    if (rest.records.length !== read.records.length - k - 1) return false;
    // Identity, not just count: the first record back must be the one that followed k.
    if (rest.records.length > 0 && rest.records[0]!.cursor !== read.records[k + 1]!.cursor) return false;
  }
  return read.records.length > 1 && ks.length > 1;
})(), { records: read.records.length, walked: ks.length, full: read.records.length <= FULL_WALK });

const entries = read.records.map((r) => r.value);
const typeHist = new Map<string, number>();
for (const e of entries) typeHist.set(String(e.type), (typeHist.get(String(e.type)) ?? 0) + 1);

c("session:is-a-multi-turn-session-with-tool-use", (() => {
  let toolUse = 0;
  let toolResult = 0;
  for (const e of entries) {
    const content = e.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b.type === "tool_use") toolUse += 1;
      if (b.type === "tool_result") toolResult += 1;
    }
  }
  return toolUse >= 2 && toolResult >= 2 && (typeHist.get("assistant") ?? 0) >= 4;
})(), { types: [...typeHist] });

// ---------------------------------------------------------------------------------------------
// PART 2 — RUN-OPENING AND ATTRIBUTION ARE TWO PREDICATES, AND THIS BLOCK ASSERTS THE SPLIT.
//
// HISTORY, kept because the cells only make sense against it. §3.1 opened a run only on
// `origin.kind === "human"`, which made one provenance predicate do two jobs: a turn started by a
// peer produced NO RUN, so an agent-driven session mapped to nothing at all. Three real sessions
// (5938 / 30 / 1088 records) contain ZERO human-typed prompts — confirmed independently by
// `~/.claude/history.jsonl`, which records typed prompts by a different mechanism and reports 0 for
// all three — so on this fleet's workload the connector emitted nothing.
//
// That is a COVERAGE gap, not a bad token: §3.1's own session measured `kind:"human"` 44 times
// beside 3068 `kind:"channel"` injections, so the predicate does select on a session containing
// what it selects. Ruled: run-opening enumerates `origin.kind` in `ORIGIN_RULE` and, for an
// origin-less record, `promptSource` in `ABSENT_ORIGIN_RULE` (both in `agui-map.ts`; restated once
// below as `attributableTurn`), and provenance becomes a FIELD (`cotal.turnSource`), never a gate.
//
// **AND THE REPAIR THAT WAS NOT TAKEN, recorded so nobody re-derives it:** "origin absent = human"
// selects 825 of the interactive session's 892 user entries, because in a Claude session `user` is
// also the role of a TOOL RESULT. The one non-tool-result among those 825 is a context-compaction
// summary, so the true human count is 0 and the predicate over-matches by 825 — a flood that would
// have looked like the connector working.
// ---------------------------------------------------------------------------------------------
// Exactly one synthetic record in the whole suite. It carries BOTH `origin.kind:"human"` and
// `promptSource:"typed"`, which is the shape §3.1 measured 44 of — not a shape invented here.
const OPENER: ClaudeEntry = {
  type: "user",
  uuid: "synthetic-opener",
  timestamp: "2026-08-14T21:00:00.000Z",
  origin: { kind: "human" },
  promptSource: "typed",
  message: { content: "open the run" },
};

// The mapper's open run, read through `map` alone. An assistant record neither opens nor closes a
// run, so it maps under the open run, or to nothing when none is open.
const openRunOf = (m: ClaudeMapper): string | null =>
  unitOf(m.map({ type: "assistant", uuid: "open-run-probe", message: { content: [{ type: "text", text: "probe" }] } }))?.runId ?? null;

const asSpecified = createClaudeMapper({ threadId: THREAD, mintRunId: mint, now: () => 0 });
const asSpecifiedUnits = entries.map((e) => asSpecified.map(e)).filter((u) => u !== null);
// Observed vocabularies, reported so a failure names what it actually met. KEY/ENUM names only.
const originKinds = [...new Set(entries.map((e) => (e.origin === undefined ? "<absent>" : `kind=${String(e.origin.kind)}`)))].sort();
const promptSources = [...new Set(entries.map((e) => e.promptSource ?? "<absent>"))].sort();

/**
 * A `user` entry that carries a PROMPT rather than a tool result, which is the shape question the
 * attribution question sits behind. AN ARRAY IS TWO DIFFERENT RECORDS WEARING ONE SHAPE: the
 * harness writes an array for tool results, and a person writes one by attaching something to a
 * prompt. The discriminator is the presence of a `tool_result` block, NOT the array-ness, and the
 * mapper says so at `agui-map.ts`. Requiring a string here was the FOURTH time this restatement
 * disagreed with the mapper, found the same way as the first three: by running the real arm at a
 * session the author had not run it at. An attached-file prompt opens a run in the mapper and did
 * not open one here, so the cells that count openers were short by exactly those records.
 */
const carriesPromptShape = (e: ClaudeEntry): boolean => {
  const c = e.message?.content;
  if (typeof c === "string") return true;
  if (!Array.isArray(c)) return false;
  return !c.some((b) => b.type === "tool_result" && b.tool_use_id);
};

/**
 * The enumeration RESTATED, by hand, and this is the one restatement in the file.
 *
 * Written out rather than imported, because a suite that imports the predicate under test asserts
 * only that the code equals itself. Written ONCE rather than twice, because the file previously
 * carried two copies of it and they are what went wrong: the mapper gained `auto-continuation` and
 * absent-origin `typed`, both copies kept the older two-value rule, and the assertability helper
 * then disagreed with the cell in a way no arm could show until a session containing those values
 * turned up. Two restatements do not double-check a rule, they double the number of places it can
 * be stale. One restatement, two call sites.
 *
 * Both levels, in the order the mapper reads them: `origin.kind` where there is one, and the
 * absent-origin table where there is not. A value in neither table is not "false" here, it is a
 * value this restatement has not been told about, and the mapper THROWS on it, so returning false
 * would quietly disagree with a loud refusal.
 */
const attributableTurn = (e: ClaudeEntry): boolean => {
  if (e.type !== "user" || !carriesPromptShape(e)) return false;
  if (e.isCompactSummary === true || e.isVisibleInTranscriptOnly === true) return false;
  const k = e.origin?.kind;
  if (k === undefined) return e.promptSource === "sdk" || e.promptSource === "typed";
  return k === "human" || k === "channel" || k === "auto-continuation";
};
const opensARun = attributableTurn;
// Whether this session contains anything the enumeration opens a run on. Computed once, here,
// because both the population cells below and PART 3 are unassertable without it.
const OPENERS = entries.filter(opensARun).length;

/**
 * WHERE THE FIRST RUN OPENS, and it is not always record 0.
 *
 * A session that was resumed or continued replays a head: real assistant turns, real tool calls,
 * real results, all of them belonging to runs that ended in an earlier session. No record in that
 * head is a turn-initiating input, so the mapper has no run to attribute them to and drops them,
 * which is correct: an event outside a run is one the bracket machine refuses.
 *
 * THIS BOUNDARY IS WHY THE POPULATION CELLS BELOW PARTITION. They were written against a session
 * whose first record opens a run, where whole-file counts and from-first-run counts are the same
 * number, so they read as equivalent. On a 32625-record resumed session they are not: 543 records
 * precede the first opener and carry 112 tool_use, 112 tool_result and 68 thinking blocks between
 * them. Counting the whole file and asserting equality with what was emitted therefore FAILED
 * against a correct mapper. The bug was in the assertion, not in the code it graded, and it took a
 * second real session to surface it. That is the entire argument for the second arm.
 */
const FIRST_RUN_AT = entries.findIndex(opensARun);
/** Blocks of one type in a slice of the session. */
const blocksIn = (from: number, type: string, keep: (b: { thinking?: unknown }) => boolean = () => true): number => {
  let n = 0;
  for (let i = from; i < entries.length; i += 1) {
    const content = entries[i]!.message?.content;
    if (Array.isArray(content)) for (const b of content) if (b.type === type && keep(b)) n += 1;
  }
  return n;
};
const blocksBefore = (upto: number, type: string): number => {
  let n = 0;
  for (let i = 0; i < upto; i += 1) {
    const content = entries[i]!.message?.content;
    if (Array.isArray(content)) for (const b of content) if (b.type === type) n += 1;
  }
  return n;
};

if (OPENERS === 0) {
  c("ARM:this-session-contains-NO-run-opening-record — the population cells are NOT assertable", true, {
    records: entries.length,
    originKinds,
    promptSources,
  });
} else {
  c("split:the-real-session-DOES-open-runs-without-a-synthetic-opener", asSpecifiedUnits.length > 0, {
    units: asSpecifiedUnits.length,
    records: entries.length,
    originKinds,
    promptSources,
  });
}

// THE NEGATIVE TWIN. Without it, "opens runs" is satisfied by a mapper that opens one on every
// record — which is precisely the 825-over-match, and nothing above could fail that way.
c("split:a-tool-result-opens-NO-run", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  const before = openRunOf(m);
  const unit = unitOf(m.map({
    type: "user",
    uuid: "tool-result-entry",
    timestamp: "2026-08-14T21:00:02.000Z",
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_never_started", content: "x" }] },
  } as ClaudeEntry));
  return before === null && openRunOf(m) === null && unit === null;
})());

// A mapper built for a RE-ESTABLISHED plane starts with the log's open run, so the assistant
// records after the outage are attributed to it rather than dropped, and the next prompt closes
// it rather than opening a second run over it (Sol, review of 2026-10-12: a fresh mapper after a
// mid-run halt dropped the rest of the turn and the next prompt's RUN_STARTED was refused).
c("resume:a-mapper-seeded-with-the-log's-open-run-attributes-assistant-records-to-it", (() => {
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => "run-new", resumeRunId: "run-from-log", now: () => 0 });
  const unit = unitOf(m.map({
    type: "assistant",
    uuid: "after-outage",
    timestamp: "2026-10-12T21:55:00.000Z",
    message: { id: "m1", role: "assistant", content: [{ type: "text", text: "pong" }] },
  } as ClaudeEntry));
  return openRunOf(m) === "run-from-log" && unit?.runId === "run-from-log" && unit.events.length > 0;
})());
c("resume:the-next-prompt-CLOSES-the-log's-run-before-opening-its-own", (() => {
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => "run-new", resumeRunId: "run-from-log", now: () => 0 });
  const unit = unitOf(m.map({
    type: "user",
    uuid: "next-prompt",
    timestamp: "2026-10-12T21:56:00.000Z",
    origin: { kind: "human" },
    message: { role: "user", content: "ping" },
  } as ClaudeEntry));
  const kinds = unit?.events.map((e) => e.type) ?? [];
  return kinds[0] === "RUN_FINISHED" && (unit?.events[0] as { runId?: string }).runId === "run-from-log" && kinds[1] === "RUN_STARTED" && openRunOf(m) === "run-new";
})());
c("resume:CONTROL-an-unseeded-mapper-drops-the-same-assistant-record", (() => {
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => "run-new", now: () => 0 });
  const unit = unitOf(m.map({
    type: "assistant",
    uuid: "after-outage",
    timestamp: "2026-10-12T21:55:00.000Z",
    message: { id: "m1", role: "assistant", content: [{ type: "text", text: "pong" }] },
  } as ClaudeEntry));
  return unit === null && openRunOf(m) === null;
})());

// And the same claim over the REAL population rather than one hand-built record: every run opened
// across the session must come from a record `attributableTurn` admits. A count is not enough
// here — the mapper could open the right NUMBER of runs off the wrong records.
if (OPENERS > 0) c("split:every-run-opened-came-from-an-ATTRIBUTABLE-record", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  let opens = 0;
  for (const e of entries) {
    const was = openRunOf(m);
    unitOf(m.map(e));
    const now2 = openRunOf(m);
    if (now2 !== null && now2 !== was) {
      opens += 1;
      // The rule as it now stands, at both levels, via the single hand-written restatement above.
      // `promptSource`-presence alone is NOT it — that was the category error, and asserting it
      // here would re-enshrine the predicate the mapper deliberately does not use.
      if (!attributableTurn(e)) return false;
    }
  }
  return opens > 0;
})(), { userEntries: typeHist.get("user") ?? 0 });

// ⚠️ THE TWO EXCLUSIONS MASK EACH OTHER, AND THE CELLS ABOVE CANNOT SEE IT.
//
// Measured, not reasoned: deleting the `promptSource` test SURVIVED, and so did deleting the
// compaction-summary test. Neither is a hole — on every capture available, each string-content
// `user` entry either carries `promptSource` (all 67 mesh deliveries) or is the compaction summary,
// so **whichever check you remove, the other still excludes exactly the same records.** Two
// mechanisms preventing one outcome means a cell asserting the outcome proves NEITHER, and an
// equivalent mutant is the one case where a blind cell and an absent mutation are indistinguishable.
//
// So each mechanism gets a record only IT can exclude. These records are synthetic and that is the
// point: no capture contains them, which is precisely why the population cells cannot discriminate
// the pair.
//
// ⚠️ **THE ORIGIN-SIDE CELL THAT USED TO SIT HERE IS RETIRED, AND IT WAS RETIRED BY A RED, NOT BY A
// DECISION.** It read `mechanism:an-ABSENT-origin-opens-no-run-even-carrying-promptSource`, and it
// was true of the rule it was written against: an absent origin refused unconditionally, and
// `promptSource` could not rescue it. The absent-origin table reverses exactly that for the single
// value `"sdk"`, so the cell went red on the first run after the change — **which is the suite doing
// its job, not a breakage.** Its mechanism now lives in
// `mechanism:an-origin-less-record-with-NO-promptSource-opens-no-run` and its two refusal siblings,
// where the discriminating record is the one carrying no `promptSource` at all. M12 is re-aimed
// there in the ledger rather than left pointing at a cell that no longer exists.

// SECOND NEGATIVE TWIN. `task-notification` is enumerated as KNOWN-and-not-a-turn, so it must be
// refused BY NAME rather than by falling through — the distinction between "we decided no" and
// "nothing matched" is the difference between a rule and an accident, and only a cell can tell them
// apart from outside.
c("split:a-task-notification-opens-NO-run", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  const unit = unitOf(m.map({
    type: "user",
    uuid: "task-notification-entry",
    timestamp: "2026-08-14T21:00:05.000Z",
    origin: { kind: "task-notification" },
    promptSource: "system",
    message: { content: "harness plumbing" },
  } as ClaudeEntry));
  // The record itself maps to no unit. The run of the turn it begins opens at that turn's first
  // work (`mechanism:the-first-work-of-a-task-notification-turn-opens-a-NOTIFICATION-run`), so the
  // probe below, which is work, is not asked here.
  return unit === null;
})());

c("mechanism:the-compaction-marker-ALONE-excludes-a-record-promptSource-does-not", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  // Carries `promptSource` AND an attributable origin, so the run-opening test would admit it. This
  // is the future the marker exists for: a harness that starts stamping compaction records.
  const unit = unitOf(m.map({
    type: "user",
    uuid: "stamped-compaction",
    timestamp: "2026-08-14T21:00:04.000Z",
    origin: { kind: "channel" },
    promptSource: "system",
    isCompactSummary: true,
    message: { content: "a compaction summary the harness stamped" },
  } as ClaudeEntry));
  return unit === null && openRunOf(m) === null;
})());

// ATTRIBUTION IS CARRIED, and it is the half that used to be a gate.
if (OPENERS > 0) c("split:every-RUN_STARTED-carries-a-cotal.turnSource", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  const starts = entries.flatMap((e) => unitOf(m.map(e))?.events ?? []).filter((e) => e.type === "RUN_STARTED");
  return starts.length > 0 && starts.every((s) => typeof (s as { cotal?: { turnSource?: string } }).cotal?.turnSource === "string");
})());

// AN UNSEEN PROVENANCE IS PUBLISHED AS UNKNOWN, NOT REFUSED. The refusal stopped the plane at that
// record for good, so one prompt of a provenance nobody had measured hid every later turn of the
// session. The run opens with `turnSource: "unknown"`, the prompt's text is withheld because its
// author cannot be named, and the value is reported so it can be measured and enumerated.
c("split:an-unseen-origin.kind-opens-an-UNKNOWN-run-withholds-its-text-and-reports-the-value", (() => {
  let n = 0;
  const reported: string[] = [];
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0, onUnmeasured: (what) => reported.push(what) });
  const unit = unitOf(m.map({ ...OPENER, uuid: "future-harness", origin: { kind: "telepathy" } } as ClaudeEntry));
  const started = unit?.events.filter((e) => e.type === "RUN_STARTED") ?? [];
  return started.length === 1 && (started[0] as { cotal?: { turnSource?: string } }).cotal?.turnSource === "unknown" &&
    unit!.events.length === 1 && openRunOf(m) === unit!.runId &&
    reported.length === 1 && reported[0]!.includes('"telepathy"') && reported[0]!.includes("ORIGIN_RULE") && !reported[0]!.includes("ABSENT_ORIGIN_RULE");
})());
c("control:a-KNOWN-origin.kind-on-the-same-path-does-NOT-refuse", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  try {
    return unitOf(m.map({ ...OPENER, uuid: "known-origin", origin: { kind: "channel" } } as ClaudeEntry)) !== null;
  } catch {
    return false;
  }
})());

// ⚠️ THE HUMAN ARM IS DECLARED-UNMEASURED. Every capture available contains zero human-typed
// prompts, so this cell drives a record built from §3.1's measurement rather than read from a file.
// It grades the code path and NOT the harness's real shape, and saying so is the point: a green
// here must not be read as "human prompts work".
c("UNMEASURED:a-spec-shaped-human-prompt-opens-a-run-attributed-human", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  const unit = unitOf(m.map(OPENER));
  const start = unit?.events.find((e) => e.type === "RUN_STARTED");
  return (start as { cotal?: { turnSource?: string } } | undefined)?.cotal?.turnSource === "human";
})());

// ---------------------------------------------------------------------------------------------
// THE ABSENT-ORIGIN TABLE — four cells, each at the mechanism, because outcome cells cannot tell
// these apart. A record with no `origin` reaches one table; what happens next turns on a VALUE, and
// three of the four possible answers are "no run" for three different reasons.
// ---------------------------------------------------------------------------------------------
const originLess = (promptSource: string | undefined, extra?: Partial<ClaudeEntry>): ClaudeEntry =>
  ({
    type: "user",
    uuid: "origin-less-entry",
    timestamp: "2026-08-14T21:00:03.000Z",
    ...(promptSource === undefined ? {} : { promptSource }),
    ...extra,
    message: { content: "a prompt-shaped string" },
  }) as ClaudeEntry;

const mapOnce = (e: ClaudeEntry) => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  return { unit: unitOf(m.map(e)), mapper: m };
};

const turnSourceOf = (unit: { events: AguiEvent[] } | null): string | undefined =>
  (unit?.events.find((e) => e.type === "RUN_STARTED") as { cotal?: { turnSource?: string } } | undefined)?.cotal
    ?.turnSource;

// **THE `entrypoint` CELL.** The session-level marker is real — 88 sessions, `cli` × 69 and
// `sdk-cli` × 19, none mixing — and the mapper deliberately does not read it, because one
// `promptSource: "sdk"` record was measured inside a 2973-record `cli` session. Gating on the
// session would open no run for that prompt. Both entrypoints are driven here so the claim "not
// keyed on entrypoint" is asserted rather than asserted-in-a-comment.
c("mechanism:an-sdk-prompt-opens-a-run-REGARDLESS-of-entrypoint", (() => {
  const headless = mapOnce(originLess("sdk", { entrypoint: "sdk-cli" }));
  const interactive = mapOnce(originLess("sdk", { entrypoint: "cli" }));
  return turnSourceOf(headless.unit) === "sdk" && turnSourceOf(interactive.unit) === "sdk";
})());

// THE CONTROL, and it is the INVERSE of the predicate under test: same record, same absent origin,
// same prompt shape — only the value differs. Without it, "sdk opens a run" is satisfied by a mapper
// that opens a run on every origin-less record, which is the caveat/heartbeat over-match exactly.
c("mechanism:an-origin-less-record-with-NO-promptSource-opens-no-run", (() => {
  const { unit, mapper } = mapOnce(originLess(undefined));
  return unit === null && openRunOf(mapper) === null;
})());

// §3.1's CLASS, and the cell exists because the ALTERNATIVE to it is a production throw. `"system"`
// on an absent-origin record appears ZERO times in my 129,910-record corpus and 81 times in §3.1's,
// on a capture no longer on this machine. Entered as known-and-not-a-turn on the strength of that
// measurement. **The assertion that matters is that it does NOT throw** — a refusal and a crash are
// both "no run" from the outside, and only one of them takes a live connector down.
c("mechanism:an-origin-less-record-with-promptSource-system-is-refused-WITHOUT-throwing", (() => {
  try {
    const { unit, mapper } = mapOnce(originLess("system"));
    return unit === null && openRunOf(mapper) === null;
  } catch {
    // The throw IS the failure mode under test, so it is caught and reported as this cell failing.
    // Left uncaught it would kill the process before the cell name printed — red, and unattributable.
    return false;
  }
})());

// WHICH TABLE. An unmeasured value is published as a run of unknown source and reported with the
// table it belongs in, so the report says where the measurement goes.
const mapReporting = (e: ClaudeEntry) => {
  let n = 0;
  const reported: string[] = [];
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0, onUnmeasured: (what) => reported.push(what) });
  return { unit: unitOf(m.map(e)), reported };
};
c("mechanism:an-origin-less-record-with-an-UNMEASURED-promptSource-opens-an-UNKNOWN-run-and-reports-its-table", (() => {
  const { unit, reported } = mapReporting(originLess("some-future-harness-value"));
  return turnSourceOf(unit) === "unknown" && unit!.events.length === 1 &&
    reported.length === 1 && reported[0]!.includes("ABSENT_ORIGIN_RULE") && reported[0]!.includes("some-future-harness-value");
})());

// And the control for THAT: the sibling table must be the one named for an unmeasured origin.kind.
c("mechanism:an-UNMEASURED-origin.kind-reports-the-OTHER-table", (() => {
  const { unit, reported } = mapReporting({ ...originLess(undefined), origin: { kind: "some-future-origin" } } as ClaudeEntry);
  return turnSourceOf(unit) === "unknown" && unit!.events.length === 1 &&
    reported.length === 1 && reported[0]!.includes("(ORIGIN_RULE)") && reported[0]!.includes("some-future-origin");
})());

// A TURN THAT OPENED NO RUN PUBLISHES ITS WORK. A task notification opens no run by itself (the cell
// `split:a-task-notification-opens-NO-run`), and the turn it begins used to publish nothing: a
// session woken by its own finished background task worked unseen. Its first work opens the run.
const notified = (uuid: string): ClaudeEntry => ({
  type: "user", uuid, timestamp: "2026-08-14T21:00:05.000Z", origin: { kind: "task-notification" }, promptSource: "system",
  message: { content: "harness plumbing" },
}) as ClaudeEntry;
const worked = (uuid: string): ClaudeEntry => ({
  type: "assistant", uuid, timestamp: "2026-08-14T21:00:06.000Z",
  message: { id: "msg", content: [{ type: "tool_use", id: `call-${uuid}`, name: "Bash", input: { command: "true" } }] },
}) as ClaudeEntry;
c("mechanism:the-first-work-of-a-task-notification-turn-opens-a-NOTIFICATION-run", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  const none = unitOf(m.map(notified("n1")));
  const first = unitOf(m.map(worked("w1")));
  const second = unitOf(m.map(worked("w2")));
  return none === null && turnSourceOf(first) === "notification" && first!.events[0]!.type === "RUN_STARTED" &&
    first!.events.some((e) => e.type === "TOOL_CALL_START") && openRunOf(m) === first!.runId &&
    second !== null && second.runId === first!.runId && !second.events.some((e) => e.type === "RUN_STARTED") &&
    !JSON.stringify(first!.events).includes("harness plumbing");
})());
c("mechanism:a-turn-with-no-work-and-work-after-a-terminal-still-publish-nothing", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  // No turn began: the record follows its turn's terminal, and opens nothing.
  const stray = unitOf(m.map(worked("stray")));
  // A notification turn that does no work, then a prompt: the prompt opens its own run, and the
  // pending notification is not carried onto work after that run closed.
  m.map(notified("n2"));
  const prompt = unitOf(m.map({ ...OPENER, uuid: "prompt-after-notification" } as ClaudeEntry));
  m.forgetOpenRun(prompt!.runId);
  const after = unitOf(m.map(worked("after-terminal")));
  // A local command's output is a turn that opens no run, and work after it opens none either.
  m.map(originLess(undefined));
  const afterPlumbing = unitOf(m.map(worked("after-plumbing")));
  return stray === null && prompt !== null && turnSourceOf(prompt) !== "notification" && after === null && afterPlumbing === null && openRunOf(m) === null;
})());
// A PROMPT THE HARNESS FIRED ON A SCHEDULE OPENS A RUN. It has no `origin` and `promptSource:
// "system"`, as plumbing has; `turnOrigin: "scheduled"` is what tells them apart. Read as plumbing,
// a session driven by `/loop` published nothing of the turns its schedule began.
const scheduled = (uuid: string, extra: Partial<ClaudeEntry> = {}): ClaudeEntry => ({
  type: "user", uuid, timestamp: "2026-12-06T13:41:19.816Z", promptSource: "system", turnOrigin: "scheduled", promptId: `prompt-${uuid}`,
  message: { content: "the scheduled words" }, ...extra,
}) as ClaudeEntry;
c("mechanism:a-scheduled-prompt-opens-an-AUTO-CONTINUATION-run-and-withholds-its-text", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  const opened = unitOf(m.map(scheduled("s1")));
  const work = unitOf(m.map(worked("ws1")));
  return turnSourceOf(opened) === "auto-continuation" && opened!.events.length === 1 && opened!.events[0]!.type === "RUN_STARTED" &&
    !JSON.stringify(opened!.events).includes("the scheduled words") && openRunOf(m) === opened!.runId &&
    work !== null && work.runId === opened!.runId && work.events.some((e) => e.type === "TOOL_CALL_START");
})());
c("mechanism:a-scheduled-prompt-closes-the-run-before-it-and-plumbing-of-the-same-shape-opens-none", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  const first = unitOf(m.map(scheduled("s2")));
  const second = unitOf(m.map(scheduled("s3")));
  const closesFirst = second !== null && second.events[0]!.type === "RUN_FINISHED" && second.events[1]!.type === "RUN_STARTED" && second.runId !== first!.runId;
  // The same record without the harness's mark, and with another mark, stays plumbing.
  const q = createClaudeMapper({ threadId: THREAD, mintRunId: () => "run-q", now: () => 0 });
  const unmarked = unitOf(q.map(scheduled("p1", { turnOrigin: undefined })));
  const otherMark = unitOf(q.map(scheduled("p2", { turnOrigin: "system" })));
  const after = unitOf(q.map(worked("wp")));
  return closesFirst && unmarked === null && otherMark === null && after === null && openRunOf(q) === null;
})());
c("mechanism:a-notification-during-an-open-run-does-not-open-a-second-one", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0 });
  const prompt = unitOf(m.map({ ...OPENER, uuid: "prompt-before-notification" } as ClaudeEntry));
  m.map(notified("n3"));
  const next = unitOf(m.map(worked("w3")));
  return prompt !== null && next !== null && next.runId === prompt.runId && !next.events.some((e) => e.type === "RUN_STARTED");
})());

// ---------------------------------------------------------------------------------------------
// PART 3 — the real records, read straight through. THE CRUTCH IS GONE.
//
// This block used to prepend one synthetic prompt because nothing in a real session could open a
// run. The comment promised it would "lose its synthetic head" once the prompt rule was ruled on;
// the rule is ruled and the head is removed, so every event below now comes from the session's own
// bytes and nothing else. A declared crutch that outlives its reason stops being declared and
// starts being a fixture.
// ---------------------------------------------------------------------------------------------
const run = (opts?: { reasoning?: boolean }): { runId: string; events: AguiEvent[] }[] => {
  let n = 0;
  const m = createClaudeMapper({
    threadId: THREAD,
    mintRunId: () => `run-${(n += 1)}`,
    now: () => 0,
    ...(opts?.reasoning ? { reasoning: true } : {}),
  });
  return entries.map((e) => unitOf(m.map(e))).filter((u): u is { runId: string; events: AguiEvent[] } => u !== null);
};

// ⚠️ A SESSION WITH NO RUN-OPENING RECORD STILL CANNOT ASSERT PART 3 — but this is no longer the
// HEADLESS case, and the change is the point.
//
// It used to be. Under the old rule a run opened on `origin.kind ∈ {human, channel}` only, and a
// headless session carries no `origin` on any record, so it opened nothing and this arm declared
// PART 3 unassertable. **That gap is closed:** the absent-origin table opens a run on
// `promptSource: "sdk"`, so a headless session now walks PART 3 like any other, on its own bytes.
//
// The branch stays because a session with genuinely nothing in it is still possible, and because
// the arm must not silently skip thirteen cells.
if (OPENERS === 0) {
  c("ARM:and-so-it-maps-to-nothing — PART 3 IS UNASSERTABLE ON THIS SESSION, not passing", run().length === 0);
  console.log(
    `agui-map smoke: ${pass} passed, ${fail} failed  ` +
      `[session: ${SESSION.split("/").pop()}, ${entries.length} records — NO RUN-OPENING RECORD, PART 3 not run]\n` +
      `  build provenance: ${provenance.join(", ")}`,
  );
  process.exit(fail === 0 ? 0 : 1);
}

const units = run();
const events = units.flatMap((u) => u.events);

c("real:the-real-records-DO-map-once-a-run-is-open", units.length >= 4 && events.length >= 12, {
  units: units.length,
  events: events.length,
});

// The bracket machine is the shipped one, fed the real sequence in the real order. This is the
// assertion the plan's "verified against a real session" is actually about: a sequence that a real
// harness produced has to be well-formed, and no fixture can establish that.
c("real:the-WHOLE-real-sequence-brackets", (() => {
  const br = new AguiBrackets();
  try {
    for (const e of events) br.accept(e);
    return true;
  } catch (err) {
    c("  bracket-refusal", false, { at: (err as Error).name });
    return false;
  }
})(), { events: events.length });


// ─────────────────────────────────────────────────────────────────────────────────────────────
// THE FIXTURE'S OWN GUARD, which only runs when this suite is pointed at the committed fixture.
//
// The fixture is DERIVED from a real session by `scripts/redact-claude-session.mjs`, which builds
// each record from an empty object using only the fields `ClaudeEntry`/`ClaudeBlock` declare. That
// is a whitelist by construction: a field the harness adds tomorrow cannot reach the output,
// because nothing copies it. Identifiers go through a stable pseudonym map so every equality
// relation survives and no original string does; free text collapses to a placeholder that
// preserves only emptiness, because `promptText.length` decides whether a body is carried.
//
// A ONE-TIME SCAN BEFORE COMMIT IS NOT ENOUGH, which is why these are cells. The fixture will be
// regenerated, by someone who wants a shape it does not currently contain, and the regeneration is
// exactly when a leak arrives. A scan that ran once, in a terminal nobody kept, protects the file
// that was committed and not the one that replaces it.
// ─────────────────────────────────────────────────────────────────────────────────────────────
if (SESSION.endsWith("session-shape.jsonl")) {
  const WHITELIST = new Set([
    ".type", ".uuid", ".sessionId", ".timestamp", ".isSidechain", ".origin", ".origin.kind",
    ".promptSource", ".isCompactSummary", ".isVisibleInTranscriptOnly", ".entrypoint",
    ".message", ".message.id", ".message.stop_reason", ".message.content",
    ".message.content[].type", ".message.content[].text", ".message.content[].thinking",
    ".message.content[].id", ".message.content[].name", ".message.content[].input",
    ".message.content[].input.redacted", ".message.content[].tool_use_id",
    ".message.content[].content", ".message.content[].content[].type",
    ".message.content[].content[].text", ".message.content[].is_error",
  ]);
  const seenKeys = new Set<string>();
  const walk = (o: unknown, path: string): void => {
    if (o === null || typeof o !== "object") return;
    if (Array.isArray(o)) { for (const v of o) walk(v, `${path}[]`); return; }
    for (const [k, v] of Object.entries(o)) { seenKeys.add(`${path}.${k}`); walk(v, `${path}.${k}`); }
  };
  for (const e of entries) walk(e, "");
  const stray = [...seenKeys].filter((k) => !WHITELIST.has(k));
  c("fixture:carries NO key outside the redactor's whitelist", stray.length === 0, stray);
  // The control: an empty intersection is also what a walker that visited nothing returns.
  c("fixture:the whitelist check actually visited the records", seenKeys.size >= 10, seenKeys.size);
  // Path- and project-shaped strings, over the raw bytes rather than the parsed tree, because a
  // leak that lands in a value this suite never reads is still a leak in a committed file.
  const rawText = raw.toString("utf8");
  c("fixture:matches no filesystem-path or project-name pattern",
    !/\/Users\/|\/home\/|Projects|\.claude/.test(rawText));
  c("fixture:the pattern check has a working instrument",
    /\/Users\/|\/home\/|Projects|\.claude/.test("/Users/x"));
}

const typesOf = (t: string): number => events.filter((e) => e.type === t).length;

c("real:every-tool_use-block-INSIDE-a-run-became-a-START-ARGS-END-triple", (() => {
  const toolUse = FIRST_RUN_AT < 0 ? 0 : blocksIn(FIRST_RUN_AT, "tool_use");
  return toolUse > 0 && typesOf("TOOL_CALL_START") === toolUse && typesOf("TOOL_CALL_ARGS") === toolUse && typesOf("TOOL_CALL_END") === toolUse;
})(), { firstRunAt: FIRST_RUN_AT, start: typesOf("TOOL_CALL_START"), args: typesOf("TOOL_CALL_ARGS"), end: typesOf("TOOL_CALL_END") });

c("real:every-tool_result-block-INSIDE-a-run-became-a-RESULT", (() => {
  const results = FIRST_RUN_AT < 0 ? 0 : blocksIn(FIRST_RUN_AT, "tool_result");
  return results > 0 && typesOf("TOOL_CALL_RESULT") === results;
})(), { firstRunAt: FIRST_RUN_AT, results: typesOf("TOOL_CALL_RESULT") });

// THE OTHER HALF OF THE PARTITION, asserted rather than absorbed. The cells above would also pass
// if the mapper emitted the pre-run blocks under some run it invented, because they only count
// from the boundary. This one says the head produced NOTHING, and it is skipped rather than passed
// on a session that has no head, so it can never be a green nobody earned.
const HEAD = FIRST_RUN_AT <= 0 ? { tool_use: 0, tool_result: 0, thinking: 0 } : {
  tool_use: blocksBefore(FIRST_RUN_AT, "tool_use"),
  tool_result: blocksBefore(FIRST_RUN_AT, "tool_result"),
  thinking: blocksBefore(FIRST_RUN_AT, "thinking"),
};
// ASSERTABILITY KEYS ON THE HEAD'S CONTENTS, NOT ON ITS LENGTH. A session can open its first run at
// record 2 and still have an empty head: the two records ahead of it are a `<command-name>` block
// and a summary, carrying no tool call and no thinking. Keying the branch on `FIRST_RUN_AT > 0`
// runs the cell against nothing to drop, where "emitted === 0" is true of any mapper at all. The
// non-triviality guard caught that on the first run of the small arm, which is why it is a guard
// and not a comment.
if (HEAD.tool_use + HEAD.tool_result + HEAD.thinking > 0) {
  c("real:the-pre-run-head-is-DROPPED-whole, not emitted outside a run", (() => {
    let n = 0;
    const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0, reasoning: true });
    let emitted = 0;
    for (let i = 0; i < FIRST_RUN_AT; i += 1) emitted += unitOf(m.map(entries[i]!))?.events.length ?? 0;
    return emitted === 0 && openRunOf(m) === null;
  })(), { firstRunAt: FIRST_RUN_AT, head: HEAD });
} else {
  c("ARM:this-session-has-no-pre-run-head worth dropping — that cell is NOT assertable here", true, {
    firstRunAt: FIRST_RUN_AT,
    head: HEAD,
  });
}

c("real:every-RESULT-names-a-toolCallId-that-a-START-opened", (() => {
  const opened = new Set(events.filter((e) => e.type === "TOOL_CALL_START").map((e) => (e as { toolCallId: string }).toolCallId));
  const results = events.filter((e) => e.type === "TOOL_CALL_RESULT") as { toolCallId: string }[];
  return results.length > 0 && results.every((r) => opened.has(r.toolCallId));
})());

// THE TOOL RESULT MARKER. The fence drops each TOOL_CALL_RESULT, so the mapper follows each one with
// a content-free `cotal.toolResult` for the same call, in the same unit, at the same timestamp. The
// pairs are read from each unit's own event order, since a marker belongs right after its result.
type Loose = { type: string; name?: unknown; value?: { toolCallId?: unknown; isError?: unknown }; timestamp?: unknown; toolCallId?: unknown; cotal?: { tsSource?: unknown; isError?: unknown } };
const resultPairs = units.flatMap((u) => {
  const ev = u.events as unknown as Loose[];
  return ev.flatMap((e, k) => (e.type === "TOOL_CALL_RESULT" ? [{ result: e, next: ev[k + 1] }] : []));
});
const isMarker = (e: Loose | undefined): boolean => e?.type === "CUSTOM" && e.name === "cotal.toolResult";
c("real:every-RESULT-is-followed-by-one-cotal.toolResult-for-the-same-call", (() => {
  const markers = units.flatMap((u) => (u.events as unknown as Loose[]).filter(isMarker));
  return resultPairs.length > 0 && markers.length === resultPairs.length &&
    resultPairs.every(({ result, next }) => isMarker(next) && next!.value?.toolCallId === result.toolCallId);
})(), { results: resultPairs.length });
c("real:every-marker-carries-its-RESULT's-timestamp",
  resultPairs.length > 0 && resultPairs.every(({ result, next }) => isMarker(next) && next!.timestamp === result.timestamp),
  { results: resultPairs.length });
// The marker's isError is the record's is_error. The RESULT carries the same fact as
// `cotal.isError`, so each pair is checked against its own result. The equality holds on any session;
// only a session with a failed call can show it says true, so the cell keys on that, as the HEAD
// cell above keys on what the head holds. The committed fixture has failed calls.
const failedResults = resultPairs.filter(({ result }) => result.cotal?.isError === true).length;
const isErrorMatches = resultPairs.length > 0 && resultPairs.every(({ result, next }) =>
  isMarker(next) && next!.value?.isError === (result.cotal?.isError === true));
if (failedResults > 0) {
  c("real:a-marker-says-isError-true-where-its-RESULT-carries-cotal.isError", isErrorMatches,
    { results: resultPairs.length, failed: failedResults });
} else {
  c("ARM:this-session-has-no-failed-tool-result, so every marker must say isError false and the true case is NOT assertable here",
    isErrorMatches, { results: resultPairs.length });
}
// No record in the fixture lacks a timestamp, so the arrival stamp is driven here on one that does.
c("synthetic:an-arrival-stamped-result's-marker-carries-cotal.tsSource-arrival", (() => {
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => "r-arrival", now: () => 42 });
  unitOf(m.map(OPENER));
  unitOf(m.map({
    type: "assistant",
    uuid: "arrival-call",
    timestamp: "2026-08-14T21:00:01.000Z",
    message: { content: [{ type: "tool_use", id: "t-arrival", name: "Read", input: {} }] },
  }));
  const unit = unitOf(m.map({
    type: "user",
    uuid: "arrival-result",
    message: { content: [{ type: "tool_result", tool_use_id: "t-arrival", content: "ok" }] },
  }));
  const marker = (unit?.events as unknown as Loose[] | undefined)?.find(isMarker);
  return marker !== undefined && marker.value?.toolCallId === "t-arrival" && marker.timestamp === 42 &&
    marker.cotal?.tsSource === "arrival";
})());

// IDENTITY. This is the `message.id` defect: a provider request id repeats across entries and
// across block types, so spending it as `messageId` opens and closes one id repeatedly. Keyed on
// `${uuid}#${blockIndex}` it cannot.
c("real:no-messageId-is-opened-twice", (() => {
  const seen = new Set<string>();
  for (const e of events) {
    if (e.type !== "TEXT_MESSAGE_START" && e.type !== "REASONING_MESSAGE_START") continue;
    const id = (e as { messageId: string }).messageId;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return seen.size > 0;
})());

c("real:the-provider-message-id-DOES-repeat-in-this-session", (() => {
  // The control for the cell above: if the provider ids were unique here, keying on them would have
  // passed too, and the previous cell would prove nothing about the choice.
  const ids = entries.filter((e) => e.type === "assistant").map((e) => e.message?.id).filter(Boolean);
  return ids.length > new Set(ids).size;
})(), { assistantEntries: typeHist.get("assistant") ?? 0 });

c("real:the-provider-id-is-CARRIED-as-metadata-rather-than-discarded", (() => {
  const withMeta = events.filter((e) => (e as { cotal?: { providerMessageId?: string } }).cotal?.providerMessageId);
  return withMeta.length > 0;
})());

// §7 Q1 / §3.5 — reasoning is off by default, and the signature never leaves, at any setting.
c("real:reasoning-is-OFF-by-default", typesOf("REASONING_MESSAGE_START") === 0);
c("real:reasoning-is-emitted-when-asked", (() => {
  const on = run({ reasoning: true }).flatMap((u) => u.events);
  // From the first run on, for the same reason as the tool-call cells: a pre-run head's `thinking`
  // blocks belong to runs that ended in an earlier session and have nowhere to go. One message per
  // block with text: a block whose display Claude omitted is empty and maps to nothing.
  const thinking = FIRST_RUN_AT < 0 ? 0 : blocksIn(FIRST_RUN_AT, "thinking");
  const shown = FIRST_RUN_AT < 0 ? 0 : blocksIn(FIRST_RUN_AT, "thinking", (b) => b.thinking !== "");
  return thinking > 0 && on.filter((e) => e.type === "REASONING_MESSAGE_START").length === shown;
})());
// Asserted on the reasoning-ON stream, because OFF proves nothing about a field that only exists
// beside the content this setting emits.
//
// **BY KEY, AND THE PREVIOUS VERSION ONLY SAID SO.** It read
// `!JSON.stringify(on).includes("signature")` under a comment claiming "by KEY, not by value" — a
// substring test over keys AND values alike. On the real 5938-record session it went RED with 29
// hits and ZERO of them a key: the word appears in the reasoning text, because the session is about
// WAL seals and signing. A cell that reddens on what the operator was thinking ABOUT is a cell that
// gets ignored, and the comment asserting a property the code did not have is the "test nobody
// wrote" rule landing on a suite instead of on source.
const signatureKeys = (v: unknown): number => {
  if (Array.isArray(v)) return v.reduce<number>((n, x) => n + signatureKeys(x), 0);
  if (v && typeof v === "object")
    return Object.entries(v).reduce((n, [k, val]) => n + (k === "signature" ? 1 : 0) + signatureKeys(val), 0);
  return 0;
};

// CONTROL FIRST, and it is the inverse of the predicate: a walker that can never find the key
// reports zero for a mapper that leaks and a mapper that does not, and the two are indistinguishable
// from the counting side. So prove the instrument can fail before trusting it to pass.
c("control:the-key-walker-DOES-find-a-signature-key-when-one-is-present",
  signatureKeys([{ type: "REASONING_MESSAGE_CONTENT", delta: "x", signature: "sig" }]) === 1);
c("control:and-does-NOT-fire-on-the-word-in-a-value",
  signatureKeys([{ type: "REASONING_MESSAGE_CONTENT", delta: "the signature is sealed" }]) === 0);

// THE TWO MECHANISMS, ASSERTED SEPARATELY — because a cell on the OUTCOME alone proves neither,
// and this suite found that out by mutation rather than by reasoning about it.
//
// A mutation that passed `signature` straight into `reasoningMessageContent` SURVIVED: the
// constructor builds an explicit field literal (in `agui.ts`), so an unknown key is structurally
// dropped and the leak could never reach the output through that argument at all. The outcome cell
// below was therefore riding on a barrier it was not testing. `cotal` is the OTHER story — it is
// passed through by reference, so it is a real channel a key can travel down, and it is the one the
// mapper has to be trusted not to use for this.
c("mechanism:the-event-constructor-DROPS-an-unknown-key", (() => {
  const e = reasoningMessageContent({ messageId: "m", delta: "d", timestamp: 0, signature: "SIG" } as never);
  return signatureKeys([e]) === 0;
})());
c("mechanism:but-cotal-meta-IS-a-passthrough-channel-a-key-can-travel-down", (() => {
  const e = reasoningMessageContent({ messageId: "m", delta: "d", timestamp: 0, cotal: { signature: "SIG" } as never });
  return signatureKeys([e]) === 1;
})());

// Scoped to what a key walk can actually establish: no signature FIELD is emitted. A signature
// pasted into a text VALUE would not be caught here, and deliberately so — checking values is what
// produced 29 false hits on the word in reasoning text. The claim is the field, and it says so.
c("real:no-signature-KEY-is-emitted-by-any-event-of-a-real-session", (() => {
  const on = run({ reasoning: true }).flatMap((u) => u.events);
  return on.length > 0 && signatureKeys(on) === 0;
})());

// And the mapper drops the field rather than the block: a mapper that skipped every signed thinking
// block would also emit no signature key, and would pass the cell above for the wrong reason.
c("real:a-signed-thinking-block-still-EMITS-its-reasoning-minus-the-signature", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0, reasoning: true });
  unitOf(m.map(OPENER));
  const unit = unitOf(m.map({
    type: "assistant",
    uuid: "signed-thinking",
    timestamp: "2026-08-14T21:00:01.000Z",
    message: { id: "msg-signed", content: [{ type: "thinking", thinking: "deliberating", signature: "SIG-DO-NOT-EMIT" }] },
    // `as unknown as` and not `as ClaudeEntry`, because `ClaudeBlock` does not declare `signature`
    // at all: §3.5 says the field is never read here, and the type says so too. The cast is what
    // lets this cell put on the wire the thing a real session puts there, and then assert it does
    // not come off. Narrowing the cast would delete the input the cell exists to test.
  } as unknown as ClaudeEntry));
  const ev = unit?.events ?? [];
  return ev.some((e) => e.type === "REASONING_MESSAGE_CONTENT") && signatureKeys(ev) === 0;
})());

// Claude Code records a thinking block with empty text when the API omitted its display. Reasoning on,
// that block maps to nothing, and a block with text beside it still maps.
c("synthetic:an-EMPTY-thinking-block-maps-to-no-reasoning-message", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `run-${(n += 1)}`, now: () => 0, reasoning: true });
  unitOf(m.map(OPENER));
  const unit = unitOf(m.map({
    type: "assistant",
    uuid: "omitted-thinking",
    timestamp: "2026-08-14T21:00:01.000Z",
    message: { id: "msg-omitted", content: [{ type: "thinking", thinking: "" }, { type: "thinking", thinking: "shown" }] },
  } as unknown as ClaudeEntry));
  const starts = (unit?.events ?? []).filter((e) => e.type === "REASONING_MESSAGE_START");
  return starts.length === 1 && (starts[0] as { messageId?: string }).messageId === "omitted-thinking#1";
})());

// SELECTION. The classes §3.1 drops must actually be dropped, and the count is the evidence: a
// majority of a real session maps to nothing, which is `[P7]`'s common path rather than an edge.
c("real:the-non-conversational-record-types-map-to-nothing", (() => {
  const dropped = ["attachment", "queue-operation", "ai-title", "last-prompt", "mode"];
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: mint, now: () => 0 });
  unitOf(m.map(OPENER));
  return entries.filter((e) => dropped.includes(String(e.type))).every((e) => unitOf(m.map(e)) === null);
})(), { types: [...typeHist] });

// WHAT THIS CELL USED TO ASSERT AND WHY IT NO LONGER DOES. It required a MAJORITY of the session to
// map to nothing, and that is a claim about the SESSION rather than about the mapper: on a session
// whose records are mostly assistant text and tool results INSIDE an open run, most records map to
// something, and the cell reddened on a correct mapper. A real arm has to hold for any real session
// or it is a bug report about whichever session it was written against.
//
// What replaces it is session independent and has more teeth than the count did: the drop path is
// EXERCISED here, and no record ever produces a unit with an empty event list. An empty unit is the
// failure this whole path is shaped to avoid, a frame published with nothing in it, and it is
// invisible to a count of nulls because it is not a null.
c("real:the-drop-path-runs-and-no-record-produces-an-EMPTY-unit", (() => {
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: mint, now: () => 0 });
  unitOf(m.map(OPENER));
  let nulls = 0;
  for (const e of entries) {
    const unit = unitOf(m.map(e));
    if (unit === null) { nulls += 1; continue; }
    if (unit.events.length === 0) return false;
    if (typeof unit.runId !== "string" || unit.runId.length === 0) return false;
  }
  return nulls > 0;
})(), { records: entries.length });

// BRACKET SEAM. The `Stop` hook closes a run through the emitter holder, which reports it here. The
// report can land after a newer run opened, so only the run it names is forgotten.
{
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => "r-close", now: () => 0 });
  unitOf(m.map(OPENER));
  m.forgetOpenRun("some-other-run");
  c("seam:forgetOpenRun-keyed-on-a-DIFFERENT-id-leaves-the-open-run-alone", openRunOf(m) === "r-close");
  m.forgetOpenRun("r-close");
  c("seam:forgetOpenRun-keyed-on-the-open-run-clears-it", openRunOf(m) === null);
}

// STEER (SPEC 13.22). The open run names the prompt whose record opened it, which is the guard the
// command mod checks, and the mod's `cotal.steer` row is the one plugin row this plane publishes.
{
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `r-steer-${(n += 1)}`, now: () => 0 });
  const note = (plugin: string, name: string, data: unknown): ClaudeEntry => ({
    type: "attachment", uuid: "note-1", timestamp: "2026-08-14T21:00:02.000Z", attachment: { type: "plugin_note" }, pluginRow: { plugin, name, data },
  });
  const words = note("cotal", "cotal.steer", { text: "use tabs" });
  c("steer:with-no-run-open-no-turn-is-named-and-the-owner's-note-maps-to-nothing", m.openTurn() === undefined && m.map(words) === null);
  unitOf(m.map(OPENER));
  c("steer:a-run-whose-prompt-record-has-no-id-names-no-turn", openRunOf(m) === "r-steer-1" && m.openTurn() === undefined);
  unitOf(m.map({ ...OPENER, uuid: "opener-2", promptId: "prompt-2" }));
  c("steer:the-open-run-names-the-prompt-that-opened-it", JSON.stringify(m.openTurn()) === JSON.stringify({ runId: "r-steer-2", promptId: "prompt-2" }), m.openTurn());
  const unit = unitOf(m.map(words));
  const shown = (unit?.events ?? []) as unknown as { type: string; role?: string; delta?: string }[];
  c("steer:the-owner's-note-is-one-user-message-of-the-open-run,-with-the-words-alone",
    unit?.runId === "r-steer-2" && shown.map((e) => e.type).join() === "TEXT_MESSAGE_START,TEXT_MESSAGE_CONTENT,TEXT_MESSAGE_END" &&
    shown[0]?.role === "user" && shown[1]?.delta === "use tabs", shown);
  c("steer:this-plugin's-other-rows,-another-plugin's-and-a-row-with-no-words-stay-unpublished",
    m.map(note("cotal", "cotal.message", { text: "from a peer" })) === null && m.map(note("other", "cotal.steer", { text: "x" })) === null &&
    m.map(note("cotal", "cotal.steer", {})) === null && m.map({ ...words, attachment: { type: "prompt_snapshot" } }) === null);
  const feedback = m.map({ type: "user", uuid: "hook-1", timestamp: "2026-08-14T21:00:03.000Z", rowSource: "hook", promptId: "prompt-2", message: { content: "Stop hook feedback:\nCotal: your owner sent you a message." } });
  c("steer:a-hook's-output-begins-no-turn-and-the-run-stays-open", feedback === null && m.openTurn()?.runId === "r-steer-2", feedback);
  m.forgetOpenRun("r-steer-2");
  c("steer:a-run-the-emitter-closed-names-no-turn", m.openTurn() === undefined);
  const resumed = createClaudeMapper({ threadId: THREAD, mintRunId: mint, resumeRunId: "r-held", now: () => 0 });
  c("steer:a-run-the-log-held-open-names-no-turn", openRunOf(resumed) === "r-held" && resumed.openTurn() === undefined);
}

// On records alone the session's last run stays open: no record follows it. The `Stop` hook closes
// it through the emitter holder, which `smoke:claude-run-error` drives against a real broker.
c("real:the-mapper-ALONE-leaves-the-LAST-run-open-at-EOF", (() => {
  let n = 0;
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => `r-${(n += 1)}`, now: () => 0 });
  for (const e of entries) unitOf(m.map(e));
  return openRunOf(m) !== null;
})());

// TOOL VIEWS (SPEC 13.19). A view is built from the call's own input, rides its ARGS event only,
// and a tool whose reading needs its result gets none.
{
  const m = createClaudeMapper({ threadId: THREAD, mintRunId: () => "r-view", now: () => 1 });
  unitOf(m.map(OPENER));
  const unit = unitOf(m.map({
    type: "assistant",
    uuid: "view-calls",
    timestamp: "2026-08-14T21:00:01.000Z",
    message: { content: [
      { type: "tool_use", id: "t-edit", name: "Edit", input: { file_path: "/w/a.ts", old_string: "one", new_string: "two" } },
      { type: "tool_use", id: "t-bash", name: "Bash", input: { command: "npm test\n  --silent" } },
      { type: "tool_use", id: "t-task", name: "TaskCreate", input: { subject: "ship it" } },
      { type: "tool_use", id: "t-todo", name: "TodoWrite", input: { todos: [] } },
      { type: "tool_use", id: "t-mcp", name: "mcp__cotal__cotal_send", input: { text: "hi" } },
    ] },
  }));
  const events = (unit?.events ?? []) as unknown as { type: string; toolCallId?: string; cotal?: { view?: unknown } }[];
  const viewOf = (id: string) => events.find((e) => e.type === "TOOL_CALL_ARGS" && e.toolCallId === id)?.cotal?.view;
  c("synthetic:an-Edit's-ARGS-carries-its-diff-as-a-view", JSON.stringify(viewOf("t-edit")) === JSON.stringify({
    kind: "edit", title: "Edit /w/a.ts", locations: [{ path: "/w/a.ts" }], diffs: [{ path: "/w/a.ts", oldText: "one", newText: "two" }] }), viewOf("t-edit"));
  c("synthetic:a-Bash-view-is-its-command-on-one-line", JSON.stringify(viewOf("t-bash")) === JSON.stringify({ kind: "execute", title: "npm test --silent" }), viewOf("t-bash"));
  c("synthetic:TaskCreate,-TodoWrite-and-MCP-tools-get-no-view", ["t-task", "t-todo", "t-mcp"].every((id) => viewOf(id) === undefined));
  c("synthetic:no-view-rides-any-event-but-ARGS", events.every((e) => e.type === "TOOL_CALL_ARGS" || e.cotal?.view === undefined));
}

// A COUNT, but only on the FIXTURE arm. Pointed at an operator's own session (`smoke:agui-map:real`)
// the `real:` cells vary with what that session contains, so a flat total would be a false gate.
// Pointed at the committed fixture, every cell is deterministic, and a regression that DELETES one
// otherwise leaves the run green with a smaller number that nobody compares. The PR body leans on
// this total, so the suite is what holds it.
if (SESSION.endsWith("session-shape.jsonl")) {
  const EXPECTED = 70;
  c(`fixture:every cell ran - ${EXPECTED} expected`, pass + fail === EXPECTED, `${pass + fail} cells reported`);
}

console.log(
  `agui-map smoke: ${pass} passed, ${fail} failed  ` +
    `[session: ${SESSION.split("/").pop()}, ${entries.length} records]\n` +
    // Which ARTIFACT ran, beside how the run went. The rc says the run is trustworthy; this says
    // what it was a run OF, and the two are different questions.
    `  build provenance: ${provenance.join(", ")}`,
);
process.exit(fail === 0 ? 0 : 1);
