/** Guard CLI launches in the daemon smoke suites and shared fixtures migrated to smoke-kit. */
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

function inspect(file, path) {
  const topDefault = file.statements.find(statement => /^Object\.assign\(process\.env, (?:smokeTelemetryOff|\{[\s\S]*?\.\.\.smokeTelemetryOff\b)/.test(statement.getText(file)));
  function visit(node) {
    if (ts.isCallExpression(node) && spawnNames.has(nameOf(node.expression)) && node.arguments.slice(0, 2).some(arg => launchNamesCli(file, arg))) {
      const optionsArg = node.arguments[2];
      const opts = optionsArg && ts.isIdentifier(optionsArg) ? binding(file, optionsArg, optionsArg.text) : optionsArg;
      const property = opts && ts.isObjectLiteralExpression(opts) ? opts.properties.find(item => item.name && nameOf(item.name) === "env") : undefined;
      const env = property && ts.isPropertyAssignment(property) ? property.initializer : property && ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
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
if (failures.length) console.error(`Audited daemon smoke telemetry: ${failures.length} violations across ${checked} recognized CLI launches and the service environment checks:\n${failures.join("\n")}`);
else console.log(`Daemon smoke telemetry: ${checked} recognized CLI launches checked across ${files.length} audited files.`);
if (failures.length) process.exitCode = 1;
