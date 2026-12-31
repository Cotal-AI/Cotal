import {
  COVERAGE_COMBINATION_LIMIT, canonicalJson, freshCoverageValue, issuedPermitsSubject, mergeCovered,
  type ClusterCommand, type CoverageCombination, type CoverageParam, type IssuedAuthorityRef,
  type IssuedSubjectPermission, type RegistryCommand, type RegistryForm,
} from "@cotal-ai/core";
import { ServiceRequestForm, serviceForms } from "./resolve-subjects.js";

type DeclaredInstance = { instanceId: string; commands: ClusterCommand[] };
type ProjectionPermissions = readonly [IssuedSubjectPermission, IssuedSubjectPermission?];

function projectForm(
  request: ServiceRequestForm, [ceiling, current]: ProjectionPermissions, declaring: readonly string[],
): { form?: RegistryForm; reached: string[] } | undefined {
  const { form, params, tokens } = request;
  const left = request.allows(ceiling);
  const right = current === undefined ? [[]] : request.allows(current);
  if (!left.length || !right.length) return undefined;
  const deny = [...ceiling.deny, ...(current?.deny ?? [])];
  const patterns = [...left, ...right, ...request.matching(deny)];
  const classes = [...params].map(([at, param]) => {
    const p = param as CoverageParam; // This form pins the command.
    const named = new Set(patterns.flatMap((pattern) => pattern[at] ?? []));
    if (p === "instanceId") for (const id of declaring) named.add(id);
    return { at, p, literals: [...named].sort(), fresh: freshCoverageValue(p, named) };
  });
  if (classes.reduce((n, c) => n * (c.literals.length + 1), 1) > COVERAGE_COMBINATION_LIMIT) {
    const fresh = new Map(classes.map(({ at, fresh }) => [at, fresh]));
    const permits = (fixed: ReadonlyMap<number, string>) =>
      request.permitsTogether(left, right, deny, fresh, fixed);
    const instanceAt = classes.find(({ p }) => p === "instanceId")?.at;
    const reached = instanceAt === undefined
      ? (permits(new Map()) ? [...declaring] : [])
      : declaring.filter((id) => permits(new Map([[instanceAt, id]])));
    return reached.length ? { reached } : undefined;
  }

  const candidates: CoverageCombination[] = [];
  function walk(index: number, combo: CoverageCombination): void {
    const next = classes[index];
    if (next === undefined) {
      const concrete = tokens.join(".");
      if (issuedPermitsSubject(ceiling, concrete) && (current === undefined || issuedPermitsSubject(current, concrete))) candidates.push(combo);
      return;
    }
    const { at, p, literals, fresh } = next;
    for (const value of p === "instanceId" ? declaring : [...literals, null]) {
      tokens[at] = value ?? fresh;
      walk(index + 1, { ...combo, [p]: value });
    }
  }
  walk(0, {});
  if (!candidates.length) return undefined;
  const reached = form.route === "inst" ? [...new Set(candidates.map((c) => c.instanceId!))] : [...declaring];
  const covered = mergeCovered(candidates, classes);
  const literals = Object.fromEntries(classes.map(({ p, literals }) => [p,
    literals.filter((value) => covered.some((c) => c[p] === null || c[p] === value)),
  ]));
  return { reached, form: { rail: form.rail, ...(form.route ? { route: form.route } : {}),
    ...(form.mode ? { mode: form.mode } : {}), literals, covered } };
}

export function projectVisible(
  ref: IssuedAuthorityRef, endpoint: string, permissions: ProjectionPermissions,
  instances: readonly DeclaredInstance[], describe = false,
) {
  const groups = new Map<string, { command: ClusterCommand; declaring: string[] }>();
  for (const { instanceId, commands } of instances) {
    for (const command of commands) {
      if (command.authorities !== undefined) continue;
      const key = canonicalJson([command.name, command.class, command.targeted, [...(command.modes ?? [])].sort()]);
      const group = groups.get(key);
      if (group) group.declaring.push(instanceId);
      else groups.set(key, { command, declaring: [instanceId] });
    }
  }
  const projected: (RegistryCommand & { instances: string[] })[] = [];
  const unprojected = new Set<string>();
  const coveredInstances = new Set<string>(describe ? describeCoverage(ref, endpoint, permissions, instances) : []);
  for (const [, { command, declaring }] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const forms: RegistryForm[] = [];
    const reached = new Set<string>();
    for (const form of serviceForms(ref, endpoint, command)) {
      const part = projectForm(new ServiceRequestForm(form, command.name), permissions, declaring);
      if (!part) continue;
      if (part.form !== undefined) forms.push(part.form);
      else unprojected.add(command.name);
      for (const id of part.reached) {
        reached.add(id);
        coveredInstances.add(id);
      }
    }
    if (forms.length) projected.push({ name: command.name, class: command.class, forms, instances: [...reached].sort() });
  }
  const instanceCount = describe ? coveredInstances.size : instances.length;
  const commands = projected.filter(({ name }) => !unprojected.has(name)).map(({ instances, ...command }) =>
    instances.length === instanceCount ? command : { ...command, instances });
  return { coveredInstances, projection: { commands, ...(unprojected.size ? { unprojected: [...unprojected].sort() } : {}) } };
}

function describeCoverage(ref: IssuedAuthorityRef, endpoint: string, permissions: ProjectionPermissions,
  instances: readonly DeclaredInstance[]): string[] {
  const declaring = instances.map(({ instanceId }) => instanceId);
  return serviceForms(ref, endpoint, { name: "describe", class: "ephemeral", targeted: false }).flatMap((form) =>
    projectForm(new ServiceRequestForm(form, "describe"), permissions, declaring)?.reached ?? []);
}
