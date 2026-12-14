/**
 * Guard CLI launches in the smoke suites against sending telemetry.
 *
 * The daemon suites and fixtures listed below are audited launch by launch: each one must pass the
 * shared opt-outs. Every other smoke file is checked by shape. Importing `@cotal-ai/smoke-kit` sets
 * DO_NOT_TRACK in the suite's own environment, so a launch that inherits or copies `process.env` is
 * covered. A file is flagged when that cannot reach a launch: it launches the CLI without importing
 * smoke-kit, or it gives a launch an environment built from named keys alone. An opt-out named
 * elsewhere in the file does not count, because it covers only the launch that names it, and a
 * launch that copies the runner's environment sends telemetry from any run outside CI.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

const root = resolve(process.argv[2] ?? process.cwd());
const files = [
  "_fixture-daemon-disk-full.mjs",
  "_fixture-seat.mjs",
  "_fixture-space.mjs",
  "daemon-account-crash.smoke.ts",
  "daemon-cloud-repair-real.smoke.ts",
  "daemon-connect.smoke.ts",
  "daemon-damaged-linux-update-record.smoke.ts",
  "daemon-desktop-agent-apps.smoke.ts",
  "daemon-desktop-install.smoke.ts",
  "daemon-desktop-lost.smoke.ts",
  "daemon-desktop.smoke.ts",
  "daemon-endpoint.smoke.ts",
  "daemon-entry-modules.smoke.ts",
  "daemon-hidden-application-cli.smoke.ts",
  "daemon-idp-timeout.smoke.ts",
  "daemon-install-entry.smoke.ts",
  "daemon-install-native.smoke.ts",
  "daemon-install-real.smoke.mjs",
  "daemon-installed-systemd.smoke.ts",
  "daemon-login-signals.smoke.ts",
  "daemon-login.smoke.ts",
  "daemon-logout-guards.smoke.ts",
  "daemon-name.smoke.ts",
  "daemon-owned-uninstall.smoke.ts",
  "daemon-ownership-responsive.smoke.ts",
  "daemon-paused-update.smoke.ts",
  "daemon-post-setup-harnesses.smoke.ts",
  "daemon-register.smoke.ts",
  "daemon-service-connect.smoke.ts",
  "daemon-service-manage.smoke.ts",
  "daemon-setup-path-report.smoke.ts",
  "daemon-startup-context.smoke.ts",
  "daemon-stop.smoke.ts",
  "daemon-transport.smoke.ts",
  "daemon-update-startup.smoke.ts",
  "fixtures/daemon-update-connections.ts",
];
const spawnNames = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]);
const cliPath = /(?:\bcotal\.(?:[cm]?js|ts)\b|["']cotal(?:\.cmd)?["'])/;
const failures = [];
let checked = 0;

function nameOf(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
}

function binding(file, node, wanted) {
  for (let scope = node; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of [...scope.statements].reverse()) {
      if (statement.getStart(file) >= node.getStart(file)) continue;
      if (ts.isVariableStatement(statement)) {
        const declaration = statement.declarationList.declarations.find(item => nameOf(item.name) === wanted);
        if (declaration?.initializer) return declaration.initializer;
      }
      if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) {
        const { expression, arguments: args } = statement.expression;
        if (expression.getText(file) === "Object.assign" && args[0] && nameOf(args[0]) === wanted && args[1] && ts.isObjectLiteralExpression(args[1]) && hasSafeEnv(file, args[1], false)) return args[1];
      }
    }
  }
}

function launchNamesCli(file, node, depth = 0) {
  if (!node || depth > 3) return false;
  if (cliPath.test(node.getText(file))) return true;
  if (ts.isIdentifier(node)) return launchNamesCli(file, binding(file, node, node.text), depth + 1);
  if (ts.isArrayLiteralExpression(node)) return node.elements.some(item => launchNamesCli(file, item, depth + 1));
  return false;
}

function hasSafeEnv(file, node, suiteDefault, depth = 0) {
  if (!node || depth > 4) return suiteDefault;
  if (ts.isCallExpression(node) && nameOf(node.expression) === "smokeTelemetryEnv") return true;
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const fn = file.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === node.expression.text);
    const result = fn?.body?.statements.find(ts.isReturnStatement);
    if (result?.expression) return hasSafeEnv(file, result.expression, false, depth + 1);
  }
  if (ts.isIdentifier(node)) return hasSafeEnv(file, binding(file, node, node.text), suiteDefault, depth + 1);
  if (ts.isObjectLiteralExpression(node)) {
    let safe = false;
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) {
        safe = nameOf(prop.expression) === "smokeTelemetryOff" || hasSafeEnv(file, prop.expression, suiteDefault, depth + 1);
      } else if (prop.name && ["DO_NOT_TRACK", "COTAL_TELEMETRY"].includes(nameOf(prop.name))) safe = false;
    }
    return safe;
  }
  return suiteDefault && node.getText(file) === "process.env";
}

/** The `env` a launch passes, including one inside an options object it spreads. */
function envOf(file, optionsArg, depth = 0) {
  if (!optionsArg || depth > 3) return undefined;
  const opts = ts.isIdentifier(optionsArg) ? binding(file, optionsArg, optionsArg.text) : optionsArg;
  if (!opts || !ts.isObjectLiteralExpression(opts)) return undefined;
  let env;
  for (const item of opts.properties) {
    if (ts.isSpreadAssignment(item)) env = envOf(file, item.expression, depth + 1) ?? env;
    else if (item.name && nameOf(item.name) === "env")
      env = ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) ? item.name : env;
  }
  return env;
}

function inspect(file, path) {
  const topDefault = file.statements.find(statement => /^Object\.assign\(process\.env, (?:smokeTelemetryOff|\{[\s\S]*?\.\.\.smokeTelemetryOff\b)/.test(statement.getText(file)));
  function visit(node) {
    if (ts.isCallExpression(node) && spawnNames.has(nameOf(node.expression)) && node.arguments.slice(0, 2).some(arg => launchNamesCli(file, arg))) {
      const env = envOf(file, node.arguments[2]);
      checked++;
      if (!hasSafeEnv(file, env, Boolean(topDefault && topDefault.pos < node.pos))) failures.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  if (path.endsWith("daemon-installed-systemd.smoke.ts") && !/Object\.entries\(smokeTelemetryEnv\(env\)\)\.filter\([^\n]*DO_NOT_TRACK[^\n]*TELEMETRY/.test(file.text)) {
    failures.push(`${path}: systemd drop-in must take both opt-outs from the shared environment builder`);
  }
  if (path.endsWith("daemon-service-connect.smoke.ts")) {
    if (!file.text.includes("Object.keys({ ...env, ...smokeTelemetryOff }).filter") || !file.text.includes("DBUS_SESSION_BUS_ADDRESS: realUserBus, ...smokeTelemetryOff"))
      failures.push(`${path}: real systemd fixture must pass both shared opt-outs`);
    if (!file.text.includes("...${JSON.stringify(smokeTelemetryOff)} };"))
      failures.push(`${path}: generated systemd fixture must set both shared opt-outs after reading its environment file`);
  }
}

for (const name of files) {
  const path = `bin/smoke/${name}`;
  const source = readFileSync(join(root, path), "utf8");
  if (!cliPath.test(source)) continue;
  inspect(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true), path);
}
/** The kit by name, or its telemetry module by path for a plain-node `.mjs` suite that cannot load the `.ts` entry. */
const kitModule = /^@cotal-ai\/smoke-kit$|(?:^|\/)smoke-kit\/src\/telemetry-env\.mjs$/;

function importsSmokeKit(file) {
  return file.statements.some(statement => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !kitModule.test(statement.moduleSpecifier.text)) return false;
    const clause = statement.importClause;
    if (!clause) return true;
    if (clause.isTypeOnly) return false;
    if (clause.name) return true;
    const bindings = clause.namedBindings;
    if (!bindings) return false;
    return ts.isNamespaceImport(bindings) || bindings.elements.some(element => !element.isTypeOnly);
  });
}

const optOutNames = /\b(?:smokeTelemetryOff|smokeTelemetryEnv|DO_NOT_TRACK|COTAL_TELEMETRY_URL)\b/;

/** An environment written as named keys alone, with no spread, starts from nothing. */
function namedKeysOnly(file, node, depth = 0) {
  if (!node || depth > 3) return false;
  if (ts.isIdentifier(node)) {
    // An env that starts empty and is filled later, by copying process.env into it or by an
    // Object.assign that names an opt-out, is not built from named keys alone.
    const name = node.text.replace(/[$]/g, "\\$");
    if (new RegExp(`Object\\.entries\\(process\\.env\\)[\\s\\S]{0,300}?\\b${name}\\[|Object\\.assign\\(${name},[^;]*${optOutNames.source}`).test(file.text)) return false;
    return namedKeysOnly(file, binding(file, node, node.text), depth + 1);
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node)) return namedKeysOnly(file, node.expression, depth + 1);
  if (!ts.isObjectLiteralExpression(node)) return false;
  return !node.properties.some(ts.isSpreadAssignment) && !optOutNames.test(node.getText(file));
}

/** A string that is itself a CLI path, such as `bin/cotal.ts` or `cotal`, not one that mentions it. */
const pathWord = /(?:^|[\\/])cotal\.(?:cmd|[cm]?js|ts)$|(?:^|[\\/])bin[\\/]cotal$/;
const cliWord = new RegExp(`^cotal(?:\\.cmd)?$|${pathWord.source}`);

/** The launch runs the CLI: its command, or one of the first four arguments, names it. A long
 *  string such as inline Python that mentions `cotal`, or a git pathspec after a subcommand, does not. */
function launchIsCli(file, call) {
  const names = (node, level = 0) => {
    if (!node || level > 3) return false;
    if (ts.isStringLiteralLike(node)) return cliWord.test(node.text);
    if (ts.isIdentifier(node)) return names(binding(file, node, node.text), level + 1);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ["slice", "concat"].includes(node.expression.name.text)) return names(node.expression.expression, level + 1);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      // A path builder such as join(root, "bin", "cotal.ts") or join(dir, "cotal") names the CLI by its
      // literal segments together or by its last one.
      const args = [...(node.arguments ?? [])];
      const last = args.at(-1);
      if (last && ts.isStringLiteralLike(last) && cliWord.test(last.text)) return true;
      if (pathWord.test(args.filter(ts.isStringLiteralLike).map(arg => arg.text).join("/"))) return true;
      return args.some(arg => !ts.isStringLiteralLike(arg) && names(arg, level + 1));
    }
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(item => names(item, level + 1));
    if (ts.isNonNullExpression(node) || ts.isElementAccessExpression(node) || ts.isSpreadElement(node)) return names(node.expression, level);
    if (ts.isTemplateExpression(node)) return cliWord.test(node.templateSpans.at(-1).literal.text);
    if (ts.isPropertyAccessExpression(node)) return cliPath.test(node.getText(file));
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return names(node.expression, level);
    if (ts.isConditionalExpression(node)) return names(node.whenTrue, level) || names(node.whenFalse, level);
    return false;
  };
  const [command, args] = call.arguments;
  if (names(command)) return true;
  const list = args && ts.isIdentifier(args) ? binding(file, args, args.text) : args;
  return Boolean(list && ts.isArrayLiteralExpression(list) && list.elements.slice(0, 4).some(item => names(item)));
}

function inspectShape(file, path) {
  const importsKit = importsSmokeKit(file);
  let launches = 0;
  function visit(node) {
    if (ts.isCallExpression(node) && spawnNames.has(nameOf(node.expression)) && launchIsCli(file, node)) {
      launches++;
      checked++;
      if (namedKeysOnly(file, envOf(file, node.arguments[2])))
        failures.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: the child environment is built from named keys alone; add ...smokeTelemetryOff`);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  if (launches && !importsKit)
    failures.push(`${path}: launches the CLI without importing @cotal-ai/smoke-kit, so nothing sets its telemetry opt-outs`);
}

const audited = new Set(files.map(name => `bin/smoke/${name}`));
const scanned = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\0")
  .filter(path => /(^|\/)smoke\//.test(path) && /\.(?:[cm]?js|[cm]?ts)$/.test(path) && !path.startsWith("packages/smoke-kit/src/") && !audited.has(path));
for (const path of scanned) {
  const source = readFileSync(join(root, path), "utf8");
  if (!cliPath.test(source)) continue;
  inspectShape(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true), path);
}

if (failures.length) console.error(`Smoke telemetry: ${failures.length} violations across ${checked} recognized CLI launches and the service environment checks:\n${failures.join("\n")}`);
else console.log(`Smoke telemetry: ${checked} recognized CLI launches checked across ${files.length} audited files and ${scanned.length} other smoke files.`);
if (failures.length) process.exitCode = 1;
