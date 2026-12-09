/**
 * The surface: the validator and the interpreter are two readings of ONE table.
 *
 * Before `syntax.ts` existed the two halves were two hand-kept lists, and they disagreed: the
 * validator admitted `x++`, `?.`, rest parameters and `**` and the interpreter refused each at run
 * time as "unsupported"; `sort` and `json` were names the validator resolved and the interpreter
 * never defined. This suite is what makes the table a fact rather than a note:
 *
 * 1. every free builtin the validator resolves is a binding the interpreter defines, and vice versa;
 * 2. every node type acorn emits lands in exactly one set of the table, and the table's sets are
 *    disjoint (a corpus of snippets exercises every one, so a type the table forgot is a red cell,
 *    not a runtime surprise);
 * 3. the interpreter's `case` labels are exactly the admitted and structural sets, read from its source;
 * 4. every admitted node type EXECUTES, and every forbidden row REJECTS with its own code;
 * 5. every method in the curated tables is callable on its receiver, and `sort`'s total order holds;
 * 6. every ```js block in the language reference and the guide VALIDATES as written (it is not run:
 *    a block's behaviour is held by the cells above and by the differential suite, this holds only
 *    that no example uses syntax or names the language refuses);
 * 7. Appendix A of the reference is the error catalog, row for row;
 * 8. the exported name and node tables and `CATALOG` are frozen, so code that imports the package
 *    cannot change what `validate` admits or how it titles an error.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";
import { validate } from "../src/grammar.js";
import { CATALOG, LangErrors, type LangErrorCode } from "../src/errors.js";
import { run } from "../src/interpret.js";
import { SimHandler } from "../src/sim.js";
import { BUILTINS, FORBIDDEN_GLOBALS, RESERVED_NAMES } from "../src/primitives.js";
import { ADMITTED_NODES, FORBIDDEN_CHILDREN, FORBIDDEN_NODES, KNOWN_NODES, STRUCTURAL_NODES } from "../src/syntax.js";
import { MUTATING_METHODS, arrayMethods, builtins, numberMethods, stringMethods } from "../src/library.js";
import { NotCrossable, Prng, assertCrossable } from "../src/values.js";

let pass = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` - ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ok ${name}`);
};

const here = fileURLToPath(new URL(".", import.meta.url));

async function logsOf(source: string): Promise<unknown[]> {
  const logs: unknown[] = [];
  await run(source, { runId: "surf", handler: new SimHandler({}), onLog: (l) => logs.push(l.values.length === 1 ? l.values[0] : [...l.values]) });
  return logs;
}

const codesOf = (source: string): string[] => {
  try {
    validate(source);
    return [];
  } catch (e) {
    if (e instanceof LangErrors) return e.errors.map((x) => x.code);
    throw e;
  }
};

// ---- 1) builtins: one list, both halves -----------------------------------------------------------

{
  const defined = builtins({
    runId: "x",
    programHash: "sha256:0",
    startedAt: 0,
    prng: new Prng("s"),
    assertWritable: () => undefined,
  }).map(([name]) => name);
  const validatorSide = [...BUILTINS].sort();
  const interpreterSide = [...defined].sort();
  ok("the validator's BUILTINS and the interpreter's library define the same names", JSON.stringify(validatorSide) === JSON.stringify(interpreterSide), {
    onlyValidator: validatorSide.filter((n) => !interpreterSide.includes(n)),
    onlyInterpreter: interpreterSide.filter((n) => !validatorSide.includes(n)),
  });
  ok("and no builtin is defined twice", new Set(defined).size === defined.length);
  // Executed, not inferred: a program that names every builtin runs.
  const probe = `log(${BUILTINS.map((n) => `typeof ${n}`).join(", ")});`;
  const [types] = (await logsOf(probe)) as [string[]];
  ok("every builtin is a bound name at run time", types.every((t) => t === "function" || t === "object"), types);
  ok("`undefined` is a value a program can name", (await logsOf("let u; const o = {}; log(u === undefined, o.a === undefined);"))[0]?.toString() === "true,true");
  ok("and cannot be shadowed", codesOf("const undefined = 1;").includes("L2002"));
}

// ---- 2) the node table partitions everything acorn emits ------------------------------------------

/** One snippet per node type acorn can produce, valid JavaScript whether or not it is in the language. */
const CORPUS: readonly string[] = [
  "const a = 1; let b = a + 2; b += 1; b++; --b;",
  "function f(x = 1, ...r) { return x; } const g = function () {}; const h = async (y) => await y;",
  "{ ; } if (a) { b; } else { c; } while (a) { break; } for (let i = 0; i < 1; i++) { continue; } for (const q of xs) { }",
  "switch (a) { case 1: { break; } default: break; } try { throw 1; } catch (e) { } finally { }",
  "const o = { p, q: 1, [k]: 2, ...s, m() {}, get z() { return 1; } }; const [x, , ...ys] = arr; const { p: pp = 3, ...rest } = o;",
  "o.p; o[k]; o?.p; o?.[k]; f?.(); `t${a}u`; tag`x`; [1, ...arr]; f(...arr); a ? b : c; a && b; a || b; a ?? b;",
  "typeof a; -a; !a; void 0; delete o.p; a === b; a == b; a instanceof b; k in o; (a, b); new F(); this;",
  "class C extends D { #priv = 1; static s = 2; static { } m() { super.m(); } get x() { return this.#priv; } } const K = class {};",
  "label: for (;;) { break label; } do { } while (a); for (const k in o) { } debugger;",
  "import x, { y as z } from 'm'; import * as ns from 'm'; export const e = 1; export { e as ee }; export default 1; export * from 'm'; import.meta; import('m');",
  "function* gen() { yield 1; } async function* ag() { yield* x; } new.target;",
];

{
  const seen = new Set<string>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (typeof rec.type === "string") seen.add(rec.type);
    for (const [k, v] of Object.entries(rec)) {
      if (k === "loc" || k === "start" || k === "end" || k === "range") continue;
      walk(v);
    }
  };
  for (const snippet of CORPUS) {
    try {
      walk(parse(snippet, { ecmaVersion: 2023, sourceType: "module", allowAwaitOutsideFunction: true }));
    } catch (e) {
      // `new.target` outside a function and `super` outside a method are early errors for acorn too;
      // they are parsed in a function context instead.
      walk(parse(`function f() { ${snippet} }`, { ecmaVersion: 2023, sourceType: "module" }));
    }
  }
  seen.delete("Program");
  const known = new Set(KNOWN_NODES);
  const unknown = [...seen].filter((t) => !known.has(t) && t !== "Program");
  ok("every node type acorn emitted for the corpus is on the table", unknown.length === 0, unknown);
  const unexercised = KNOWN_NODES.filter((t) => t !== "Program" && !seen.has(t));
  ok("and every node type on the table was emitted by the corpus", unexercised.length === 0, unexercised);
  const sets = [
    ["admitted", [...ADMITTED_NODES]],
    ["structural", [...STRUCTURAL_NODES]],
    ["forbidden", Object.keys(FORBIDDEN_NODES)],
    ["forbidden-children", [...FORBIDDEN_CHILDREN]],
  ] as const;
  const overlaps: string[] = [];
  for (let i = 0; i < sets.length; i += 1) {
    for (let j = i + 1; j < sets.length; j += 1) {
      const a = new Set(sets[i]![1]);
      for (const t of sets[j]![1]) if (a.has(t)) overlaps.push(`${t} in ${sets[i]![0]} and ${sets[j]![0]}`);
    }
  }
  ok("the table's sets are disjoint", overlaps.length === 0, overlaps);
}

// ---- 3) the interpreter's switches ARE the admitted set ---------------------------------------------

{
  const src = readFileSync(new URL("../src/interpret.ts", import.meta.url), "utf8");
  const labels = new Set<string>();
  for (const m of src.matchAll(/case "([A-Z][A-Za-z]+)":/g)) labels.add(m[1] as string);
  // `Program` is the entry: `run` hands its body to `executeBlock` directly, so it has no case.
  const missing = [...ADMITTED_NODES].filter((t) => t !== "Program" && !labels.has(t));
  ok("every admitted node type has a case in the interpreter", missing.length === 0, missing);
  const extra = [...labels].filter((t) => !ADMITTED_NODES.includes(t) && !STRUCTURAL_NODES.includes(t));
  ok("and the interpreter has no case for a node type the table does not admit", extra.length === 0, extra);
}

// ---- 4) every admitted node executes; every forbidden row rejects with its own code ------------------

const EXECUTES: Readonly<Record<string, [string, unknown]>> = {
  Program: ["log(1);", 1],
  ExpressionStatement: ["log(2);", 2],
  VariableDeclaration: ["const a = 3; let b = a; log(b);", 3],
  FunctionDeclaration: ["function f() { return 4; } log(f());", 4],
  BlockStatement: ["{ const a = 5; log(a); }", 5],
  IfStatement: ["if (true) { log(6); } else { log(0); }", 6],
  WhileStatement: ["let n = 0; while (n < 7) { n += 1; } log(n);", 7],
  ForStatement: ["let s = 0; for (let i = 0; i < 4; i += 1) { s += 2; } log(s);", 8],
  ForOfStatement: ["let s = 0; for (const x of [4, 5]) { s += x; } log(s);", 9],
  ReturnStatement: ["const f = () => { return 10; }; log(f());", 10],
  BreakStatement: ["let n = 0; while (true) { n = 11; break; } log(n);", 11],
  ContinueStatement: ["let n = 0; for (const x of [1, 2, 3]) { if (x === 2) { continue; } n += x; } log(n + 8);", 12],
  ThrowStatement: ["try { throw 13; } catch (e) { log(e); }", 13],
  TryStatement: ["let n = 0; try { n = 14; } finally { log(n); }", 14],
  SwitchStatement: ["switch (15) { case 15: { log(15); break; } default: break; }", 15],
  EmptyStatement: ["; log(16);", 16],
  Literal: ["log(17);", 17],
  Identifier: ["const eighteen = 18; log(eighteen);", 18],
  TemplateLiteral: ["log(`${19}`);", "19"],
  ArrayExpression: ["log([20][0]);", 20],
  ObjectExpression: ["log({ a: 21 }.a);", 21],
  MemberExpression: ["const o = { a: [22] }; log(o.a[0]);", 22],
  ChainExpression: ["const o = null; log(o?.a ?? 23);", 23],
  UnaryExpression: ["log(-(-24));", 24],
  UpdateExpression: ["let n = 24; n++; log(n);", 25],
  BinaryExpression: ["log(13 * 2);", 26],
  LogicalExpression: ["log(null ?? 27);", 27],
  ConditionalExpression: ["log(true ? 28 : 0);", 28],
  AssignmentExpression: ["let n = 0; n = 29; log(n);", 29],
  AwaitExpression: ["log(await 30);", 30],
  ArrowFunctionExpression: ["log((() => 31)());", 31],
  FunctionExpression: ["const f = function () { return 32; }; log(f());", 32],
  CallExpression: ["log(len([1, 2, 3]) + 30);", 33],
};

{
  const untested = [...ADMITTED_NODES].filter((t) => EXECUTES[t] === undefined);
  ok("every admitted node type has an execution cell", untested.length === 0, untested);
  for (const [type, [program, expected]] of Object.entries(EXECUTES)) {
    const logs = await logsOf(program);
    ok(`${type} executes`, JSON.stringify(logs[0]) === JSON.stringify(expected), logs);
  }
}

const REJECTS: Readonly<Record<string, string>> = {
  ClassDeclaration: "class C {}",
  ClassExpression: "const C = class {};",
  ThisExpression: "const f = () => this;",
  ForInStatement: "for (const k in {}) { }",
  YieldExpression: "function* g() { yield 1; }",
  TaggedTemplateExpression: "const f = () => 1; f`x`;",
  NewExpression: "const f = () => 1; new f();",
  ImportDeclaration: "import x from 'y';",
  ImportExpression: "await import('y');",
  ExportNamedDeclaration: "export const a = 1;",
  ExportDefaultDeclaration: "export default 1;",
  ExportAllDeclaration: "export * from 'y';",
  DoWhileStatement: "do { } while (false);",
  LabeledStatement: "l: for (;;) { break; }",
  SequenceExpression: "const a = (1, 2);",
  MetaProperty: "const m = import.meta;",
  DebuggerStatement: "debugger;",
};

{
  const untested = Object.keys(FORBIDDEN_NODES).filter((t) => REJECTS[t] === undefined);
  ok("every forbidden row has a rejection cell", untested.length === 0, untested);
  for (const [type, program] of Object.entries(REJECTS)) {
    const want = FORBIDDEN_NODES[type]?.code as LangErrorCode;
    ok(`${type} is rejected with ${want}`, codesOf(program).includes(want), codesOf(program));
  }
  // The conditional refusals the table cannot carry, and the operator rows.
  ok("a labelled break is L1017", codesOf("l: while (true) { break l; }").includes("L1017"));
  ok("`await` outside an async function is L1023", codesOf("function f() { await 1; }").includes("L1023"));
  ok("`with` cannot parse in a module and is still named as L1013", codesOf("with ({}) { }").includes("L1013"));
  ok("`==` is L1025", codesOf("const a = 1 == 1;").includes("L1025"));
  ok("`!=` is L1025", codesOf("const a = 1 != 1;").includes("L1025"));
  ok("`void` is L1027", codesOf("const a = void 0;").includes("L1027"));
  ok("a `__proto__` key is L1028", codesOf("const o = { __proto__: {} };").includes("L1028"));
  ok("`==` and friends never reach the interpreter: `===` is JavaScript's", (await logsOf('log(0 === "0", null === undefined);'))[0]?.toString() === "false,false");
  ok("a switch case whose block ends in a terminator is accepted", codesOf("switch (1) { case 1: { break; } default: { return; } }").length === 0 || !codesOf("switch (1) { case 1: { break; } default: { break; } }").includes("L1010"));
  ok("and one whose block does not is still L1010", codesOf("function f(x) { switch (x) { case 1: { log(1); } default: break; } }").includes("L1010"));
  ok("an unawaited USER async function is L2013", codesOf("async function w(x) { await sleep('1s'); return x; } const p = w(1);").includes("L2013"));
  ok("an unawaited const bound to an async arrow is L2013", codesOf("const w = async (x) => { await sleep('1s'); return x; }; const p = w(1);").includes("L2013"));
  ok("an awaited, returned or thunked call is not", codesOf("async function w(x) { await sleep('1s'); return x; } const a = await w(1); async function g() { return w(2); } await parallel({ b: () => w(3) });").length === 0);
  ok("a member write to a captured record from a branch is L2032", codesOf("const acc = {}; await parallel({ a: async () => { acc.a = 1; }, b: async () => 2 });").includes("L2032"));
  ok("a mutator call on a captured array from a branch is L2032", codesOf("const out = []; await parallel({ a: async () => { out.push(1); }, b: async () => 2 });").includes("L2032"));
  ok("a host global names its replacement", (() => { try { validate("const x = JSON.stringify({});"); return false; } catch (e) { return e instanceof LangErrors && e.errors.some((x) => x.code === "L2012" && x.fix.includes("json.stringify")); } })());
}

// ---- 5) the method tables, each entry called; `sort`'s total order -----------------------------------

const ARRAY_CALLS: Readonly<Record<string, string>> = {
  map: "[1].map((x) => x)", filter: "[1].filter((x) => x)", find: "[1].find((x) => x)", findIndex: "[1].findIndex((x) => x)",
  findLast: "[1].findLast((x) => x)", findLastIndex: "[1].findLastIndex((x) => x)", some: "[1].some((x) => x)", every: "[1].every((x) => x)",
  forEach: "[1].forEach((x) => x)", reduce: "[1].reduce((a, b) => a + b, 0)", flatMap: "[1].flatMap((x) => [x])", includes: "[1].includes(1)",
  indexOf: "[1].indexOf(1)", lastIndexOf: "[1].lastIndexOf(1)", slice: "[1].slice(0)", concat: "[1].concat([2])", join: "[1].join(',')",
  flat: "[[1]].flat()", at: "[1].at(0)", toReversed: "[1].toReversed()", push: "[1].push(2)", pop: "[1].pop()", shift: "[1].shift()",
  unshift: "[1].unshift(0)", splice: "[1].splice(0, 1)",
};
const STRING_CALLS: Readonly<Record<string, string>> = {
  trim: "' a '.trim()", trimStart: "' a '.trimStart()", trimEnd: "' a '.trimEnd()", toLowerCase: "'A'.toLowerCase()", toUpperCase: "'a'.toUpperCase()",
  startsWith: "'ab'.startsWith('a')", endsWith: "'ab'.endsWith('b')", includes: "'ab'.includes('a')", indexOf: "'ab'.indexOf('b')", lastIndexOf: "'ab'.lastIndexOf('b')",
  slice: "'ab'.slice(1)", substring: "'ab'.substring(1)", split: "'a,b'.split(',')", replace: "'ab'.replace('a', 'c')", replaceAll: "'aa'.replaceAll('a', 'c')",
  repeat: "'a'.repeat(2)", padStart: "'a'.padStart(2, '0')", padEnd: "'a'.padEnd(2, '0')", at: "'ab'.at(0)", charAt: "'ab'.charAt(0)", concat: "'a'.concat('b')",
};
const NUMBER_CALLS: Readonly<Record<string, string>> = {
  toFixed: "(1.5).toFixed(1)", toString: "(255).toString(16)", toPrecision: "(1.5).toPrecision(2)",
};

{
  const tables = [
    ["array", Object.keys(arrayMethods({ runId: "x", programHash: "sha256:0", startedAt: 0, prng: new Prng("s"), assertWritable: () => undefined })), ARRAY_CALLS],
    ["string", Object.keys(stringMethods()), STRING_CALLS],
    ["number", Object.keys(numberMethods()), NUMBER_CALLS],
  ] as const;
  for (const [kind, names, calls] of tables) {
    const untested = names.filter((n) => calls[n] === undefined);
    ok(`every ${kind} method has a call cell`, untested.length === 0, untested);
    const stale = Object.keys(calls).filter((n) => !names.includes(n));
    ok(`and every ${kind} call cell names a method in the table`, stale.length === 0, stale);
    const program = `log(${names.map((n) => `typeof (${calls[n]})`).join(", ")});`;
    const [types] = (await logsOf(program)) as [string[]];
    ok(`every ${kind} method is callable on its receiver`, Array.isArray(types) && types.length === names.length && types.every((t) => t !== "function"), types);
  }
  ok("a member outside the table on an array is L4014, with the table in the message", await logsOf("[1].foo()").then(() => false, (e: Error) => e.message.startsWith("L4014") && e.message.includes("flatMap")));
  ok("a host prototype is not reachable through a record", (await logsOf("const o = {}; log(o.constructor === undefined, o.hasOwnProperty === undefined, o.__proto__ === undefined);"))[0]?.toString() === "true,true,true");
  ok("`sort` orders numbers by value and strings by code unit", JSON.stringify(await logsOf('log(sort([10, 9, 1]), sort(["b", "a", "B"]));')) === JSON.stringify([[[1, 9, 10], ["B", "a", "b"]]]));
  ok("`sort` with a key breaks ties by the canonical form of the elements, whatever their input order", JSON.stringify(await logsOf('log(sort([{ n: 1, k: "b" }, { n: 1, k: "a" }], (x) => x.n), sort([{ n: 1, k: "a" }, { n: 1, k: "b" }], (x) => x.n));')) === JSON.stringify([[[{ n: 1, k: "a" }, { n: 1, k: "b" }], [{ n: 1, k: "a" }, { n: 1, k: "b" }]]]));
  ok("`sort` returns a new array and leaves its input alone", JSON.stringify(await logsOf("const xs = [2, 1]; const ys = sort(xs); log(xs, ys);")) === JSON.stringify([[[2, 1], [1, 2]]]));
  ok("`json.stringify` is the canonical form (sorted keys, no spaces)", (await logsOf('log(json.stringify({ b: 1, a: [2, { d: 3, c: 4 }] }));'))[0] === '{"a":[2,{"c":4,"d":3}],"b":1}');
  // And it REFUSES what has no canonical form, instead of silently dropping or nulling it
  // (measured before the rule: `{ a: undefined }` lost its key, `[undefined]` and NaN became
  // null — information loss wearing the canonical name).
  ok("`json.stringify` refuses a value with no canonical form (L4016), naming the path",
    await logsOf("log(json.stringify({ b: 1, a: undefined }));").then(() => false, (e: Error) => e.message.startsWith("L4016") && e.message.includes(".a"))
      && await logsOf("log(json.stringify([undefined, 1]));").then(() => false, (e: Error) => e.message.startsWith("L4016"))
      && await logsOf("log(json.stringify(0 / 0));").then(() => false, (e: Error) => e.message.startsWith("L4016")));
  // VERSION 1 HANDS ITS LOG VALUES TO THE HOST AS THEY ARE, a function included. This is pinned on
  // purpose: the walker replays every run recorded under language version 1, so a program that logs a
  // builtin (`log(map)`) must keep completing here (journal.smoke replays a checked-in recording of
  // exactly that). The engine refuses code in a log line (L4016) as ITS rule, declared as a divergence
  // in the differential suite; the day this cell reds, a v1 record has stopped replaying.
  {
    const raw: unknown[][] = [];
    const outcome = await run("const o = { a: 1 }; log(o.b, 0 / 0, map, { g: (x) => x });", { runId: "surf", handler: new SimHandler({}), onLog: (l) => raw.push([...l.values]) })
      .then(() => "ran", (e: Error) => e.message);
    ok("v1: `log` hands its values to the host as they are, absence, NaN and a function included",
      outcome === "ran" && raw.length === 1 && raw[0][0] === undefined && Number.isNaN(raw[0][1]) && typeof raw[0][2] === "function" && typeof (raw[0][3] as { g: unknown }).g === "function", { outcome, raw });
  }
  // JSON can spell an OWN field named __proto__, which the literal (L1028) and the member write
  // (L4014) both refuse — a parse that minted one was a bypass around both (measured).
  ok("`json.parse` refuses a \"__proto__\" key (L4016), exactly as the literal refuses it",
    await logsOf(`log(json.parse('{"__proto__":{"polluted":true}}'));`).then(() => false, (e: Error) => e.message.startsWith("L4016") && e.message.includes("__proto__"))
      && await logsOf(`log(json.parse('{"nested":{"__proto__":1}}'));`).then(() => false, (e: Error) => e.message.startsWith("L4016"))
      && JSON.stringify(await logsOf(`log(keys(json.parse('{"constructor":1}')));`)) === '[["constructor"]]');
  // The order is TOTAL: NaN sorts after every number, undefined and null rank below everything,
  // and both directions of the same input agree (measured before the rule: NaN compared "equal"
  // to every number and `[undefined, null]` kept its arrival order).
  // The boundary itself, held directly: the three shapes a PROGRAM can no longer build (L4019,
  // L1028, L4016 close the in-language routes) but a HANDLER result or host caller still can.
  // Measured before the checks: a sparse array crossed with its holes canonicalized to silent
  // nulls, a cycle "failed" by overflowing the host stack, and an own __proto__ field crossed.
  {
    const refuses = (v: unknown, needle: string): boolean => {
      try {
        assertCrossable(v, "probe");
        return false;
      } catch (e) {
        return e instanceof NotCrossable && e.message.includes(needle);
      }
    };
    const sparse: unknown[] = [];
    sparse[2] = 1;
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const withProto = JSON.parse('{"__proto__": {"x": 1}}') as Record<string, unknown>;
    const shared = { k: 1 };
    ok("the crossing boundary refuses a sparse array, a cycle, and an own __proto__ field by name",
      refuses(sparse, "hole") && refuses(cyclic, "cycle") && refuses(withProto, "__proto__"));
    ok("but a diamond — one sub-record referenced twice — still crosses",
      (() => { try { assertCrossable({ a: shared, b: shared }, "probe"); return true; } catch { return false; } })());
  }
  ok("`sort` is total: NaN after every number, undefined below null, both directions agreeing",
    JSON.stringify(await logsOf("log(sort([1, 0 / 0, 0]), sort([0 / 0, 0, 1]));")) === '[[[0,1,null],[0,1,null]]]'
      && JSON.stringify(await logsOf("log(sort([null, undefined])[0] === undefined, sort([undefined, null])[0] === undefined, sort([\"b\", 2, null, true])[0] === null);")) === '[[true,true,true]]');
  ok("a fresh local record and array may be written; a value that crossed an effect boundary may not (L2031)",
    (await logsOf("const o = { a: 1 }; o.b = 2; const xs = [1]; xs.push(2); xs[2] = 6; xs[0] = 0; log(o, xs.length);"))[0]?.toString() === "[object Object],3"
      && await logsOf('const b = await spawn("b"); b.x = 1;').then(() => false, (e: Error) => e.message.startsWith("L2031")));
  // Contiguous or refused: a write past the end would create holes, a value class this language
  // does not have (measured before the rule: `xs[2] = 1` on an empty array built a sparse array
  // whose holes crossed an effect boundary as silent nulls). At the length it appends.
  ok("an array index write past the end is L4019, catchable, and names the index and the length",
    await logsOf("const xs = [1, 2]; xs[5] = 6;").then(() => false, (e: Error) => e.message.startsWith("L4019") && e.message.includes("index 5") && e.message.includes("length 2"))
      && JSON.stringify(await logsOf("const xs = []; try { xs[2] = 1; } catch (e) { log(e.code); } log(xs);")) === '["L4019",[]]');
  // No implicit conversion: a container or function where a primitive is needed is L4018 rather
  // than the host's ToPrimitive machinery (measured before the rule: `o + 1` with an own `valueOf`
  // closure crashed with a raw host TypeError, and `${f}` printed the interpreter's compiled
  // closure source).
  ok("`+`, comparison, unary minus, and `${...}` refuse a record, an array, or a function with L4018",
    await logsOf("const o = { a: 1 }; log(o + 1);").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("log([1] + 1);").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("const o = { a: 1 }; log(o > o);").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("log(-[1]);").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("const f = () => 1; log(`${f}`);").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && JSON.stringify(await logsOf('const o = { a: 1 }; try { log(`${o}`); } catch (e) { log(e.code); }')) === '["L4018"]');
  // `++`/`--` count, and refuse the same way as `+`/`+=` on a record, a numeric string or null
  // rather than settling a record as NaN or a string as a number (#646): the fast path (a number
  // operand) keeps counting natively.
  ok("`++` and `--` refuse a record, a numeric string or null with L4018 and keep a number native",
    await logsOf("const o = { c: {} }; o.c++; log(o.c);").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf('let n = "5"; n++; log(n);').then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("let n = null; n--; log(n);").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && JSON.stringify(await logsOf('const o = { c: {} }; try { o.c++; } catch (e) { log(e.code); }')) === '["L4018"]'
      && JSON.stringify(await logsOf("let n = 1; n++; ++n; log(n);")) === "[3]");
  ok("but identity comparison takes any operands, and primitives coerce as JavaScript coerces them",
    JSON.stringify(await logsOf('const o = { a: 1 }; const p = o; log(o === p, o !== p, "a" + 1, true + 1, null + 1);')) === '[[true,false,"a1",2,1]]');
  // A callable `then` is the one member a record may not carry, on any route that writes one
  // (measured before the rule: a record returned from a program function was adopted at the
  // interpreter's own async boundary, the record's `then` ran with the machinery's continuations,
  // the await that adopted it never settled, and the rejection the throw became escaped with no
  // owner and killed the host process, run, journal and all). The refusal is at the write, so no
  // thenable value ever exists for the machinery to adopt. Each refusal is raced against a timer:
  // without the guard the adoption PENDS forever, and a cell that hangs instead of reddening
  // proves nothing.
  {
    const bounded = async <T,>(p: Promise<T>, ms = 4000): Promise<T | "unsettled"> => {
      let t: ReturnType<typeof setTimeout> | undefined;
      const timer = new Promise<"unsettled">((res) => { t = setTimeout(() => res("unsettled"), ms); });
      try {
        return await Promise.race([p, timer]);
      } finally {
        clearTimeout(t);
      }
    };
    const refuses = async (source: string): Promise<boolean> =>
      (await bounded(logsOf(source).then(() => "no fault", (e: Error) => (e.message.startsWith("L4021") ? "L4021" : `other: ${e.message}`)))) === "L4021";
    ok("a record literal, a member write, and a computed member write each refuse a callable `then` with L4021",
      (await refuses("const o = { then: () => 1 };"))
      && (await refuses("const o = {}; o.then = () => 1;"))
      && (await refuses('const k = "then"; const o = {}; o[k] = () => 1;'))
      && JSON.stringify(await logsOf('try { const o = { then: () => 1 }; } catch (e) { log(e.code); }')) === '["L4021"]');
    ok("`then` under any other spelling is data, and a function under another name is still a value",
      JSON.stringify(await logsOf('const o = { then: 5 }; const p = { go: () => 2 }; log(o.then, p.go());')) === '[[5,2]]');
    // The repro that owned the fix, kept as a cell: a returned record whose `then` throws must be
    // the run's own L4021 fault, and NOTHING may leave the run as an unhandled rejection while it
    // is. Before the guard this cell killed the host running it.
    let escaped: unknown;
    const onEscape = (reason: unknown): void => { escaped = reason ?? true; };
    process.on("unhandledRejection", onEscape);
    const outcome = await bounded(run(
      'function evil() { return { then: () => { throw { code: "stray" } } }; } evil();',
      { runId: "surf-then", handler: new SimHandler({}) },
    ).then(() => "resolved", (e: Error) => (e.message.startsWith("L4021") ? "L4021" : `other: ${e.message}`)));
    process.off("unhandledRejection", onEscape);
    ok("a returned record whose `then` throws is owned by the run as L4021, and no rejection escapes the host",
      outcome === "L4021" && escaped === undefined, { outcome, escaped });
  }
  // A computed member key is the same coercion site (measured before the rule: `o[k] = 1` with a
  // record key silently minted the own field "[object Object]", and `o[key]` with an own `toString`
  // closure logged a raw L4000 host error and then killed the process AFTER the run returned — the
  // closure ran inside host ToPrimitive with no Frame).
  ok("a computed member key that is a record, array, or function is L4018, catchable, on write and read",
    await logsOf("const k = {}; const o = {}; o[k] = 1;").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("const xs = [1]; log(xs[[0]]);").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf('const f = () => "x"; const o = { x: 1 }; log(o[f]);').then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && JSON.stringify(await logsOf('const key = { toString: () => "x" }; const o = { x: 1 }; try { log(o[key]); } catch (e) { log(e.code); }')) === '["L4018"]');
  ok("a primitive computed key spells as JavaScript spells it, and no host field is minted",
    JSON.stringify(await logsOf('const o = {}; o[1] = "a"; o[true] = "b"; log(o["1"], o["true"], keys(o));')) === '[["a","b",["1","true"]]]');
  // "memberKey is the single choke point" is an exhaustiveness claim, so it is measured rather than
  // assumed: the syntax table's computed-access forms are a closed universe, and each one must hit
  // the same refusal. A route added later that constructs its own key skips the guard and reds here
  // on arrival, not after a reviewer finds it.
  ok("every computed-access form the grammar admits funnels through the key guard",
    (await Promise.all([
      "const k = {}; const o = { a: 1 }; log(o[k]);",
      "const k = {}; const o = { a: 1 }; log(o?.[k]);",
      "const k = {}; const o = {}; o[k] = 1;",
      "const k = {}; const o = { a: 1 }; o[k] += 1;",
      "const k = {}; const o = { a: 1 }; o[k]++;",
      "const k = {}; const o = { a: 1 }; --o[k];",
      "const k = {}; const o = { a: () => 1 }; log(o[k]());",
      "const k = {}; const o = { a: () => 1 }; log(o?.[k]());",
      "const k = {}; const o = {}; [o[k]] = [1];",
      "const k = {}; const o = {}; ({ a: o[k] } = { a: 1 });",
      "const k = {}; const o = {}; [...o[k]] = [1];",
      "const k = {}; const o = {}; [o[k] = 5] = [];",
      "const k = {}; const o = {}; for (o[k] of [1]) { log(1); }",
      "const k = {}; const o = {}; o[k] ??= 1;",
    ].map((s) => logsOf(s).then(() => "ran", (e: Error) => (e.message.startsWith("L4018") ? "L4018" : "other"))))).every((r) => r === "L4018"));
  // And the fourteen forms above are DERIVED from the table, not hand-copied beside it: the
  // validator admits exactly ADMITTED_NODES and STRUCTURAL_NODES and refuses every other node type
  // with its row's code or L1029 (section 2 holds acorn's whole emission to that partition), so the
  // table is the universe of syntax that can exist at run time. Every type in it is classified
  // here: KEY-COERCING (the interpreter hands a computed member's key to the guard on a route of
  // its own — each one exercised by a form above) or KEY-INERT (it can only CONTAIN a member
  // expression, and the member's own route evaluates it). A type added to the table lands in
  // neither set and reds this cell until it is classified with a reason.
  {
    const coercing = new Set([
      "MemberExpression", "ChainExpression", "AssignmentExpression", "UpdateExpression",
      "CallExpression", "ForOfStatement", "ArrayPattern", "ObjectPattern", "RestElement",
      "AssignmentPattern",
    ]);
    const inert = new Set([
      "Program", "ExpressionStatement", "VariableDeclaration", "FunctionDeclaration",
      "BlockStatement", "IfStatement", "WhileStatement", "ForStatement", "ReturnStatement",
      "BreakStatement", "ContinueStatement", "ThrowStatement", "TryStatement", "SwitchStatement",
      "EmptyStatement", "Literal", "Identifier", "TemplateLiteral", "ArrayExpression",
      "ObjectExpression", "UnaryExpression", "BinaryExpression", "LogicalExpression",
      "ConditionalExpression", "AwaitExpression", "ArrowFunctionExpression", "FunctionExpression",
      "VariableDeclarator", "Property", "SpreadElement", "TemplateElement", "SwitchCase",
      "CatchClause",
    ]);
    const table = [...ADMITTED_NODES, ...STRUCTURAL_NODES];
    const unclassified = table.filter((t) => !coercing.has(t) && !inert.has(t));
    const doubly = table.filter((t) => coercing.has(t) && inert.has(t));
    const phantom = [...coercing, ...inert].filter((t) => !table.includes(t));
    ok("every admitted node type is classified against the key guard: coercing (exercised above) or inert, no type unclassified",
      unclassified.length === 0 && doubly.length === 0 && phantom.length === 0,
      { unclassified, doubly, phantom });
  }
  // The same law at the library boundary: where a builtin or method parameter expects a primitive,
  // a container or function is refused (L4018) before the host can coerce it (measured before the
  // gate: `parseNumber({ valueOf: () => 99 })` logged null with the run settling OK — a journal
  // could have recorded the wrong value — and the process dying AFTER the run returned; `abs({})`
  // was a silent NaN; `sum([{ valueOf: () => 9 }])` answered the string "0[object Object]";
  // `assert(false, spy)` and `join([spy], ",")` died the same way). Non-closure shapes lead the
  // conjunction so a regression reds cleanly before any closure can detach a rejection.
  ok("a library argument where a primitive is needed refuses a container or function with L4018, catchably, and the process survives",
    await logsOf("log(abs({}));").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("log(sum([{ a: 1 }]));").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf('log(join([{ a: 1 }], ","));').then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("const xs = [1]; log(xs.join({ sep: 1 }));").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && JSON.stringify(await logsOf('const spy = { valueOf: () => 99 }; try { log(parseNumber(spy)); } catch (e) { log(e.code); }')) === '["L4018"]'
      && await logsOf('const spy = { toString: () => "x" }; assert(false, spy);').then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf('const spy = { toString: () => "x" }; log("a".repeat(spy));').then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("const spy = { valueOf: () => 2 }; log([1, 2, 3].at(spy));").then(() => false, (e: Error) => e.message.startsWith("L4018"))
      && await logsOf("const spy = { valueOf: () => 2 }; log((1.5).toFixed(spy));").then(() => false, (e: Error) => e.message.startsWith("L4018")));
  ok("and the declared container positions still take containers: no over-fence",
    JSON.stringify(await logsOf("const r = { a: 1 }; const xs = [r]; log(len(xs), xs.includes(r), merge(r, { b: 2 }).b);")) === "[[1,true,2]]"
      && JSON.stringify(await logsOf("log(map([1], (x) => x + 1));")) === "[[2]]"
      && JSON.stringify(await logsOf("log(sort([[2], [1]])[0]);")) === "[[1]]"
      && JSON.stringify(await logsOf("log(json.stringify({ a: 1 }));")) === '["{\\"a\\":1}"]');
  // len counts exactly the kinds that have a length of their own (measured before the rule:
  // len of a program function answered 2 whatever parameters it declared, the host arity of the
  // interpreter's own wrapper; len of a builtin answered 0; len of a record, a number or a
  // boolean silently answered undefined; len of null surfaced the host's TypeError text). The
  // host's Function.length is a property of the runtime's closure, not a program value.
  ok("len counts an array or a string and refuses every other kind with L4016, catchably, with no host text",
    await logsOf("const f = (a, b, c) => a; log(len(f));").then(() => false, (e: Error) => e.message.startsWith("L4016") && e.message.includes("a function"))
      && await logsOf("const h = map; log(len(h));").then(() => false, (e: Error) => e.message.startsWith("L4016"))
      && await logsOf("const o = { a: 1 }; log(len(o));").then(() => false, (e: Error) => e.message.startsWith("L4016") && e.message.includes("a record"))
      && await logsOf("log(len(5));").then(() => false, (e: Error) => e.message.startsWith("L4016"))
      && await logsOf("log(len(null));").then(() => false, (e: Error) => e.message.startsWith("L4016") && !e.message.includes("Cannot read properties"))
      && JSON.stringify(await logsOf('try { log(len(true)); } catch (e) { log(e.code); } log(len([1, 2]), len("abc"));')) === '["L4016",[2,3]]');
  // A method is not a value: it is looked up at the call and exists nowhere else (measured before
  // the rule: `xs.map === xs.map` was false where JavaScript says true, and an extracted `push`
  // wrote to its receiver where strict JavaScript throws).
  ok("a bare method read is L4020, catchable, and names the method",
    await logsOf("const xs = [1]; const m = xs.map;").then(() => false, (e: Error) => e.message.startsWith("L4020") && e.message.includes("map"))
      && await logsOf('log("a".trim === "a".trim);').then(() => false, (e: Error) => e.message.startsWith("L4020"))
      && await logsOf("const xs = [1]; const { push } = xs;").then(() => false, (e: Error) => e.message.startsWith("L4020"))
      && JSON.stringify(await logsOf("const xs = [1, 2]; log(xs.map((x) => x * 2));")) === '[[2,4]]');
  // `xs.length = n` is a write the table permits; a LONGER length is refused with its own code rather
  // than escaping as the host's "Cannot redefine property: length" (measured before the rule).
  ok("`xs.length = n` longer than the array, negative, or not an integer is L4017, catchable, and names the bound",
    await logsOf("const xs = [1]; xs.length = 3;").then(() => false, (e: Error) => e.message.startsWith("L4017") && e.message.includes("current length (1)"))
      && await logsOf("const xs = [1]; xs.length = -1;").then(() => false, (e: Error) => e.message.startsWith("L4017"))
      && await logsOf("const xs = [1]; xs.length = 0.5;").then(() => false, (e: Error) => e.message.startsWith("L4017"))
      && JSON.stringify(await logsOf('const xs = [1]; try { xs.length = 3 } catch (e) { log(e.code) } log(xs);')) === '["L4017",[1]]');
  ok("a value born outside a concurrent branch and written inside it, through an alias, is L2032",
    await logsOf("const acc = {}; await parallel({ a: async () => { const local = acc; local.a = 1; }, b: async () => 2 });").then(() => false, (e: Error) => e.message.startsWith("L2032")));
  ok("a value born inside a branch may be written there and is returned frozen",
    JSON.stringify(await logsOf("const r = await parallel({ a: async () => { const xs = []; xs.push(1); return xs; } }); log(r.a);")) === "[[1]]"
      && await logsOf("const r = await parallel({ a: async () => [1] }); r.a.push(2);").then(() => false, (e: Error) => e.message.startsWith("L2031")));
  // The boundary refuses INPUTS as well as results, before any entry is written: `undefined` and a
  // non-finite number are L3041, a function is L3042, and the argument is named.
  const refusedAs = (source: string): Promise<string> =>
    logsOf(source).then(() => "accepted", (e: Error) => e.message.slice(0, 5));
  ok("`undefined` inside an effect's argument is L3041, naming the argument",
    await refusedAs('const b = await spawn("b"); await ask(b, { name: "q", schema: { x: undefined } });') === "L3041"
      && await logsOf('const b = await spawn("b"); await ask(b, { name: "q", schema: { x: undefined } });')
        .then(() => false, (e: Error) => e.message.includes("argument 2 of `ask`.schema.x")));
  ok("an undefined message filter keeps the generic L3041 diagnostic",
    await logsOf('await wait({ event: "message", channel: "name", matches: undefined });')
      .then(() => false, (e: Error & { code?: string }) => e.code === "L3041" &&
        e.message === 'L3041 argument 1 of `wait`.matches is undefined, which is not a value here. Use null when you mean "no value"'));
  ok("an undefined message sender keeps the generic L3041 diagnostic when the channel is defined",
    await logsOf('await wait({ event: "message", channel: "name", from: undefined });')
      .then(() => false, (e: Error & { code?: string }) => e.code === "L3041" &&
        e.message === 'L3041 argument 1 of `wait`.from is undefined, which is not a value here. Use null when you mean "no value"'));
  ok("a message wait given a bare channel name is L3041 with the channel handle repair",
    await logsOf('await wait(message("name"));')
      .then(() => false, (e: Error & { code?: string }) => e.code === "L3041" && e.message.includes('channel("name")')));
  ok("a non-finite number inside an effect's argument is L3041",
    await refusedAs('const b = await spawn("b"); await ask(b, { name: "q", schema: { x: 1 / 0 } });') === "L3041");
  ok("a function inside an effect's argument is L3042",
    await refusedAs('const b = await spawn("b"); await ask(b, { name: "q", schema: { f: (x) => x } });') === "L3042");
  ok("a refused input writes no journal entry",
    await (async () => {
      const r = await run('const b = await spawn("b"); try { await ask(b, { name: "q", schema: { x: undefined } }); } catch (e) { log(e.code); }', { runId: "surf", handler: new SimHandler({}) });
      return r.journal.entries().map((e) => e.kind).join(",") === "spawn";
    })());
}

// ---- 6) the language reference and the guide parse ------------------------------------------------------

for (const rel of ["spec/cotal-lang.md", "docs/workflows.mdx", "docs/workflow-runtime.mdx", "docs/workflow-effects.mdx", "docs/lang-card.mdx"]) {
  // Both documents are part of the repository, so an unreadable one throws here and fails the suite
  // rather than skipping its cell. The read folds CRLF to LF: on a CRLF checkout the fence regex
  // below would find no block at all, and a cell over zero blocks is green without having validated
  // anything.
  const text = readFileSync(`${here}/../../../${rel}`, "utf8").replace(/\r\n/g, "\n");
  const blocks = [...text.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1] as string);
  const bad: string[] = [];
  for (const [i, block] of blocks.entries()) {
    // A block marked as an example of a REFUSAL states its code on the first line.
    const refusal = /^\/\/ refused: (L\d{4})/.exec(block);
    const codes = codesOf(block);
    if (refusal !== null) {
      if (!codes.includes(refusal[1] as string)) bad.push(`block ${i + 1}: expected ${refusal[1]}, got ${codes.join(",") || "accepted"}`);
    } else if (codes.length > 0) {
      bad.push(`block ${i + 1}: ${codes.join(",")}`);
    }
  }
  // Both documents carry js blocks, so a count of zero is a document this cell no longer reads,
  // not a pass: the cell requires at least one block to have been validated.
  ok(`every js block in ${rel} validates as written (${blocks.length} blocks)`, blocks.length > 0 && bad.length === 0, bad);
}

// ---- 7) Appendix A IS the catalog, rendered ------------------------------------------------------
//
// The document and `CATALOG` are two copies of one table, and nothing compared them. That is not a
// hypothetical: L5024's row said "A recorded binding has no canonical form" while the code raised
// "A recorded value has no canonical form" for four commits, because the rule grew to cover a
// failure's detail and a scope's result and the row was left behind. A reader repairing a program
// searches the document for the title the tool printed, and finds nothing.
//
// TWO CELLS, NOT ONE CONJUNCTION. A single cell would go red with equal confidence whether a row
// went missing or a title drifted, and those want different repairs: one is a code the catalog and
// the document disagree about HAVING, the other a code they disagree about SAYING. The drift that
// caused this section is the second kind, and it is the quieter one.
//
// The read is deliberately NOT the tolerant one above: those cells skip when the file is absent,
// which is right for examples and wrong here, because a catalog cross-check that skips reports the
// same green whether the document agreed or was not there at all.
{
  const appendix = readFileSync(`${here}/../../../spec/cotal-lang.md`, "utf8");
  const start = appendix.indexOf("## Appendix A");
  const end = appendix.indexOf("\n## ", start + 1);
  const section = start === -1 ? "" : appendix.slice(start, end === -1 ? undefined : end);
  const rows = [...section.matchAll(/^\| (L\d{4}) \| (.+?) \|$/gm)].map((m) => [m[1] as string, m[2] as string] as const);
  const codes = rows.map(([c]) => c);
  const cataloged = Object.keys(CATALOG);
  const missingRow = cataloged.filter((c) => !codes.includes(c));
  const extraRow = codes.filter((c) => !cataloged.includes(c));
  const duplicated = codes.filter((c, i) => codes.indexOf(c) !== i);
  // THE FLOOR IS THE LOAD-BEARING THIRD, and it is asserted against a NUMBER rather than printed.
  // Both comparisons below are between two collections, and two EMPTY collections agree perfectly:
  // if the row pattern stops matching (the table's format changes, it moves behind another heading)
  // or the catalog stops parsing, the cells that follow pass and print that all rows agree. A floor
  // well under the real count reds on a parser that broke without hard-coding a number that has to
  // be edited whenever a code is added.
  ok(
    `the reference and the catalog both parse to a full table: ${rows.length} rows read, ${cataloged.length} codes, floor 90 each`,
    rows.length >= 90 && cataloged.length >= 90,
    { rows: rows.length, catalog: cataloged.length },
  );
  ok(
    `Appendix A lists exactly the catalog's codes, ${cataloged.length} of them, each once`,
    missingRow.length === 0 && extraRow.length === 0 && duplicated.length === 0 && rows.length === cataloged.length,
    { rows: rows.length, catalog: cataloged.length, missingRow, extraRow, duplicated },
  );
  const drift = rows
    .filter(([c, t]) => (CATALOG as Record<string, string>)[c] !== t)
    .map(([c, t]) => `${c}: appendix "${t}" vs catalog "${(CATALOG as Record<string, string>)[c] ?? "(absent)"}"`);
  ok(`and every one of those ${rows.length} rows carries the title the code raises`, drift.length === 0, drift);

  // THE OTHER DIRECTION, which the two cells above cannot see: they compare the catalog against
  // the reference, and agree perfectly about a code the SOURCE throws that is in neither. `L1000`
  // was thrown at eight sites for years — "unsupported expression", "not implemented in this
  // interpreter" — and no reader could look it up, because the `L` space is the language's errors
  // and that one was the implementation's own defect wearing a language code.
  // EVERY FILE THE PACKAGE SHIPS, subdirectories included. The scan read `src/*.ts` and called the
  // package clean while `src/engine/` still threw the very code the walker had just stopped
  // throwing: a scan scoped to one directory grades that directory, and reports the package.
  const srcDir = new URL("../src/", import.meta.url);
  const thrown = new Map<string, string[]>();
  for (const file of readdirSync(srcDir, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(new URL(file, srcDir), "utf8");
    // Over the WHOLE file, not line by line: the multi-line spelling `new RuntimeFault(\n "L1000",`
    // puts the code on the line after the constructor, and a per-line match read seven of the
    // engine's eleven sites as clean. Comments quote codes to explain them; only a THROW mints one,
    // and a constructor call is never inside a comment in this package.
    for (const m of text.matchAll(/new (?:RuntimeFault|EffectError)\(\s*"(L\d{4})"/g)) {
      const code = m[1] as string;
      const line = text.slice(0, m.index).split("\n").length;
      thrown.set(code, [...(thrown.get(code) ?? []), `${file}:${line}`]);
    }
  }
  const uncataloged = [...thrown.entries()].filter(([code]) => !(code in CATALOG));
  ok(
    `every code this package THROWS is one the catalog carries: ${thrown.size} distinct codes at ${[...thrown.values()].flat().length} sites`,
    thrown.size >= 8 && uncataloged.length === 0,
    uncataloged.map(([code, at]) => `${code} at ${at.join(", ")}`),
  );
}

// ---- 8) the exported name and node tables and CATALOG are frozen ---------------------------------
//
// These were exported as plain `Set`s and an unfrozen record, and a caller's `add`, `delete` or
// assignment changed what `validate` admitted, or how it titled an error, for the whole process.
// `Object.freeze` does not stop a `Set`'s `add`, so none of them may be a `Set` at all.
{
  const tables = { ADMITTED_NODES, STRUCTURAL_NODES, RESERVED_NAMES, FORBIDDEN_GLOBALS, MUTATING_METHODS, CATALOG };
  const open = Object.entries(tables).filter(([, t]) => t instanceof Set || !Object.isFrozen(t)).map(([n]) => n);
  ok("the exported name and node tables and CATALOG are frozen, and none is a Set", open.length === 0, open);
}

console.log(`surface.smoke: ${pass} checks passed`);
