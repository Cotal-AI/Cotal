/** What this connector uses of `semver`, which ships no types. The import is bundled into `dist`. */
declare module "semver" {
  const semver: {
    validRange(range: string): string | null;
    satisfies(version: string, range: string, opts: { includePrerelease: boolean }): boolean;
  };
  export default semver;
}
