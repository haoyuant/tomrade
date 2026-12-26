import fs from "node:fs";
import path from "node:path";
import type { Git } from "@tomradex/git";

/**
 * Whether git run in `dir`, which the checkout lists as holding `branch`, works on that repository with that branch.
 * A worktree that lost its `.git` is still listed, and git run there takes the repository around it, if there is one,
 * for the one meant. git is asked rather than the `.git` looked for: a submodule's or a `core.worktree` repository's
 * own folder is listed without one.
 */
export async function holdsBranch(git: Git, checkout: string, dir: string, branch: string): Promise<boolean> {
  const store = async (cwd: string) => {
    const said = await git(["rev-parse", "--git-common-dir"], { cwd, ok: true });
    return said.code === 0 ? fs.realpathSync.native(path.resolve(cwd, said.stdout.trim())) : null;
  };
  const [head, there, ours] = await Promise.all([git(["symbolic-ref", "-q", "HEAD"], { cwd: dir, ok: true }), store(dir), store(checkout)]);
  return head.stdout.trim() === `refs/heads/${branch}` && there !== null && there === ours;
}

/**
 * Whether the folder of a worktree Tomrade made is still one to git, whatever branch it is on: without a usable `.git`,
 * git fails there or finds itself deep inside the repository around it. Not for a folder within a bare repository or a
 * `.git`, where git has no working tree to be deep inside of.
 */
export async function isWorktreeRoot(git: Git, dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  const said = await git(["rev-parse", "--show-prefix"], { cwd: dir, ok: true });
  return said.code === 0 && !said.stdout.trim();
}
