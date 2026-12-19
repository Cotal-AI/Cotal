import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function repository(commits) {
  const dir = mkdtempSync(join(tmpdir(), "package-records-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  git(["init", "-q"]);
  const shas = commits.map((files, index) => {
    git(["rm", "-rq", "--ignore-unmatch", "."]);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), typeof content === "string" ? content : JSON.stringify(content));
    }
    git(["add", "-A"]);
    git(["commit", "-q", "--allow-empty", "-m", `c${index}`]);
    return git(["rev-parse", "HEAD"]).trim();
  });
  return { dir, git, shas };
}

const workspaceFile = "packages:\n  - 'packages/*'\n  - 'implementations/*'\n  - bin\n";
export const tree = (fixed, packages) => ({
  ".changeset/config.json": { fixed: [fixed] },
  "pnpm-workspace.yaml": workspaceFile,
  "package.json": { name: "root", private: true, version: "0.0.0" },
  ...Object.fromEntries(Object.entries(packages).map(([path, manifest]) => [`${path}/package.json`, manifest])),
});
