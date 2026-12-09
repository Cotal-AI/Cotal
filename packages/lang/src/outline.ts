/**
 * The outline of a program: every effect and scope the SOURCE writes, nested the way step keys nest.
 *
 * It answers "what does this program declare", from the validated AST alone, with nothing run. That
 * is a different question from the dry run's "what would it do under this script", and the outline
 * says where the source cannot answer:
 *
 * - a branch on a value (`if`, `?:`, `switch`, `&&`, a `catch`) is a `choice`: its arms are all
 *   listed, and which one runs is the run's to decide;
 * - a loop body is a `loop`: its steps are listed once and may run any number of times;
 * - a `fanOut` body and a `waitUntil` probe are listed once under a branch with no key, because the
 *   keys are the run's items and observations;
 * - a step whose name the source does not spell (a computed persona, an option bag held in a
 *   variable) has `name: null`.
 *
 * `choice` and `loop` are not journal kinds. They open no scope and write no entry, so the steps
 * inside them share the key namespace of the scope around them, exactly as they do at run time.
 */
import { validate } from "./grammar.js";
import { children, isFunctionNode, propertyKeyName, type AnyNode } from "./grammar-shared.js";
import type { JournalKind, ScopeKind } from "./keys.js";
import { PRIMITIVES } from "./primitives.js";

export interface OutlineBranch {
  /** The branch key as the step key writes it (`b:<key>`), or null where the run supplies it. */
  readonly key: string | null;
  readonly steps: readonly OutlineStep[];
}

export interface OutlineStep {
  readonly kind: JournalKind | "choice" | "loop";
  /** The step name; "" for a step written without one; null when it is computed at run time.
   *  For a `choice` or a `loop`, the source text that decides it. */
  readonly name: string | null;
  /** Present on a scope, a `waitUntil`, a `choice` and a `loop`. */
  readonly branches?: readonly OutlineBranch[];
  /** The 1-based source line of the call or statement. */
  readonly line: number;
}

/** A scope that runs ONE body: which argument it is, and the key its branch is journalled under
 *  (null where the run supplies it). `parallel` and `race` take a record or a list of bodies. */
const SCOPE_BODY: Readonly<Record<Exclude<ScopeKind, "parallel" | "race">, { at: number; key: string | null }>> = {
  fanOut: { at: 1, key: null },
  conclave: { at: 1, key: "in" },
  once: { at: 0, key: "in" },
};
const LOOPS = new Set(["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement", "DoWhileStatement"]);
const TEXT_LIMIT = 60;

/** Parse, validate and outline a program. Throws what {@link validate} throws. */
export function outline(source: string, file?: string): OutlineStep[] {
  const { ast } = validate(source, file);
  const functions = new Map<string, AnyNode | null>();
  const declare = (name: unknown, fn: AnyNode): void => {
    if (typeof name === "string") functions.set(name, functions.has(name) ? null : fn);
  };
  const scan = (node: AnyNode): void => {
    if (node.type === "FunctionDeclaration") declare((node.id as AnyNode | undefined)?.name, node);
    const init = node.init as AnyNode | undefined;
    if (node.type === "VariableDeclarator" && init !== undefined && init !== null && isFunctionNode(init)) declare((node.id as AnyNode).name, init);
    for (const child of children(node)) scan(child);
  };
  scan(ast);

  const line = (node: AnyNode): number => (node.loc as { start: { line: number } } | undefined)?.start.line ?? 1;
  const text = (node: AnyNode): string => {
    const raw = source.slice(node.start, node.end).replace(/\s+/g, " ");
    return raw.length > TEXT_LIMIT ? `${raw.slice(0, TEXT_LIMIT - 1)}…` : raw;
  };
  const literal = (node: AnyNode | undefined): string | null | undefined =>
    node === undefined ? undefined : node.type === "Literal" && typeof node.value === "string" ? node.value : null;
  /** A named option's value node, or undefined when the bag or the key is absent. */
  const option = (bag: AnyNode | undefined, key: string): AnyNode | undefined =>
    bag?.type === "ObjectExpression"
      ? ((bag.properties as AnyNode[]).find((p) => p.type === "Property" && propertyKeyName(p) === key)?.value as AnyNode | undefined)
      : undefined;

  /** The name the interpreter keys this call under: the literal, "" for none, null when computed. */
  const nameOf = (callee: string, args: AnyNode[]): string | null => {
    if (callee === "checkpoint") return literal(args[0]) ?? null;
    // A step name is a literal or absent (L3013), so it is unknown only when the bag itself is not
    // written out here: a variable, or a spread that may carry one.
    const bag = args[PRIMITIVES[callee]!.optionsAt];
    const named = literal(option(bag, "name"));
    if (named !== undefined) return named;
    if (bag !== undefined && (bag.type !== "ObjectExpression" || (bag.properties as AnyNode[]).some((p) => p.type !== "Property"))) return null;
    if (callee === "participant") return "participant";
    if (callee !== "spawn") return "";
    // An unnamed spawn is keyed by its persona: the string, or the record's `persona` or `name`.
    const subject = args[0];
    return literal(subject) ?? literal(option(subject, "persona")) ?? literal(option(subject, "name")) ?? null;
  };

  /** Functions being inlined, so a helper that calls itself is listed once and not forever. */
  const inlining = new Set<AnyNode>();
  const body = (thunk: AnyNode | undefined): OutlineStep[] => {
    const fn = thunk === undefined ? undefined : isFunctionNode(thunk) ? thunk : thunk.type === "Identifier" ? functions.get(thunk.name as string) ?? undefined : undefined;
    if (fn === undefined || inlining.has(fn)) return [];
    inlining.add(fn);
    const steps: OutlineStep[] = [];
    walk(fn.body as AnyNode, steps);
    inlining.delete(fn);
    return steps;
  };
  const structural = (kind: "choice" | "loop", node: AnyNode, name: string, arms: [string, OutlineStep[]][], out: OutlineStep[]): void => {
    const branches = arms.filter(([, steps]) => steps.length > 0).map(([key, steps]) => ({ key, steps }));
    if (branches.length > 0) out.push({ kind, name, branches, line: line(node) });
  };
  const arm = (node: AnyNode | null | undefined): OutlineStep[] => {
    const steps: OutlineStep[] = [];
    if (node !== undefined && node !== null) walk(node, steps);
    return steps;
  };

  function call(node: AnyNode, out: OutlineStep[]): void {
    const callee = node.callee as AnyNode;
    const args = node.arguments as AnyNode[];
    const name = callee.type === "Identifier" ? (callee.name as string) : undefined;
    const spec = name !== undefined && Object.hasOwn(PRIMITIVES, name) ? PRIMITIVES[name] : undefined;
    if (name === undefined || spec === undefined) {
      // Not a primitive: its arguments are evaluated, and a helper the program declares runs here.
      // A function handed to anything else (`items.map(fn)`) is called as often as that decides.
      walk(callee, out);
      for (const a of args) {
        if (isFunctionNode(a)) structural("loop", a, text(callee), [["each call", body(a)]], out);
        else walk(a, out);
      }
      if (name !== undefined && functions.get(name)) out.push(...body(callee));
      return;
    }
    const kind: JournalKind | null = spec.kind ?? spec.scope;
    if (kind === null) {
      // A pure primitive (`replied`, `channel`): it writes no entry, and its arguments may hold steps.
      for (const a of args) walk(a, out);
      return;
    }
    const records = spec.scope === "parallel" || spec.scope === "race";
    const bodyAt = spec.probeAt !== undefined ? { at: spec.probeAt, key: null }
      : spec.scope !== null && !records ? SCOPE_BODY[spec.scope as keyof typeof SCOPE_BODY] : undefined;
    // Arguments are evaluated before the call, so a step written inside one comes first.
    args.forEach((a, i) => { if (!(records && i === 0) && i !== bodyAt?.at) walk(a, out); });
    const step = { kind, name: nameOf(name, args), line: line(node) };
    if (records) {
      const first = args[0];
      const branches: OutlineBranch[] = first?.type === "ObjectExpression"
        ? (first.properties as AnyNode[]).map((p) => ({ key: p.type === "Property" ? propertyKeyName(p) : null, steps: body(p.value as AnyNode | undefined) }))
        : first?.type === "ArrayExpression"
          ? (first.elements as (AnyNode | null)[]).map((e, i) => ({ key: String(i), steps: body(e ?? undefined) }))
          : [{ key: null, steps: [] }];
      out.push({ ...step, branches });
    } else if (bodyAt !== undefined) {
      out.push({ ...step, branches: [{ key: bodyAt.key, steps: body(args[bodyAt.at]) }] });
    } else {
      out.push(step);
    }
  }

  function walk(node: AnyNode, out: OutlineStep[]): void {
    if (isFunctionNode(node)) return; // A function's steps belong to where it is called.
    if (node.type === "CallExpression") return call(node, out);
    if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
      walk(node.test as AnyNode, out);
      return structural("choice", node, text(node.test as AnyNode), [["then", arm(node.consequent as AnyNode)], ["else", arm(node.alternate as AnyNode | null)]], out);
    }
    if (node.type === "LogicalExpression") {
      walk(node.left as AnyNode, out);
      return structural("choice", node, `${text(node.left as AnyNode)} ${node.operator as string}`, [["then", arm(node.right as AnyNode)]], out);
    }
    if (node.type === "SwitchStatement") {
      walk(node.discriminant as AnyNode, out);
      const arms = (node.cases as AnyNode[]).map((c): [string, OutlineStep[]] => {
        const steps: OutlineStep[] = [];
        for (const s of c.consequent as AnyNode[]) walk(s, steps);
        return [c.test ? text(c.test as AnyNode) : "default", steps];
      });
      return structural("choice", node, text(node.discriminant as AnyNode), arms, out);
    }
    if (node.type === "TryStatement") {
      walk(node.block as AnyNode, out);
      structural("choice", node.handler as AnyNode ?? node, "catch", [["on error", arm((node.handler as AnyNode | null)?.body as AnyNode | undefined)]], out);
      if (node.finalizer) walk(node.finalizer as AnyNode, out);
      return;
    }
    if (LOOPS.has(node.type)) {
      // The head is evaluated once; the test, the body and the update run on every pass.
      const head = (node.test ?? node.right) as AnyNode | null | undefined;
      const after = node.type === "DoWhileStatement";
      for (const part of [node.init, node.right] as (AnyNode | null | undefined)[]) if (part) walk(part, out);
      const steps: OutlineStep[] = [];
      for (const part of [after ? null : node.test, node.body, node.update, after ? node.test : null] as (AnyNode | null | undefined)[]) if (part) walk(part, steps);
      return structural("loop", node, head ? text(head) : "", [["each pass", steps]], out);
    }
    for (const child of children(node)) walk(child, out);
  }

  const steps: OutlineStep[] = [];
  walk(ast, steps);
  return steps;
}
