import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export interface ScrapedRefusalInventory {
  sentences: string[];
  unrendered: string[];
  visitedFunctions: string[];
}

interface ParsedModule {
  file: string;
  shortFile: string;
  sf: ts.SourceFile;
  imports: Map<string, { file: string; exported: string }>;
  functions: Map<string, ts.Node>;
  consts: Map<string, ts.Expression>;
}

const SMOKE_DIR = fileURLToPath(new URL(".", import.meta.url));
const AUTH_SRC = resolve(SMOKE_DIR, "../src");
const CORE_SAGA = resolve(SMOKE_DIR, "../../../packages/core/src/lifecycle-saga.ts");
const CORE_CUSTODY = resolve(SMOKE_DIR, "../../../packages/core/src/native-uid-custody.ts");

const BASE_ENV: ReadonlyArray<readonly [string, string[]]> = [
  ["actor", ["seat"]], ["leaf", ["seat"]], ["owner", ["u_owner"]], ["pOwner", ["u_owner"]], ["pActor", ["cli"]],
  ["space", ["sp"]], ["opts.space", ["sp"]], ["ctx.space", ["sp"]], ["holder", ["u_owner.seat"]],
  ["lifecycleUid", ["uid00000000000000000000001"]], ["args.lifecycleUid", ["uid00000000000000000000001"]],
  ["uid", ["uid00000000000000000000001"]], ["args.exp", ["1700000000"]], ["v", ["bad"]],
  ["res.owner", ["u_other"]], ["res.actor", ["other"]],
  ["credid", ["cred0000000000000000000001"]], ["args.credentialId", ["cred0000000000000000000001"]],
  ["key", ["cred.uid.cid"]], ["snap.rowKey", ["cred.uid.cid"]], ["pin.key", ["gate.uid"]], ["e.key", ["cred.uid.cid"]],
  ["parentKey", ["u_owner.cli"]], ["childKey", ["u_owner.mid"]], ["claims.parent", ["u_owner.cli"]],
  ["instanceId", ["inst0000000000000000000001"]], ["verdict", ["not open"]], ["ttl", ["301"]], ["cap", ["300"]],
  ["claims.notAfter", ["1700000000"]], ["expectedRevision", ["2"]], ["args.opId", ["op000000000000000000000001"]],
  ["opId", ["op000000000000000000000001"]], ["seen", ["1"]], ["pin.revision", ["2"]], ["detail", ["conflict"]],
  ["path", ["/tmp/ledger/u_owner.seat.json"]], ["p", ["/tmp/ledger/u_owner.seat.json"]],
  ["LEDGER_VER", ["1"]], ["LINKED_LEDGER_VER", ["2"]], ["USER_TOKEN_VER", ["1"]], ["entry.operation", ["DEL"]], ["head.operation", ["DEL"]],
  ["reservation.operation", ["DEL"]], ["e.op", ["DEL"]], ["row.state", ["revoked"]], ["row.exp", ["1700000000"]],
  ["row.holderPrincipal", ["u_other.seat"]], ["row.lifecycleUid", ["uid00000000000000000000002"]],
  ["row.owner", ["u_other"]], ["row.actor", ["other"]], ["gate.row.state", ["frozen"]], ["current.row.state", ["open"]],
  ["gate.row.op.kind", ["retirement"]], ["gate.row.op.opId", ["op000000000000000000000002"]],
  ["current.row.op.kind", ["takeover"]], ["current.row.op.opId", ["op000000000000000000000002"]],
  ["current.mapping.lifecycleUid", ["uid00000000000000000000002"]], ["current.mapping.op.opId", ["op000000000000000000000002"]],
  ["cur.mapping.currentCredentialId", ["cred0000000000000000000002"]], ["cur.mapping.state", ["retired"]],
  ["cur.mapping.lifecycleUid", ["uid00000000000000000000002"]], ["head.mapping.state", ["retired"]],
  ["head.mapping.lifecycleUid", ["uid00000000000000000000002"]], ["args.holderPrincipal", ["u_owner.seat"]],
  ["boundPrincipal", ["u_other.seat"]], ["parsed.issuerKeyId", ["ik1"]], ["parsed.id", ["hid1"]],
  ["args.owner", ["u_owner"]], ["args.actor", ["seat"]], ["raw.key", ["epgate.bad"]],
  ["remoteLive.length", ["2"]], ["remoteInstances.length", ["1"]], ["label", ["ordinary reservation"]],
  ["k", ["extra"]], ["a.actor", ["svc_a"]], ["expected", ["svc_b"]],
];
const BASE_ENV_KEYS = new Set(BASE_ENV.map(([k]) => k));

function resolveImportTarget(fromFile: string, spec: string): string | undefined {
  if (spec === "@cotal-ai/core") return CORE_SAGA;
  if (!spec.startsWith(".")) return undefined;
  const candidate = resolve(dirname(fromFile), spec.replace(/\.js$/, ".ts"));
  if (!existsSync(candidate)) return undefined;
  if (candidate.startsWith(AUTH_SRC) || candidate === CORE_SAGA || candidate === CORE_CUSTODY) return candidate;
  return undefined;
}

function loadModule(file: string, cache: Map<string, ParsedModule>): ParsedModule {
  const hit = cache.get(file);
  if (hit) return hit;
  const text = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const shortFile = file.replace(/^.*\/(implementations|packages)\//, "$1/");
  const imports = new Map<string, { file: string; exported: string }>();
  const functions = new Map<string, ts.Node>();
  const consts = new Map<string, ts.Expression>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
      const spec = stmt.moduleSpecifier.text;
      for (const el of stmt.importClause.namedBindings.elements) {
        const exported = (el.propertyName ?? el.name).text;
        let target = resolveImportTarget(file, spec);
        if (spec === "@cotal-ai/core" && (exported === "assertOrdinaryNativeMutation" || exported === "parseNativeUidCustody")) target = CORE_CUSTODY;
        if (target) imports.set(el.name.text, { file: target, exported });
      }
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name) functions.set(stmt.name.text, stmt);
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        if (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) functions.set(d.name.text, d.initializer);
        else consts.set(d.name.text, d.initializer);
      }
    }
  }
  const collectNestedFunctions = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer &&
        (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) && !functions.has(n.name.text))
      functions.set(n.name.text, n.initializer);
    ts.forEachChild(n, collectNestedFunctions);
  };
  collectNestedFunctions(sf);
  const mod: ParsedModule = { file, shortFile, sf, imports, functions, consts };
  cache.set(file, mod);
  return mod;
}

function renderKnownCall(node: ts.CallExpression, sf: ts.SourceFile, env: Map<string, string[]>, unrendered: string[], site: string): string[] | undefined {
  const callee = node.expression.getText(sf);
  if (callee === "String" || callee === "JSON.stringify") {
    const inner = node.arguments[0] ? renderAstExpr(node.arguments[0], sf, env, unrendered, site) : null;
    return inner ?? ["1"];
  }
  if (callee.endsWith(".join")) return ["a, b"];
  if (callee === "rowPath" || callee === "sessionsDir" || callee === "spaceDir") return ["/tmp/ledger/u_owner.seat.json"];
  if (callee === "widenGrantCommand") return ["cotal actor grant cli --allow-publish general"];
  if (callee === "new Date(row.exp).toISOString") return ["2023-11-14T22:13:20.000Z"];
  if (callee === "stageIntentKey" || callee === "gateKey" || callee === "credRowKey" || callee === "headKey") return ["key.sample"];
  if (callee === "invalid" && node.arguments[0]) {
    const inner = renderAstExpr(node.arguments[0], sf, env, unrendered, site);
    return inner ? inner.map((s) => `native UID custody ${s}; reconcile the authority stores`) : [];
  }
  if (/^(?:definitiveLedgerRefusal|ManagerSelectionRefusal)$/.test(callee) && node.arguments[0])
    return renderAstExpr(node.arguments[0], sf, env, unrendered, site) ?? [];
  if (/^(?:EpEnvelopeError|lifecycleBlocked|RequestBodyError)$/.test(callee) && node.arguments[1])
    return renderAstExpr(node.arguments[1], sf, env, unrendered, site) ?? [];
  return undefined;
}

function renderAstExpr(node: ts.Expression, sf: ts.SourceFile, env: Map<string, string[]>, unrendered: string[], site: string): string[] | null {
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node))
    return renderAstExpr(node.expression, sf, env, unrendered, site);
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return [node.text];
  const raw = node.getText(sf);
  if (env.has(raw)) return env.get(raw)!;
  if (/^(?:e|err|error) instanceof Error \? (?:e|err|error)\.message : String\((?:e|err|error)\)$/.test(raw)
      || /^\((?:e|err|error) as Error\)\??\.message(?:\s*\?\?\s*String\((?:e|err|error)\))?$/.test(raw)
      || /^(?:e|err|error)\.message$/.test(raw)) return ["sample-error"];
  if (raw.startsWith("MANAGER_PIN_REMEDY[")) return ["pin one with --manager-instance <id>"];
  if (raw.startsWith("String(")) return ["sample"];
  if (ts.isIdentifier(node)) {
    unrendered.push(`${site}: identifier ${node.text}`);
    return null;
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    unrendered.push(`${site}: property ${raw}`);
    return null;
  }
  if (ts.isTemplateExpression(node)) {
    let acc = [node.head.text];
    for (const span of node.templateSpans) {
      const vals = renderAstExpr(span.expression, sf, env, unrendered, site);
      if (!vals || vals.length === 0) return null;
      acc = acc.flatMap((p) => vals.map((v) => `${p}${v}${span.literal.text}`));
    }
    return acc;
  }
  if (ts.isConditionalExpression(node)) {
    const cond = node.condition.getText(sf);
    if (cond === 'boundary === "spawn"') return renderAstExpr(node.whenFalse, sf, env, unrendered, site);
    if (cond === "shape") return renderAstExpr(node.whenTrue, sf, env, unrendered, site);
    const left = renderAstExpr(node.whenTrue, sf, env, unrendered, site);
    const right = renderAstExpr(node.whenFalse, sf, env, unrendered, site);
    if (!left || !right) return null;
    return [...left, ...right];
  }
  if (ts.isBinaryExpression(node)) {
    if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = renderAstExpr(node.left, sf, env, unrendered, site);
      const right = renderAstExpr(node.right, sf, env, unrendered, site);
      if (!left || !right) return null;
      return left.flatMap((l) => right.map((r) => `${l}${r}`));
    }
    if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      return renderAstExpr(node.left, sf, env, unrendered, site) ?? renderAstExpr(node.right, sf, env, unrendered, site);
  }
  if (ts.isCallExpression(node)) {
    if (node.expression.getText(sf) === "Object.assign" && node.arguments[0])
      return renderAstExpr(node.arguments[0], sf, env, unrendered, site);
    const known = renderKnownCall(node, sf, env, unrendered, site);
    if (known !== undefined) return known.length ? known : null;
  }
  if (ts.isNewExpression(node) && node.arguments?.length) {
    const callee = node.expression.getText(sf);
    const idx = callee === "EpEnvelopeError" || callee === "RequestBodyError" ? 1 : 0;
    if (node.arguments[idx]) return renderAstExpr(node.arguments[idx], sf, env, unrendered, site);
  }
  unrendered.push(`${site}: ${raw}`);
  return null;
}

function isNon401Throw(expr: ts.Expression, sf: ts.SourceFile): boolean {
  if (ts.isCallExpression(expr) && expr.expression.getText(sf) === "Object.assign" && expr.arguments[1]) {
    if (/\bcause\b/.test(expr.arguments[1].getText(sf)) && !/\bledgerDefinitive\b/.test(expr.arguments[1].getText(sf))) return true;
  }
  if (ts.isNewExpression(expr)) {
    const callee = expr.expression.getText(sf);
    if (callee === "ConnectRateLimited" || callee === "RequestBodyError") return true;
    // Local OS filesystem fault (`new Error(..., { cause: e })` without `ledgerDefinitive`) -> HTTP 503.
    if (callee === "Error" && expr.arguments?.[1] && /\bcause\b/.test(expr.arguments[1].getText(sf))) return true;
  }
  return false;
}

function extractSend401Or403(node: ts.CallExpression, sf: ts.SourceFile, env: Map<string, string[]>, unrendered: string[], site: string): string[] {
  const callee = node.expression.getText(sf);
  if (callee === "refuseCapability" && node.arguments[2])
    return renderAstExpr(node.arguments[2], sf, env, unrendered, site) ?? [];
  const statusIdx = callee === "send" ? 1 : callee === "refuseExchange" ? 6 : -1;
  const bodyIdx = callee === "send" ? 2 : callee === "refuseExchange" ? 7 : -1;
  if (statusIdx < 0 || !node.arguments[statusIdx] || !node.arguments[bodyIdx]) return [];
  const st = node.arguments[statusIdx]!.getText(sf);
  if (st !== "401" && st !== "403") return [];
  const body = node.arguments[bodyIdx]!;
  if (body.getText(sf) === "answer.body") return ["HTTP 401"]; // conversation-resume body carries no `error` string
  if (ts.isObjectLiteralExpression(body)) {
    for (const prop of body.properties) {
      if (ts.isPropertyAssignment(prop) && prop.name.getText(sf) === "error") {
        if (ts.isIdentifier(prop.initializer) && prop.initializer.text === "reason" && !env.has("reason")) return [];
        return renderAstExpr(prop.initializer, sf, env, unrendered, site) ?? [];
      }
      if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "error")
        return renderAstExpr(prop.name, sf, env, unrendered, site) ?? [];
    }
  }
  unrendered.push(`${site}: unhandled ${callee} ${st} body ${body.getText(sf)}`);
  return [];
}

/** Scrape every throw and every HTTP 401/403 send reachable from the managed `/exchange` handler,
 *  transitively following helper calls and imports across auth and lifecycle modules. */
export function scrapeManagedExchangeRefusals(): ScrapedRefusalInventory {
  const cache = new Map<string, ParsedModule>();
  const sentences = new Set<string>();
  const unrendered: string[] = [];
  const visited = new Set<string>();
  const queue: Array<{ file: string; fn: string }> = [
    { file: join(AUTH_SRC, "service-exchange-routes.ts"), fn: "handleExchange" },
    { file: join(AUTH_SRC, "service-exchange-routes.ts"), fn: "selectExchangeManagerInstance" },
    { file: join(AUTH_SRC, "service-exchange-routes.ts"), fn: "sendExchangeError" },
    { file: join(AUTH_SRC, "service-http.ts"), fn: "refuseCapability" },
    { file: join(AUTH_SRC, "root-credential.ts"), fn: "ensureRootCredential" },
  ];

  // Also seed `service.ts` inner closures (`selectManagerInstance`, `refuseIfFenced`) and `issuer.ts` `issue`.
  const enqueueInnerFunctions = (file: string, names: ReadonlySet<string>) => {
    const mod = loadModule(file, cache);
    const find = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && names.has(n.name.text) && n.initializer)
        mod.functions.set(n.name.text, n.initializer);
      if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && names.has(n.name.text))
        mod.functions.set(n.name.text, propFn(n.initializer));
      if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) && names.has(n.name.text))
        mod.functions.set(n.name.text, n);
      ts.forEachChild(n, find);
    };
    const propFn = (e: ts.Expression): ts.Node => e;
    find(mod.sf);
    for (const fn of names) if (mod.functions.has(fn)) queue.push({ file, fn });
  };
  enqueueInnerFunctions(join(AUTH_SRC, "service.ts"), new Set(["selectManagerInstance", "refuseIfFenced"]));
  enqueueInnerFunctions(join(AUTH_SRC, "issuer.ts"), new Set(["issue"]));

  while (queue.length > 0) {
    const { file, fn } = queue.shift()!;
    const mod = loadModule(file, cache);
    const id = `${mod.shortFile}#${fn}`;
    if (visited.has(id)) continue;
    const fnNode = mod.functions.get(fn);
    if (!fnNode) continue;
    visited.add(id);
    const env = new Map<string, string[]>(BASE_ENV);
    for (const [k, expr] of mod.consts) {
      if (ts.isStringLiteralLike(expr)) env.set(k, [expr.text]);
    }
    walkFunction(mod, fn, fnNode, env, cache, queue, sentences, unrendered);
  }
  return { sentences: [...sentences].sort(), unrendered, visitedFunctions: [...visited].sort() };
}

function walkFunction(
  mod: ParsedModule,
  fnName: string,
  root: ts.Node,
  env: Map<string, string[]>,
  cache: Map<string, ParsedModule>,
  queue: Array<{ file: string; fn: string }>,
  sentences: Set<string>,
  unrendered: string[],
): void {
  const { sf, shortFile } = mod;
  const walk = (n: ts.Node, localEnv: Map<string, string[]>, catchVars: ReadonlySet<string>, maskedByDenyCatch: boolean, humanArm: boolean) => {
    if (humanArm) return;
    // Scope local `const`/`let` bindings to their enclosing block/arrow so an inner helper's
    // `const reason = ...` never pollutes a sibling or outer block's `reason` binding.
    if ((ts.isBlock(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n !== root) {
      const blockEnv = new Map(localEnv);
      if (fnName === "handleExchange" && ts.isBlock(n)) {
        let reachedHumanOnlyTail = false;
        for (const st of n.statements) {
          if (ts.isIfStatement(st) && st.expression.getText(sf).startsWith('typeof idpToken !== "string"'))
            reachedHumanOnlyTail = true;
          walk(st, blockEnv, catchVars, maskedByDenyCatch, reachedHumanOnlyTail);
        }
        return;
      }
      ts.forEachChild(n, (c) => walk(c, blockEnv, catchVars, maskedByDenyCatch, false));
      return;
    }
    if (fnName === "handleExchange" && ts.isBlock(n)) {
      let reachedHumanOnlyTail = false;
      for (const st of n.statements) {
        if (ts.isIfStatement(st) && st.expression.getText(sf).startsWith('typeof idpToken !== "string"'))
          reachedHumanOnlyTail = true;
        walk(st, localEnv, catchVars, maskedByDenyCatch, reachedHumanOnlyTail);
      }
      return;
    }
    // In `selectManagerInstance`, `caller === "human"` is unreachable on the `"agent"` caller arm.
    if (fnName === "selectManagerInstance" && ts.isIfStatement(n) && n.expression.getText(sf).startsWith('caller === "human"'))
      return;
    // In `ledgerAuthorizeAgentExchange`, the pre-secret `try { ... } catch` catches all errors and throws `deny()`.
    if (fnName === "ledgerAuthorizeAgentExchange" && ts.isTryStatement(n)) {
      walk(n.tryBlock, localEnv, catchVars, true, false);
      if (n.catchClause) walk(n.catchClause, localEnv, catchVars, false, false);
      return;
    }
    if (ts.isCatchClause(n)) {
      const nextCatch = new Set(catchVars);
      if (n.variableDeclaration && ts.isIdentifier(n.variableDeclaration.name))
        nextCatch.add(n.variableDeclaration.name.text);
      walk(n.block, new Map(localEnv), nextCatch, maskedByDenyCatch, false);
      return;
    }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && !BASE_ENV_KEYS.has(n.name.text)) {
      const site = `${shortFile}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
      if (ts.isArrowFunction(n.initializer) && n.initializer.body && !ts.isBlock(n.initializer.body)) {
        const tmp: string[] = [];
        const vals = renderAstExpr(n.initializer.body, sf, localEnv, tmp, site);
        if (vals) localEnv.set(n.name.text, vals);
      } else if (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) {
        walk(n.initializer.body, new Map(localEnv), catchVars, maskedByDenyCatch, false);
      } else {
        const initText = n.initializer.getText(sf);
        if (!/^(?:e|err|error) instanceof Error/.test(initText)) {
          const tmp: string[] = [];
          const vals = renderAstExpr(n.initializer, sf, localEnv, tmp, site);
          if (vals) localEnv.set(n.name.text, vals);
        }
      }
    }
    if (ts.isCallExpression(n)) {
      const site = `${shortFile}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
      for (const s of extractSend401Or403(n, sf, localEnv, unrendered, site)) sentences.add(s);
      if (ts.isIdentifier(n.expression)) {
        const callee = n.expression.text;
        if (callee === "invalid" && fnName !== "invalid" && n.arguments[0] && !maskedByDenyCatch) {
          const vals = renderKnownCall(n, sf, localEnv, unrendered, site) ?? [];
          for (const s of vals) sentences.add(s);
        } else if (!maskedByDenyCatch) {
          if (mod.functions.has(callee) && callee !== "invalid") queue.push({ file: mod.file, fn: callee });
          const imp = mod.imports.get(callee);
          if (imp && imp.exported !== "invalid") queue.push({ file: imp.file, fn: imp.exported });
        }
      }
    }
    if (ts.isThrowStatement(n) && n.expression && !maskedByDenyCatch) {
      const expr = n.expression;
      const exprText = expr.getText(sf);
      const isBareRethrow = (ts.isIdentifier(expr) && catchVars.has(expr.text))
        || /^definitiveLedgerRefusal\((?:e|err|error)(?: instanceof Error \? (?:e|err|error)\.message : String\((?:e|err|error)\)|\.message)\)$/.test(exprText);
      if (!isBareRethrow && !isNon401Throw(expr, sf)) {
        const site = `${shortFile}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
        const samples = exprText === "deny()" ? (localEnv.get("deny") ?? null) : renderAstExpr(expr, sf, localEnv, unrendered, site);
        if (samples) for (const s of samples) sentences.add(s);
      }
    }
    ts.forEachChild(n, (c) => walk(c, localEnv, catchVars, maskedByDenyCatch, false));
  };
  walk(root, env, new Set(), false, false);
}
