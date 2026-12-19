import {
  assertCommandToken, EP_AUTHZ_MODES, freshCoverageValue, requestCoverageForms, subjectMatches,
  validCoverageParam, type CoverageCommand, type CoverageParam, type IssuedAuthorityRef, type IssuedSubjectPermission, type RequestCoverageForm,
} from "@cotal-ai/core";

type Param = CoverageParam | "command";
type Pattern = readonly (string | undefined)[];

function valid(param: Param, token: string): boolean {
  if (param !== "command") return validCoverageParam(param, token);
  try {
    assertCommandToken(token);
    return token !== "describe";
  } catch {
    return false;
  }
}

function freshCommand(avoid: ReadonlySet<string>): string {
  for (let i = 0; ; i++) {
    const name = `zcov-${i}`;
    if (!avoid.has(name)) return name;
  }
}

/** One request form with every fixed token pinned to the caller, including the issued generation.
 * Patterns are clipped to that form: `undefined` means an unconstrained token at that position. */
export class ServiceRequestForm {
  readonly tokens: string[];
  readonly params: ReadonlyMap<number, Param>;
  readonly commandAt: number;

  constructor(readonly form: RequestCoverageForm, exampleCommand: string, anyCommand = false) {
    const values = {} as Record<CoverageParam, string>;
    for (const p of form.params) values[p] = freshCoverageValue(p, new Set(Object.values(values)));
    this.tokens = form.build(values).split(".");
    this.commandAt = form.commandAt;
    if (this.tokens[form.commandAt] !== exampleCommand) throw new Error("request command position disagrees with the builder");
    const params = new Map<number, Param>();
    for (const p of form.params) {
      const at = this.tokens.indexOf(values[p]);
      if (at === -1 || at !== this.tokens.lastIndexOf(values[p])) throw new Error(`ambiguous request parameter ${p}`);
      params.set(at, p);
    }
    if (anyCommand) params.set(this.commandAt, "command");
    this.params = params;
  }

  matching(patterns: readonly string[]): Pattern[] {
    const matches: Pattern[] = [];
    for (const pattern of patterns) {
      const parts = pattern.split(".");
      const tail = parts.at(-1) === ">";
      if (tail ? parts.length > this.tokens.length : parts.length !== this.tokens.length) continue;
      const literals = parts.map((p) => p === "*" || p === ">" ? undefined : p);
      if (literals.every((p, i) => {
        const param = this.params.get(i);
        return p === undefined || (param === undefined ? p === this.tokens[i] : valid(param, p));
      })) matches.push(literals);
    }
    return matches;
  }

  allows(permission: IssuedSubjectPermission): Pattern[] {
    if (permission.allow.mode === "all") return [[]];
    if (permission.allow.mode === "none") return [];
    return this.matching(permission.allow.patterns);
  }

  /** One witness per compatible allow pair suffices: a fresh token only matches wildcard denies. */
  permitsTogether(left: Pattern[], right: Pattern[], deny: string[], fresh: ReadonlyMap<number, string>,
    fixed: ReadonlyMap<number, string>, wildcardCommand = false): boolean {
    for (const a of left) for (const b of right) {
      if (wildcardCommand && (a[this.commandAt] !== undefined || b[this.commandAt] !== undefined)) continue;
      const tokens = [...this.tokens];
      let compatible = true;
      for (const [at] of this.params) {
        const required = fixed.get(at) ?? a[at] ?? b[at];
        if ((a[at] !== undefined && a[at] !== required) || (b[at] !== undefined && b[at] !== required)) {
          compatible = false;
          break;
        }
        tokens[at] = required ?? fresh.get(at)!;
      }
      if (!compatible) continue;
      const subject = tokens.join(".");
      if (!deny.some((pattern) => subjectMatches(pattern, subject))) return true;
    }
    return false;
  }
}

export function serviceForms(ref: IssuedAuthorityRef, endpoint: string, command: CoverageCommand): RequestCoverageForm[] {
  const forms = requestCoverageForms(ref.space, endpoint, command, ref, ref.generation);
  return forms.filter(({ rail }) => (rail === "epj") === (command.class === "journal"));
}

function anyServiceForm(ref: IssuedAuthorityRef, endpoint: string): ServiceRequestForm[] {
  const command = { name: "zcov", class: "journal", modes: EP_AUTHZ_MODES } as const;
  return [false, true].flatMap((targeted) =>
    requestCoverageForms(ref.space, endpoint, { ...command, targeted }, ref, ref.generation)
      .map((form) => new ServiceRequestForm(form, command.name, true)));
}

type SubjectIntersection = {
  literalNames: Set<string>;
  permits(command?: string): boolean;
  permitsWildcard(excluding: ReadonlySet<string>): boolean;
};

type RequestPermissions = readonly [IssuedSubjectPermission, IssuedSubjectPermission?];

function intersect(form: ServiceRequestForm, [ceiling, current]: RequestPermissions): SubjectIntersection {
  const left = form.allows(ceiling);
  const right = current === undefined ? [[]] : form.allows(current);
  const deny = [...ceiling.deny, ...(current?.deny ?? [])];
  const relevant = [...left, ...right, ...form.matching(deny)];
  const literalNames = new Set([...left, ...right].flatMap((pattern) => {
    const name = pattern[form.commandAt];
    return name === undefined ? [] : [name];
  }));
  const fresh = new Map([...form.params].map(([at, param]) => {
    const named = new Set(relevant.flatMap((pattern) => pattern[at] ?? []));
    return [at, param === "command" ? freshCommand(named) : freshCoverageValue(param, named)];
  }));
  function permits(command?: string, wildcard = false): boolean {
    return form.permitsTogether(left, right, deny, fresh, new Map(command === undefined ? [] : [[form.commandAt, command]]), wildcard);
  }
  return { literalNames, permits, permitsWildcard: (excluding) =>
    permits(freshCommand(new Set([...excluding, ...relevant.flatMap((p) => p[form.commandAt] ?? [])])), true) };
}

export function resolveSubjects(ref: IssuedAuthorityRef, endpoint: string, permissions: RequestPermissions) {
  const intersections = anyServiceForm(ref, endpoint).map(request => ({ route: request.form.route, ...intersect(request, permissions) }));
  const literalNames = new Set(intersections.flatMap((form) => [...form.literalNames]));
  const permits = (command?: string) => intersections.some((form) => form.permits(command));
  return { literalNames, permits, hasWildcard: () => intersections.some((form) => form.permitsWildcard(literalNames)),
    permitsClass: (name: string) => intersections.some((form) => form.route === "one" && form.permits(name)) };
}
