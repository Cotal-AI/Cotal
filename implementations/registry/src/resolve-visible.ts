import {
  COVERAGE_COMBINATION_LIMIT, canonicalJson, freshCoverageValue, issuedPermitsSubject, mergeCovered,
  type ClusterCommand, type CoverageCombination, type CoverageParam, type IssuedAuthorityRef,
  type IssuedSubjectPermission, type RegistryCommand, type RegistryForm,
} from "@cotal-ai/core";
import { ServiceRequestForm, serviceForms } from "./resolve-subjects.js";

type DeclaredInstance = { instanceId: string; commands: ClusterCommand[] };

function projectForm(
  request: ServiceRequestForm, permissions: readonly IssuedSubjectPermission[], declaring: readonly string[],
): { form: RegistryForm; reached: string[] } | undefined {
  const { form, params, tokens } = request;
  const allows = permissions.map((permission) => request.allows(permission));
  if (allows.some((patterns) => patterns.length === 0)) return undefined;
  const patterns = [...allows.flat(), ...request.matching(permissions.flatMap((permission) => permission.deny))];
  const classes = [...params].map(([at, param]) => {
    const p = param as CoverageParam; // This form pins the command.
    const named = new Set(patterns.flatMap((pattern) => pattern[at] ?? []));
    if (p === "instanceId") for (const id of declaring) named.add(id);
    return { at, p, literals: [...named].sort(), fresh: freshCoverageValue(p, named) };
  });
  // The bounded projection does not yet produce `unprojected` entries.
  if (classes.reduce((n, c) => n * (c.literals.length + 1), 1) > COVERAGE_COMBINATION_LIMIT)
    throw new Error("resolve projection exceeds the supported combination limit");

  const candidates: CoverageCombination[] = [];
  function walk(index: number, combo: CoverageCombination): void {
    const next = classes[index];
    if (next === undefined) {
      const concrete = tokens.join(".");
      if (permissions.every((permission) => issuedPermitsSubject(permission, concrete))) candidates.push(combo);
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

export function visibleCommands(
  ref: IssuedAuthorityRef, endpoint: string, permissions: readonly IssuedSubjectPermission[], instances: readonly DeclaredInstance[],
): RegistryCommand[] {
  const groups = new Map<string, { command: ClusterCommand; declaring: string[] }>();
  for (const { instanceId, commands } of instances) for (const command of commands) {
    if (command.authorities !== undefined) continue;
    const key = canonicalJson([command.name, command.class, command.targeted, [...(command.modes ?? [])].sort()]);
    const group = groups.get(key);
    if (group) group.declaring.push(instanceId);
    else groups.set(key, { command, declaring: [instanceId] });
  }
  const projected: RegistryCommand[] = [];
  for (const [, { command, declaring }] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const forms: RegistryForm[] = [];
    const reached = new Set<string>();
    for (const form of serviceForms(ref, endpoint, command)) {
      const part = projectForm(new ServiceRequestForm(form, command.name), permissions, declaring);
      if (!part) continue;
      forms.push(part.form);
      for (const id of part.reached) reached.add(id);
    }
    if (forms.length) projected.push({ name: command.name, class: command.class, forms,
      ...(reached.size === instances.length ? {} : { instances: [...reached].sort() }),
    });
  }
  return projected;
}
