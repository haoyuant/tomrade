import { execFile } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { cleanRemote } from "./remotes.js";
import { declaredIn, heldBack, hold, looseButHeld, noted, settleHeld, type Held } from "./held.js";
import { LITTER, WHOLE, land, planLanding, refuseUnderWay, type Landing, type Settling } from "./landing.js";
export { GitTooOldError, InTheWayError, UnderWayError, UnreadableNameError, underWayIn, type Landing } from "./landing.js";
export type { Held, HeldEntry } from "./held.js";

export interface ExecGitOptions {
  cwd?: string;
  /** Laid over the process's environment and GIT_ENV. */
  env?: Record<string, string>;
  maxBuffer?: number;
  timeout?: number;
  stdin?: string;
  /** Each piece of stderr as it arrives, for a transfer's `--progress`; it is still collected as well. */
  onStderr?: (text: string) => void;
}

/**
 * Git for Windows keeps to the old 260-character path limit unless told otherwise, and a store's pack under a person's
 * data folder can run past it ("cannot write promisor file …: Filename too long").
 */
const PLATFORM_CONFIG = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];

/**
 * For a transfer of a repository of Tomrade's own: the person's settings, and even a `.gitmodules` somebody pushed, can
 * have git go on to the submodules, and only the option stands over both. In a person's repository their settings hold.
 */
export const NO_SUBMODULES = "--recurse-submodules=no";

/**
 * One git command, never prompting. A failure rejects with execFile's error
 * carrying `stdout` and `stderr`; `encoding: "buffer"` keeps the output as bytes.
 */
export function execGit(binary: string, args: string[], opts: ExecGitOptions & { encoding: "buffer" }): Promise<{ stdout: Buffer; stderr: Buffer }>;
export function execGit(binary: string, args: string[], opts?: ExecGitOptions & { encoding?: "utf8" }): Promise<{ stdout: string; stderr: string }>;
export function execGit(binary: string, args: string[], opts: ExecGitOptions & { encoding?: "buffer" | "utf8" } = {}): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const { env, stdin, onStderr, encoding = "utf8", ...rest } = opts;
  return new Promise((resolve, reject) => {
    const child = execFile(binary, [...PLATFORM_CONFIG, ...args], { ...rest, encoding, env: { ...process.env, ...GIT_ENV, ...env } }, (error, stdout, stderr) => {
      if (error) {
        Object.assign(error, { stdout, stderr });
        reject(error);
      } else resolve({ stdout, stderr });
    });
    if (onStderr) child.stderr?.on("data", (chunk: string | Buffer) => onStderr(String(chunk)));
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

export class GitMissingError extends Error {
  constructor(public readonly binary: string) {
    super(`git not found (looked for "${binary}"). Set the git binary in Settings, or install the command line tools.`);
    this.name = "GitMissingError";
  }
}

export class GitError extends Error {
  readonly stdout: string;
  readonly code: number | string | null;
  readonly signal: string | null;

  constructor(
    public readonly args: string[],
    public readonly stderr: string,
    exit: { stdout?: string; code?: number | string | null; signal?: string | null } = {}
  ) {
    // A token reaches us inside a remote URL — in git's own output AND in the
    // arguments we passed it. Both must be scrubbed before this reaches a log,
    // a toast or a status line.
    const scrub = (text: string) => text.replace(/\/\/[^@\s/]*@/g, "//");
    // Some refusals come on stdout ("nothing to commit"); a reason left empty helps nobody.
    const said = scrub(stderr.trim() ? stderr : (exit.stdout ?? "")).trim().split("\n").slice(-3).join(" ").slice(0, 400);
    const how = exit.signal ? `killed by ${exit.signal}` : exit.code !== undefined && exit.code !== null ? `exit ${exit.code}` : null;
    super(`git ${scrub(args.join(" "))} failed${how ? ` (${how})` : ""}${said ? `: ${said}` : ""}`);
    this.name = "GitError";
    this.stdout = exit.stdout ?? "";
    this.code = exit.code ?? null;
    this.signal = exit.signal ?? null;
  }
}

/**
 * A GUI-launched Electron app has a minimal PATH and no terminal: git must never
 * be allowed to sit waiting for a password, or a publish hangs for ever.
 */
export const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  GCM_INTERACTIVE: "never"
};

export interface Git {
  (args: string[], opts?: { cwd?: string; ok?: boolean; stdin?: string; onStderr?: (text: string) => void; timeout?: number; maxBuffer?: number; env?: Record<string, string> }): Promise<{ stdout: string; stderr?: string; code: number; timedOut?: boolean }>;
}

/**
 * How long a command that talks to a remote may run before it is cut off and read as unreachable. git sets no limit of
 * its own, so a connection that stalls (a VPN that drops, a proxy that never answers) would hold the project's sync turn,
 * and every sync queued behind it, for ever.
 */
export const REMOTE_TIMEOUT_MS = { ask: 60_000, transfer: 300_000, clone: 900_000 } as const;

const timedOutWords = (ms: number): string => `timed out: no answer within ${Math.round(ms / 1000)} s`;

/** git itself takes this lock for a moment even on a "read" like `status`, to opportunistically refresh its index cache. */
const isIndexLockContention = (stderr: string): boolean => /Unable to create '.*index\.lock': File exists/.test(stderr);

/** A credential helper for one URL prefix, used by a single git command rather than written to any config. */
export interface GitCredential {
  url: string;
  helper: string;
}

/**
 * Command-line config that makes each helper the only one for its URL: the
 * empty value first clears whatever the user's own config lists, so another
 * account's stored password is never tried.
 */
export const credentialArgs = (credentials: GitCredential[]): string[] =>
  credentials.flatMap((c) => ["-c", `credential.${c.url}.helper=`, "-c", `credential.${c.url}.helper=${c.helper}`]);

/** `credentials` is asked before every command, so a connection made or dropped takes effect at once. */
export function gitRunner(binary: string, defaultCwd?: string, credentials?: () => GitCredential[]): Git {
  return async (args, opts = {}) => {
    const cwd = opts.cwd ?? defaultCwd;
    const argv = [...credentialArgs(credentials?.() ?? []), ...args];
    for (let attempt = 0; ; attempt++) {
      try {
        const { stdout, stderr } = await execGit(binary, argv, { cwd, maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024, stdin: opts.stdin, onStderr: opts.onStderr, timeout: opts.timeout, env: opts.env });
        return { stdout, stderr, code: 0 };
      } catch (error) {
        const e = error as { code?: number | string | null; signal?: string | null; killed?: boolean; stderr?: string | Buffer; stdout?: string | Buffer };
        if (e.code === "ENOENT") throw new GitMissingError(binary);
        const stderrText = String(e.stderr ?? "");
        // Nothing ran yet when index.lock collides, so a retry is never a
        // double-apply — just outwait whichever process briefly held it.
        if (attempt < 5 && isIndexLockContention(stderrText)) {
          await new Promise((resolve) => setTimeout(resolve, 30 * (attempt + 1)));
          continue;
        }
        // `ok` means a non-zero exit is an answer, not a failure — `diff --quiet`, say.
        const timedOut = !!opts.timeout && !!e.killed;
        if (opts.ok) return { stdout: String(e.stdout ?? ""), stderr: timedOut ? `${stderrText}\n${timedOutWords(opts.timeout!)}` : stderrText, code: typeof e.code === "number" ? e.code : 1, ...(timedOut ? { timedOut } : {}) };
        throw new GitError(args, stderrText, { stdout: String(e.stdout ?? ""), code: e.code ?? null, signal: e.signal ?? null });
      }
    }
  };
}

/** Never used to reach a remote — only to name a local directory. */
export const shortHash = (value: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
};

export type GitOrigin = "dedicated" | "shared" | "none";

/** How much one `cat-file --batch` reads: well under what a git call hands back (16 MB). */
const SHOW_MANY_BYTES = 12 * 1024 * 1024;

/**
 * `git cat-file --batch`'s answer as each blob's text, or null when it is not exactly `count` blobs whose sizes add up:
 * the output came as UTF-8 text, so bytes that were not UTF-8 no longer measure what git said.
 */
function splitBatch(stdout: string, count: number): string[] | null {
  const buf = Buffer.from(stdout, "utf8");
  const bodies: string[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) return null;
    const size = /^[0-9a-f]+ blob (\d+)$/.exec(buf.toString("utf8", at, nl))?.[1];
    if (size === undefined) return null;
    const end = nl + 1 + Number(size);
    if (end >= buf.length || buf[end] !== 10) return null;
    bodies.push(buf.toString("utf8", nl + 1, end));
    at = end + 1;
  }
  return at === buf.length ? bodies : null;
}

const realpath = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Whether two paths are one folder. Git spells a folder as the disk does; a person or a setting may use other capitals. */
export const sameFolder = (a: string, b: string): boolean => {
  try {
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return realpath(a) === realpath(b);
  }
};

/** `git log` as a push would send it: no replacements, and no setting of the person's that leaves files out or puts a signature's words among them. */
const WHOLE_LOG = ["--no-replace-objects", "-c", "log.showSignature=false", "-c", "log.showRoot=true", "-c", "log.diffMerges=separate", "log"];
/** A name for every file of every commit. */
const WHOLE_LOG_BYTES = 512 * 1024 * 1024;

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

/** The `.git` here or in a folder above that is, or was, a repository, whatever git makes of it. */
const repositoryAbove = (dir: string): string | null => {
  const at = path.join(dir, ".git");
  if (statOf(at)?.isFile() || ["HEAD", "config", "objects", "refs"].some((part) => fs.existsSync(path.join(at, part)))) return at;
  const up = path.dirname(dir);
  return up === dir ? null : repositoryAbove(up);
};

/**
 * Helpers over one folder. `dedicated` means a repository Tomrade made for the
 * project alone, which it may drive; `shared` is somebody's checkout, where
 * Tomrade writes its own subtree and nothing else; `none` is a plain folder.
 */
export class GitFolder {
  constructor(
    private readonly git: Git,
    public readonly dir: string
  ) {}

  async toplevel(): Promise<string | null> {
    const r = await this.git(["rev-parse", "--show-toplevel"], { cwd: this.dir, ok: true });
    return r.code === 0 ? realpath(r.stdout.trim()) : null;
  }

  /** Whether the folder is a repository root, inside one, or neither. `dedicated` needs the manifest's word too. */
  async origin(markedDedicated: boolean): Promise<GitOrigin> {
    const top = await this.toplevel();
    if (!top) {
      // A repository git finds no checkout of from here (bare, or worktrees beside it) is somebody's; one git refuses says why.
      const asked = ["rev-parse", "--git-dir"];
      const within = await this.git(asked, { cwd: this.dir, ok: true });
      if (within.code === 0) return "shared";
      const refused = repositoryAbove(realpath(this.dir));
      if (!refused) return "none";
      throw new GitError(asked, `${refused}: ${within.stderr}`, { code: within.code });
    }
    return sameFolder(top, this.dir) && markedDedicated ? "dedicated" : "shared";
  }

  async init(branch: string): Promise<void> {
    if (await this.toplevel()) return;
    await this.git(["init", "-b", branch], { cwd: this.dir });
    await this.ensureIdentity();
  }

  /** A repository with no identity cannot commit; set one locally rather than failing at publish. */
  async ensureIdentity(): Promise<void> {
    const email = await this.git(["config", "--get", "user.email"], { cwd: this.dir, ok: true });
    if (email.code === 0 && email.stdout.trim()) return;
    await this.git(["config", "--local", "user.email", "tomrade@localhost"], { cwd: this.dir, ok: true });
    await this.git(["config", "--local", "user.name", "Tomrade"], { cwd: this.dir, ok: true });
  }

  async currentBranch(): Promise<string | null> {
    const r = await this.git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: this.dir, ok: true });
    const name = r.stdout.trim();
    return r.code === 0 && name && name !== "HEAD" ? name : null;
  }

  async remoteUrl(name = "origin"): Promise<string | null> {
    const r = await this.git(["remote", "get-url", name], { cwd: this.dir, ok: true });
    return r.code === 0 ? cleanRemote(r.stdout.trim()) : null;
  }

  /**
   * What the repository's own config says about whose it is: every address origin is fetched from or pushed to, as held
   * there (`insteadOf` may have git answer others) and as pushed to, and the project and its remote `mark` wrote, unless
   * that was in another folder. `whole`: origin can be fetched from as it stands.
   */
  async ownership(): Promise<{ origin: string[]; whole: boolean; project: string | null; remote: string | null }> {
    const config = await this.git(["config", "-z", "--get-regexp", "^(remote\\.origin\\.(url|pushurl|fetch)|url\\..*\\.(push)?insteadof|tomrade\\.(project|folder|remote))$"], { cwd: this.dir, ok: true });
    const origin: string[] = [];
    let project: string | null = null;
    let folder: string | null = null;
    let remote: string | null = null;
    let rewritten = false;
    const held = new Set<string>();
    for (const line of config.stdout.split("\0").filter(Boolean)) {
      const at = line.indexOf("\n");
      const [key, value] = at < 0 ? [line, ""] : [line.slice(0, at), line.slice(at + 1)];
      if (key === "tomrade.project") project = value;
      else if (key === "tomrade.folder") folder = value;
      else if (key === "tomrade.remote") remote = value;
      else if (key.startsWith("url.")) rewritten = true;
      else {
        held.add(key);
        if (key !== "remote.origin.fetch") origin.push(value);
      }
    }
    if (origin.length && rewritten) {
      const pushed = await this.git(["remote", "get-url", "--push", "--all", "origin"], { cwd: this.dir, ok: true });
      for (const url of pushed.stdout.split("\n")) if (url && !origin.includes(url)) origin.push(url);
    }
    const whole = held.has("remote.origin.url") && held.has("remote.origin.fetch");
    return folder !== null && sameFolder(folder, this.dir) ? { origin, whole, project, remote } : { origin, whole, project: null, remote: null };
  }

  /** Mark this repository as a project's own, in its config: no clone or merge carries that along, and a copy of the whole folder is told by the folder. */
  async mark(project: string, remote: string | null): Promise<void> {
    await this.git(["config", "--local", "tomrade.folder", fs.realpathSync(this.dir)], { cwd: this.dir });
    if (remote) await this.git(["config", "--local", "tomrade.remote", cleanRemote(remote)], { cwd: this.dir });
    await this.git(["config", "--local", "tomrade.project", project], { cwd: this.dir });
  }

  async unmark(project: string): Promise<void> {
    if ((await this.ownership()).project === project) await this.git(["config", "--local", "--remove-section", "tomrade"], { cwd: this.dir, ok: true });
  }

  /** The address git reaches for a remote written this way, after a person's `url.<base>.insteadOf`. */
  async reached(url: string): Promise<string> {
    const said = await this.git(["ls-remote", "--get-url", "--", url], { cwd: this.dir, ok: true });
    return said.code === 0 ? said.stdout.trim() : url;
  }

  /**
   * Point origin at `url` when it names the same repository with a credential
   * written into it, as remotes once were. A different repository is left
   * alone. Returns whether it changed.
   */
  async dropRemoteCredential(url: string, name = "origin"): Promise<boolean> {
    const r = await this.git(["remote", "get-url", name], { cwd: this.dir, ok: true });
    const current = r.stdout.trim();
    if (r.code !== 0 || current === url || cleanRemote(current) === current || cleanRemote(current) !== cleanRemote(url)) return false;
    await this.git(["remote", "set-url", name, url], { cwd: this.dir });
    return true;
  }

  /** Every sync calls this: a remote already at `url` is left alone rather than written to the config again. What was seen at another address says nothing of this one. */
  async setRemote(url: string, name = "origin"): Promise<void> {
    const existing = await this.git(["remote", "get-url", name], { cwd: this.dir, ok: true });
    if (existing.code !== 0) await this.git(["remote", "add", name, url], { cwd: this.dir });
    else if (existing.stdout.trim() === url) return;
    else {
      // git answers with an address its `insteadOf` rewrote; the one written down may be right all the same.
      const held = await this.git(["config", "--get", `remote.${name}.url`], { cwd: this.dir, ok: true });
      if (held.stdout.trim() === url) return;
      await this.git(["remote", "set-url", name, url], { cwd: this.dir });
    }
    await this.forgetTips(name);
  }

  /** Where Tomrade last saw the remote branch, kept apart from git's own note of it: a fetch by hand moves or prunes that one. */
  async seen(branch: string): Promise<string | null> {
    const kept = await this.git(["rev-parse", "-q", "--verify", `${SEEN}${branch}`], { cwd: this.dir, ok: true });
    if (kept.code === 0) return kept.stdout.trim();
    const tip = await this.tip(branch);
    if (tip) await this.noteSeen(branch, tip);
    return tip;
  }

  /** Not written, the older one stands: what follows that is still told from what does not. */
  async noteSeen(branch: string, commit: string): Promise<void> {
    await this.git(["update-ref", `${SEEN}${branch}`, commit], { cwd: this.dir, ok: true });
  }

  /** Drop what was last seen of the remote's branches. */
  async forgetTips(name = "origin"): Promise<void> {
    const seen = await this.git(["for-each-ref", "--format=%(refname)", `refs/remotes/${name}/`, ...(name === "origin" ? [SEEN] : [])], { cwd: this.dir });
    for (const ref of seen.stdout.split("\n").filter(Boolean)) await this.git(["update-ref", "--no-deref", "-d", ref], { cwd: this.dir });
  }

  /** Put back what is gone of origin; what is there is left as it is. */
  async keepRemote(url: string): Promise<void> {
    const held = await this.git(["config", "--get", "remote.origin.url"], { cwd: this.dir, ok: true });
    if (held.code !== 0) await this.git(["config", "--local", "remote.origin.url", url], { cwd: this.dir });
    const spec = await this.git(["config", "--get", "remote.origin.fetch"], { cwd: this.dir, ok: true });
    if (spec.code !== 0) await this.git(["config", "--local", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], { cwd: this.dir });
  }

  async removeRemote(name = "origin"): Promise<void> {
    await this.git(["remote", "remove", name], { cwd: this.dir, ok: true });
  }

  /**
   * Stage a subtree (or everything) and commit if anything is staged. Returns whether a commit was made. A whole-folder
   * commit also concludes a merge under way, whose tree may equal HEAD's: left open, HEAD would not descend from the
   * remote and every push after it would be turned away. A subtree commit takes only the subtree, and never during
   * someone's merge, which is theirs to conclude.
   */
  async commit(message: string, subtree?: string): Promise<boolean> {
    if (subtree && (await this.merging())) return false;
    await this.stage(subtree);
    if (!subtree) await this.dropEmbeddedRepositories();
    const merge = !subtree && (await this.merging());
    if (!merge && !(await this.staged(subtree))) return false;
    await this.ensureIdentity();
    try {
      await this.git(["commit", "-q", "-m", message, ...(subtree ? ["--", subtree] : [])], { cwd: this.dir });
    } catch (error) {
      // Another git committed what we staged in between: nothing was left to record, which is no failure.
      if (!(merge ? await this.merging() : await this.staged(subtree))) return false;
      throw error;
    }
    return true;
  }

  /** The links a commit has that `base` (null: nothing) has not just so. */
  async newLinks(commit: string, base: string | null): Promise<string[]> {
    const at = async (tree: string) =>
      (await this.git(["ls-tree", "-r", "-z", tree], { cwd: this.dir, maxBuffer: WHOLE_LOG_BYTES })).stdout.split("\0").filter((line) => line.startsWith("120000 "));
    const had = new Set(base ? await at(base) : []);
    return (await at(commit)).filter((line) => !had.has(line)).map((line) => line.slice(line.indexOf("\t") + 1));
  }

  /** Whether the last commit here has files of its own under `rel`, rather than nothing or the pointer to a repository. */
  async tracksIn(rel: string): Promise<boolean> {
    return (await this.git(["ls-tree", "-z", "HEAD", "--", `:(literal)${rel}`], { cwd: this.dir, ok: true })).stdout.startsWith("040000 ");
  }

  /** git refuses to add anything while a repository without a commit lies in the folder; such a one is left out, as those with commits are. */
  private async stage(subtree?: string): Promise<void> {
    await noted(this.git, this.dir);
    const may = await looseButHeld(this.git, this.dir, subtree ? [subtree] : []);
    if (may) return this.stageButHeld(may, subtree);
    const all = subtree ? ["add", "-A", "--", subtree] : ["add", "-A"];
    if ((await this.git(all, { cwd: this.dir, ok: true })).code === 0) return;
    const loose = (await this.git(["ls-files", "-o", "--exclude-standard", "-z", "--", subtree ?? "."], { cwd: this.dir })).stdout.split("\0");
    const empty: string[] = [];
    for (const p of loose) if (p.endsWith("/") && !(await this.committedIn(path.join(this.dir, p)))) empty.push(p);
    // With none left out it fails again, in git's own words.
    await this.git(!empty.length ? all : [...all, ...(subtree ? [] : ["--", ":(top)"]), ...empty.map((p) => `:(top,exclude,literal)${p.replace(/\/$/, "")}`)], { cwd: this.dir });
  }

  /**
   * The same but for what is held back: what is tracked, and then file by file what may go. Told to leave paths out, git
   * would refuse to add anything once one of them is ignored again, or lies behind a link or in a repository's entry.
   */
  private async stageButHeld({ top, files }: { top: string; files: string[] }, subtree?: string): Promise<void> {
    const within = subtree ?? ":(top)";
    if ((await this.git(["ls-files", "-z", "--", within], { cwd: this.dir, maxBuffer: 512 * 1024 * 1024 })).stdout) await this.git(["add", "-u", "--", within], { cwd: this.dir });
    const go: string[] = [];
    for (const p of files) if (!p.endsWith("/")) go.push(p);
      else if (await this.committedIn(path.join(top, p))) go.push(p.slice(0, -1));
    if (!go.length) return;
    const spelled = await this.asSpelled(top);
    // One that is gone by now is no error to it.
    await this.git(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], { cwd: top, stdin: go.map((p) => `${spelled(p)}\0`).join("") });
  }

  /** On a disk that ignores case, a path with its folders as the index has them, as `add` spells it: else one folder would become two for everyone else. */
  private async asSpelled(top: string): Promise<(rel: string) => string> {
    if ((await this.git(["config", "--type=bool", "--get", "core.ignorecase"], { cwd: top, ok: true })).stdout.trim() !== "true") return (rel) => rel;
    const folders = new Map<string, string>();
    for (const p of (await this.git(["ls-files", "-z"], { cwd: top, maxBuffer: 512 * 1024 * 1024 })).stdout.split("\0"))
      for (let end = p.lastIndexOf("/"); end > 0; end = p.lastIndexOf("/", end - 1)) {
        const folder = p.slice(0, end);
        if (folders.has(folder.toLowerCase())) break;
        folders.set(folder.toLowerCase(), folder);
      }
    return (rel) => {
      for (let end = rel.lastIndexOf("/"); end > 0; end = rel.lastIndexOf("/", end - 1)) {
        const folder = folders.get(rel.slice(0, end).toLowerCase());
        if (!folder) continue;
        // Said to ignore case, and does not: no such file by that name.
        const spelled = folder + rel.slice(end);
        return fs.lstatSync(path.join(top, spelled), { throwIfNoEntry: false }) ? spelled : rel;
      }
      return rel;
    };
  }

  /** Whether a folder is a repository with a commit, as git wants one it adds. */
  private async committedIn(at: string): Promise<boolean> {
    return !(await isWorktreeRoot(this.git, at)) || (await this.git(["rev-parse", "-q", "--verify", "HEAD"], { cwd: at, ok: true })).code === 0;
  }

  private async staged(subtree?: string): Promise<boolean> {
    return (await this.git(["diff", "--cached", "--quiet", ...(subtree ? ["--", subtree] : [])], { cwd: this.dir, ok: true })).code !== 0;
  }

  /** A merge was begun here and not yet concluded. */
  async merging(): Promise<boolean> {
    return (await this.git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: this.dir, ok: true })).code === 0;
  }

  /**
   * `add -A` records a repository inside the folder (the Files store, before
   * its ignore line exists) as a bare commit pointer no clone can fill. Only a
   * submodule `.gitmodules` declares is meant; any other pointer leaves the
   * index, one an earlier commit recorded included.
   */
  private async dropEmbeddedRepositories(): Promise<void> {
    const staged = await this.git(["ls-files", "-s", "-z"], { cwd: this.dir });
    const pointers = staged.stdout.split("\0").filter((line) => line.startsWith("160000 ")).map((line) => line.slice(line.indexOf("\t") + 1));
    if (!pointers.length) return;
    const declared = await declaredIn(this.git, this.dir);
    const strays = pointers.filter((p) => !declared.has(p));
    if (!strays.length) return;
    // No repository there, only files that no commit took while the entry stood.
    const bare = strays.filter((p) => {
      const at = path.join(this.dir, p);
      if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) return false;
      const inIt = fs.readdirSync(at).filter((name) => !LITTER.has(name.toLowerCase()));
      return inIt.length > 0 && !inIt.includes(".git");
    });
    if (bare.length) await hold(this.git, this.dir, bare.map((p) => `${p}/`));
    await this.git(["update-index", "--force-remove", "--", ...strays], { cwd: this.dir });
  }

  /**
   * Whether the remote has the branch, is reachable but has not got it yet (a
   * repository nobody has pushed to), or cannot be reached at all. Only the
   * last is "offline"; an empty repository is where every project starts.
   */
  async probe(branch: string, name = "origin", onStderr?: (text: string) => void): Promise<"exists" | "absent" | "offline"> {
    const r = await this.git(["ls-remote", "--exit-code", "--", name, `refs/heads/${branch}`], { cwd: this.dir, ok: true, onStderr, timeout: REMOTE_TIMEOUT_MS.ask });
    if (r.code === 0) return "exists";
    return r.code === 2 ? "absent" : "offline";
  }

  /** Where this folder last saw the remote branch, or null before any fetch. */
  async tip(branch: string, name = "origin"): Promise<string | null> {
    const r = await this.git(["rev-parse", "-q", "--verify", `refs/remotes/${name}/${branch}`], { cwd: this.dir, ok: true });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /**
   * The commits that went to a remote's branch from here: pushed, or made here at all, as git forgets its pushes with the
   * remote. Null where it keeps no word on how the branch came to where it is.
   */
  async sentFrom(branch: string): Promise<Set<string> | null> {
    const moves = async (ref: string) => {
      const r = await this.git([...WHOLE_LOG, "-g", "--format=%H %gs", ref, "--"], { cwd: this.dir, ok: true, maxBuffer: WHOLE_LOG_BYTES });
      return r.stdout.split("\n").filter(Boolean);
    };
    const there = await moves(`refs/remotes/origin/${branch}`);
    if (!there[0]?.startsWith(`${await this.tip(branch)} `)) return null;
    const sent = [...there.filter((move) => /^\S+ (update by )?push\b/.test(move)), ...(await moves("HEAD")).filter((move) => /^\S+ commit\b/.test(move))];
    return new Set(sent.map((move) => move.split(" ")[0]!));
  }

  /**
   * `ok`: an unreachable remote is an answer, not a failure. With `onStderr`, git reports its progress there. A clone of
   * one branch keeps the tip of that one alone, so where another's goes is said here; what comes from an address has none.
   * Said so, git would bring the tags along, and one that clashes with a tag here fails the whole fetch.
   */
  async fetch(branch: string, name = "origin", onStderr?: (text: string) => void): Promise<boolean> {
    const r = await this.git(["fetch", NO_SUBMODULES, onStderr ? "--progress" : "-q", "--no-tags", "--", name, `+refs/heads/${branch}:refs/remotes/${name}/${branch}`], { cwd: this.dir, ok: true, onStderr, timeout: REMOTE_TIMEOUT_MS.transfer });
    return r.code === 0;
  }

  /** The commit a branch is at in a repository that is no remote here, brought over; null where it could not be. Not by FETCH_HEAD, which any other fetch writes over. */
  async fetchFrom(url: string, branch: string): Promise<string | null> {
    const ref = `refs/tomrade/${randomUUID()}`;
    try {
      const r = await this.git(["fetch", NO_SUBMODULES, "-q", "--no-tags", "--", url, `+refs/heads/${branch}:${ref}`], { cwd: this.dir, ok: true, timeout: REMOTE_TIMEOUT_MS.transfer });
      return r.code === 0 ? (await this.git(["rev-parse", "--verify", ref], { cwd: this.dir })).stdout.trim() : null;
    } finally {
      await this.git(["update-ref", "-d", ref], { cwd: this.dir, ok: true });
    }
  }

  async aheadBehind(branch: string, name = "origin"): Promise<{ ahead: number; behind: number } | null> {
    const r = await this.git(["rev-list", "--left-right", "--count", `HEAD...${name}/${branch}`], { cwd: this.dir, ok: true });
    if (r.code !== 0) return null;
    const [ahead, behind] = r.stdout.trim().split(/\s+/).map(Number);
    return { ahead: ahead || 0, behind: behind || 0 };
  }

  /** Against the checkout's own upstream, for a shared folder's status line. */
  async aheadBehindUpstream(): Promise<{ ahead: number; behind: number } | null> {
    const r = await this.git(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd: this.dir, ok: true });
    if (r.code !== 0) return null;
    const [ahead, behind] = r.stdout.trim().split(/\s+/).map(Number);
    return { ahead: ahead || 0, behind: behind || 0 };
  }

  /** Throws while a merge, a rebase or a conflict that is not Tomrade's own is not finished here. */
  refuseUnderWay(): Promise<void> {
    return refuseUnderWay(this.git, this.dir);
  }

  /** What a commit from the remote made no longer ignored here, and no commit takes unless the person says so. */
  heldBack(): Promise<Held> {
    return heldBack(this.git, this.dir);
  }

  settleHeld(paths: string[], to: "commit" | "keep" | "ask"): Promise<void> {
    return settleHeld(this.git, this.dir, paths, to);
  }

  /** What it would do here to go on to a commit that has all of ours (`forward`), or to merge one. Throws where that would cost something only this computer has. */
  plan(theirs: string, forward: boolean, how?: Settling): Promise<Landing> {
    return planLanding(this.git, this.dir, theirs, forward, how);
  }

  /**
   * Does what was planned. A merge is left without its commit: their files outside `.tomrade/` come along (a README GitHub
   * wrote when the repository was made, say), and the caller writes the merged artifact over `.tomrade/` and commits, so
   * history records both parents and the push fast-forwards the remote. Two machines that each started a repository
   * share no commit yet, hence unrelated histories are allowed.
   */
  land(landing: Landing): Promise<void> {
    return land(this.git, this.dir, landing);
  }

  /**
   * A refusal (non-fast-forward, a hook, no access) or a lost connection is reported with git's words, never forced;
   * `stale` marks the refusal that only says the remote moved since we last fetched. With `onto`, the
   * commit that was judged goes, whatever HEAD is by now, and only where the branch there is still at `base` (null: not
   * there at all) and `head` follows it. With `onStderr`, git reports its progress there.
   */
  async push(branch: string, onto?: { head: string; base: string | null }, onStderr?: (text: string) => void): Promise<PushResult> {
    // A lease alone would let a push take back what it does not follow.
    if (onto?.base && !(await this.follows(onto.base, onto.head))) return { ok: false, reach: "denied", stale: true };
    const lease = onto ? [`--force-with-lease=refs/heads/${branch}:${onto.base ?? ""}`] : [];
    const r = await this.git(["push", NO_SUBMODULES, onStderr ? "--progress" : "-q", ...lease, "origin", `${onto?.head ?? "HEAD"}:refs/heads/${branch}`], { cwd: this.dir, ok: true, onStderr, timeout: REMOTE_TIMEOUT_MS.transfer });
    if (r.code === 0 && onto) {
      await this.git(["update-ref", `refs/remotes/origin/${branch}`, onto.head], { cwd: this.dir, ok: true });
      await this.noteSeen(branch, onto.head);
    }
    if (r.code === 0) return { ok: true };
    const detail = pushWords(r.stderr ?? "");
    if (r.timedOut) return { ok: false, reach: "offline", detail };
    return { ok: false, reach: detail && BROKE_OFF.test(detail) ? "offline" : reachOf(detail), detail, ...(STALE.test(r.stderr ?? "") ? { stale: true } : {}) };
  }

  /**
   * The files under `dir` a push of `head` would take to a remote whose tip is `base` (null: it has nothing yet), in every version
   * no commit there has: also what a later commit took out again. `now` where the last commit still has that version.
   */
  async unsent(dir: string, head: string, base: string | null, counts: (file: string) => boolean): Promise<{ file: string; now: boolean }[]> {
    const versions = async (...range: string[]) => {
      const { stdout } = await this.git(["rev-list", "--objects", "--full-history", ...range, "--", dir], { cwd: this.dir, maxBuffer: 512 * 1024 * 1024 });
      return stdout.split("\n").flatMap((line) => (line.endsWith(".jsonl") ? [{ id: line.slice(0, line.indexOf(" ")), file: line.slice(line.indexOf(" ") + 1) }] : []));
    };
    const ours = (await versions(head, ...(base ? ["--not", base] : []))).filter((v) => v.id !== EMPTY_BLOB && counts(v.file));
    if (!ours.length) return [];
    // The range leaves out only what the remote's last commits have, not its whole past.
    const theirs = new Set(base ? (await versions(base)).map((v) => v.id) : []);
    const now = new Set((await this.paths(["ls-tree", "-r", "-z", head, "--", dir])).map((line) => line.split(/\s/)[2]));
    return ours.filter((v) => !theirs.has(v.id)).map((v) => ({ file: v.file, now: now.has(v.id) }));
  }

  async head(): Promise<string> {
    return (await this.git(["rev-parse", "--verify", "HEAD"], { cwd: this.dir })).stdout.trim();
  }

  /** Empty where nothing is committed yet. */
  async headOrNone(): Promise<string> {
    return (await this.git(["rev-parse", "-q", "--verify", "HEAD"], { cwd: this.dir, ok: true })).stdout.trim();
  }

  /** Whether `head` has all of `commit`, so that putting it there takes nothing back. */
  async follows(commit: string, head: string): Promise<boolean> {
    return (await this.git(["merge-base", "--is-ancestor", commit, head], { cwd: this.dir, ok: true })).code === 0;
  }

  /** One commit on `base` (null: on nothing) in place of all those after it up to `head`, with the same files. Null, and nothing done, where one of them does not begin with `prefix`: it is somebody's own. */
  async squash(message: string, prefix: string, head: string, base: string | null): Promise<string | null> {
    const { stdout: subjects } = await this.git(["log", "--format=%s", base ? `${base}..${head}` : head], { cwd: this.dir });
    if (!subjects.replace(/\n$/, "").split("\n").every((subject) => subject.startsWith(prefix))) return null;
    await this.ensureIdentity();
    const one = (await this.git(["commit-tree", `${head}^{tree}`, ...(base ? ["-p", base] : []), "-m", message], { cwd: this.dir })).stdout.trim();
    await this.git(["update-ref", "-m", message, "HEAD", one, head], { cwd: this.dir });
    return one;
  }

  async mergeBase(theirs: string, ours = "HEAD"): Promise<string | null> {
    const r = await this.git(["merge-base", ours, theirs], { cwd: this.dir, ok: true });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** A commit's parents and subject, who wrote it when, and whether it was put where it lies only later (a rebase, `--amend`). Null where it is not here. */
  async commitAt(id: string): Promise<{ parents: string[]; written: string; moved: boolean; subject: string } | null> {
    if ((await this.git(["cat-file", "-e", `${id}^{commit}`], { cwd: this.dir, ok: true })).code !== 0) return null;
    const { stdout } = await this.git([...WHOLE_LOG, "-1", "--format=%P%x09%at%x09%ct%x09%ae%x09%s", id, "--"], { cwd: this.dir });
    const [parents, made, put, by, ...subject] = stdout.replace(/\n$/, "").split("\t") as [string, string, string, string, ...string[]];
    return { parents: parents.split(" ").filter(Boolean), written: `${made} ${by}`, moved: made !== put, subject: subject.join("\t") };
  }

  /** Who wrote when what `tip` has and `other` has not: a commit put elsewhere keeps that. */
  async writtenIn(tip: string, other: string): Promise<Set<string>> {
    const { stdout } = await this.git([...WHOLE_LOG, "--format=%at %ae", `${other}..${tip}`, "--"], { cwd: this.dir });
    return new Set(stdout.split("\n").filter(Boolean));
  }

  /** What a commit has at a path, by git's name for it; null where there is nothing. */
  async idAt(commit: string, rel: string): Promise<string | null> {
    const r = await this.git(["rev-parse", "-q", "--verify", `${commit}:${rel}`], { cwd: this.dir, ok: true });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** What HEAD was before what a person has not finished here began. */
  async headBefore(): Promise<string> {
    for (const name of ["rebase-merge/orig-head", "rebase-apply/orig-head"]) {
      const at = path.resolve(this.dir, (await this.git(["rev-parse", "--git-path", name], { cwd: this.dir })).stdout.replace(/\r?\n$/, ""));
      const id = fs.existsSync(at) ? fs.readFileSync(at, "utf8").trim() : "";
      if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(id)) return id;
    }
    return this.headOrNone();
  }

  /** What a commit made now would stand on: HEAD, and every other side of a merge under way. */
  private async tips(): Promise<string[]> {
    if ((await this.git(["rev-parse", "-q", "--verify", "HEAD"], { cwd: this.dir, ok: true })).code !== 0) return [];
    if (!(await this.merging())) return ["HEAD"];
    // A line a side; `MERGE_HEAD` as a name means only the first.
    const at = (await this.git(["rev-parse", "--git-path", "MERGE_HEAD"], { cwd: this.dir })).stdout.replace(/\r?\n$/, "");
    const sides = fs.readFileSync(path.resolve(this.dir, at), "utf8").split(/\s+/).filter(Boolean);
    // The file may be anyone's writing, and git would take a line that is no commit for an option.
    if (!sides.every((side) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(side))) throw new Error(`${at} names something other than commits`);
    return ["HEAD", ...sides];
  }

  /** Whether any commit a push from here would send ever touched one of these paths, on a merged side too. */
  async everHeld(rels: string[]): Promise<boolean> {
    const tips = await this.tips();
    if (!rels.length || !tips.length) return false;
    const r = await this.git([...WHOLE_LOG, "-1", "--full-history", "--format=%H", ...tips, "--", ...rels.map((rel) => rel.split(path.sep).join("/"))], { cwd: this.dir });
    return r.stdout.trim() !== "";
  }

  /** Names directly under a folder that a push from here would send from its history, those in `known` aside. */
  async everUnder(rel: string, known: string[]): Promise<string[]> {
    const tips = await this.tips();
    if (!tips.length) return [];
    const under = `${rel.split(path.sep).join("/")}/`;
    const r = await this.git([...WHOLE_LOG, "--full-history", "-m", "--no-renames", "--name-only", "--format=", "-z", ...tips, "--", `:(top,literal)${under}`, ...known.map((name) => `:(top,exclude,literal)${under}${name}`)], { cwd: this.dir, maxBuffer: WHOLE_LOG_BYTES });
    return [...new Set(r.stdout.split("\0").filter((p) => p.startsWith(under)).map((p) => p.slice(under.length).split("/")[0]!))].sort();
  }

  /**
   * Names at the top of the folder, those in `own` aside, that committing it whole and pushing would send: what lies here
   * and is not ignored, what is tracked though ignored since, and what the history holds though it is gone. Also told of
   * a folder that is no repository yet.
   */
  async wouldSend(own: string[]): Promise<string[]> {
    const outside = ["--", ".", ...own.map((name) => `:(top,exclude,literal)${name}`)];
    const listed = (stdout: string) => stdout.split("\0").filter(Boolean);
    const all = { cwd: this.dir, maxBuffer: WHOLE_LOG_BYTES };
    const untracked = ["ls-files", "-o", "--exclude-standard", "--directory", "--no-empty-directory", "-z", ...outside];
    const top = await this.toplevel();
    const found = new Set<string>();
    const find = (p: string) => void found.add(p.split("/")[0]!);
    // A repository in here is left out of the commit (`dropEmbeddedRepositories`), if git takes it for one; what the index or the history holds under its name is not.
    const loose = async (paths: string[]) => {
      for (const p of paths) if (!(p.indexOf("/") === p.length - 1 && fs.existsSync(path.join(this.dir, p, ".git")) && (await isWorktreeRoot(this.git, path.join(this.dir, p))))) find(p);
    };
    if (top && sameFolder(top, this.dir)) {
      const may = await looseButHeld(this.git, this.dir, outside.slice(1));
      await loose(may ? may.files : listed((await this.git(untracked, all)).stdout));
      listed((await this.git(["ls-files", "-c", "-z", ...outside], all)).stdout).forEach(find);
      const tips = await this.tips();
      if (tips.length) listed((await this.git([...WHOLE_LOG, "--full-history", "-m", "--no-renames", "--name-only", "--format=", "-z", ...tips, ...outside], all)).stdout).forEach(find);
    } else {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-git-"));
      try {
        await this.git(["init", "-q", "--bare", scratch], { cwd: this.dir });
        await loose(listed((await this.git(["--git-dir", scratch, "--work-tree", this.dir, ...untracked], all)).stdout));
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
    return [...found].sort();
  }

  /** A file's content at a commit, or null when it did not exist there. */
  async show(commit: string, rel: string): Promise<string | null> {
    const r = await this.git(["show", `${commit}:${rel.split(path.sep).join("/")}`], { cwd: this.dir, ok: true, ...WHOLE });
    return r.code === 0 ? r.stdout : null;
  }

  /**
   * Several files' content at a commit, as `show` gives each, from one `git cat-file --batch` per ~12 MB rather than a
   * process per file. Anything the batch does not answer as plainly as `show` would — not a file, bytes that are not
   * UTF-8, more than git hands over at once — is read with `show` after all.
   */
  async showMany(commit: string, rels: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const one = async (list: string[]) => {
      for (const rel of list) out.set(rel, await this.show(commit, rel));
    };
    const ask = (list: string[]) => list.map((rel) => `${commit}:${rel.split(path.sep).join("/")}\n`).join("");
    // The batch is asked a line for each, and one of these would take two.
    await one(rels.filter((rel) => rel.includes("\n")));
    rels = rels.filter((rel) => !out.has(rel));
    if (!rels.length) return out;
    const check = await this.git(["cat-file", "--batch-check"], { cwd: this.dir, ok: true, stdin: ask(rels) });
    const heads = check.stdout.split("\n");
    if (check.code !== 0 || heads.length < rels.length) {
      await one(rels);
      return out;
    }
    const groups: string[][] = [];
    const odd: string[] = [];
    let group: string[] = [];
    let bytes = 0;
    rels.forEach((rel, i) => {
      const head = heads[i]!;
      const size = /^[0-9a-f]+ blob (\d+)$/.exec(head)?.[1];
      if (size === undefined) {
        // Not there at all reads as `show` reads it; a tree or anything else is `show`'s to say.
        if (head.endsWith(" missing")) out.set(rel, null);
        else odd.push(rel);
        return;
      }
      if (group.length && bytes + Number(size) > SHOW_MANY_BYTES) {
        groups.push(group);
        group = [];
        bytes = 0;
      }
      group.push(rel);
      bytes += Number(size);
    });
    if (group.length) groups.push(group);
    for (const list of groups) {
      const r = await this.git(["cat-file", "--batch"], { cwd: this.dir, ok: true, stdin: ask(list) });
      const read = r.code === 0 ? splitBatch(r.stdout, list.length) : null;
      if (!read) await one(list);
      else list.forEach((rel, i) => out.set(rel, read[i]!));
    }
    await one(odd);
    return out;
  }

  /** Files under these paths that git does not track, ignored or not. */
  untracked(...rels: string[]): Promise<string[]> {
    return this.paths(["ls-files", "-o", "-z", "--", ...rels]);
  }

  /** Files under a path at a commit, by the names they have on disk; a link or a repository there is none. */
  async listAt(commit: string, rel: string): Promise<string[]> {
    const lines = await this.paths(["ls-tree", "-r", "-z", commit, "--", rel.split(path.sep).join("/")]);
    return lines.filter((line) => line.startsWith("100")).map((line) => line.slice(line.indexOf("\t") + 1));
  }

  /** Everything a commit holds at or under the top-level names `named` says yes to, folders aside, and whether it is a link. */
  async entriesAt(commit: string, named: (name: string) => boolean): Promise<{ path: string; link: boolean }[]> {
    const tops = (await this.git(["ls-tree", "-z", "--name-only", commit], { cwd: this.dir })).stdout.split("\0").filter((name) => name && named(name));
    if (!tops.length) return [];
    const { stdout } = await this.git(["ls-tree", "-r", "-z", commit, "--", ...tops], { cwd: this.dir });
    return stdout.split("\0").filter(Boolean).map((entry) => ({ path: entry.slice(entry.indexOf("\t") + 1), link: entry.startsWith("120000 ") }));
  }

  private async paths(args: string[]): Promise<string[]> {
    return (await this.git(args, { cwd: this.dir, ok: true })).stdout.split("\0").filter(Boolean);
  }

  /** The artifact's own files at a commit, shaped like a folder's, with its `.gitignore`. One that cannot be read fails it: without that it would pass for deleted. */
  async filesAt(commit: string, dir: string): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const rels = (await this.listAt(commit, dir)).filter((rel) => [`${dir}/project.json`, `${dir}/.gitignore`].includes(rel) || (rel.endsWith(".jsonl") && [`${dir}/state/`, `${dir}/plugins/`].some((own) => rel.startsWith(own))));
    // `./`: listed from this folder, which need not be the repository's top.
    for (const [rel, body] of await this.showMany(commit, rels.map((rel) => `./${rel}`))) {
      if (body === null) throw new Error(`${rel} at ${commit} could not be read`);
      files.set(rel.slice(2).split("/").join(path.sep), body);
    }
    return files;
  }

  /** Reset the working tree to the remote branch — only ever in a folder that is Tomrade's own. */
  async resetTo(branch: string, name = "origin"): Promise<void> {
    await this.git(["reset", "-q", "--hard", `${name}/${branch}`], { cwd: this.dir });
  }
}

/** Reachable with the branch, reachable without it, unreachable, or reachable but refused (no access, or nothing there). */
export type RemoteReach = "exists" | "absent" | "offline" | "denied";

const lastWords = (stderr: string): string | undefined => stderr.replace(/\/\/[^@\s/]*@/g, "//").trim().split("\n").slice(-2).join(" ").slice(0, 300) || undefined;

/** git words a network failure differently per transport; anything else is the server saying no. */
const OFFLINE = /could not resolve|failed to connect|couldn't connect|connection (refused|timed out|reset|closed)|network is unreachable|timed out|no route to host|ssl|tls|proxy|unable to look up/i;

const reachOf = (detail: string | undefined): "offline" | "denied" => (detail && OFFLINE.test(detail) ? "offline" : "denied");

const SEEN = "refs/tomrade/origin/";

/** The content of an empty file, the same for every one of them. */
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/** A push that began and lost the connection is the network too, not the server saying no. */
const BROKE_OFF = /hung up unexpectedly|early EOF|RPC failed|unexpected disconnect/i;

/** The remote has commits we have not fetched: a fetch and a merge, then the push goes. */
const STALE = /\[rejected\].*\((?:fetch first|non-fast-forward|stale info)\)/;

const PROGRESS = /^(?:remote: )?(?:Enumerating|Counting|Compressing|Writing|Resolving|Delta compression|Total \d)/i;

/** The remote's own reason sits above git's closing line; hints and the `To <url>` line say nothing. */
const pushWords = (stderr: string): string | undefined =>
  stderr
    .replace(/\/\/[^@\s/]*@/g, "//")
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("hint:") && !line.startsWith("To ") && !PROGRESS.test(line))
    .join(" ")
    .slice(0, 400) || undefined;

export type PushResult = { ok: true } | { ok: false; reach: "offline" | "denied"; detail?: string; stale?: true };

export async function probeUrl(git: Git, url: string, branch: string): Promise<{ reach: RemoteReach; detail?: string }> {
  const r = await git(["ls-remote", "--exit-code", "--", url, `refs/heads/${branch}`], { ok: true, timeout: REMOTE_TIMEOUT_MS.ask });
  if (r.code === 0) return { reach: "exists" };
  if (r.code === 2 && !r.timedOut) return { reach: "absent" };
  const detail = lastWords(r.stderr ?? "");
  return { reach: r.timedOut ? "offline" : reachOf(detail), detail };
}

/** Clone one branch, or say why not without leaving a half-made folder behind. */
export async function cloneBranch(git: Git, url: string, branch: string, dir: string): Promise<{ ok: true } | { ok: false; reach: "offline" | "denied"; detail?: string }> {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const r = await git(["clone", "-q", "--branch", branch, "--single-branch", "--", url, dir], { ok: true, timeout: REMOTE_TIMEOUT_MS.clone });
  if (r.code === 0) return { ok: true };
  fs.rmSync(dir, { recursive: true, force: true });
  const detail = lastWords(r.stderr ?? "");
  return { ok: false, reach: r.timedOut ? "offline" : reachOf(detail), detail };
}

export async function cloneInto(git: Git, url: string, branch: string, dir: string): Promise<void> {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const r = await git(["clone", "-q", "--branch", branch, "--single-branch", "--", url, dir], { ok: true, timeout: REMOTE_TIMEOUT_MS.clone });
  if (r.code === 0) return;
  // An empty repository, or a branch that does not exist yet: start it here.
  fs.mkdirSync(dir, { recursive: true });
  await git(["init", "-q", "-b", branch], { cwd: dir });
  await git(["remote", "add", "origin", url], { cwd: dir });
  const fetched = await git(["fetch", NO_SUBMODULES, "-q", "--", "origin", branch], { cwd: dir, ok: true, timeout: REMOTE_TIMEOUT_MS.transfer });
  if (fetched.code === 0) await git(["reset", "-q", "--hard", `origin/${branch}`], { cwd: dir, ok: true });
}

export * from "./progress.js";
export * from "./remotes.js";

export const hasConflictMarkers = (text: string): boolean => /^(<{7}|={7}|>{7})( |$)/m.test(text);

/** Whether any git runs on this machine now. Where that cannot be told (no pgrep, Windows) one is assumed to. */
export const gitRunning = (): Promise<boolean> =>
  process.platform === "win32" ? Promise.resolve(true) : new Promise((resolve) => execFile("pgrep", ["-x", "git"], (error) => resolve((error as { code?: unknown } | null)?.code !== 1)));

const statOf = (file: string): fs.Stats | null => {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
};

/**
 * A git killed mid-command (a forced quit, a power cut) leaves `index.lock`
 * behind, and every commit there fails until it goes. It is taken away only
 * when nothing can still own it: it is older than any command holds it, and no
 * git runs on this machine at all. Returns whether it was removed.
 */
export async function clearStaleIndexLock(dir: string, opts: { olderThanMs?: number; running?: () => Promise<boolean> } = {}): Promise<boolean> {
  const lock = path.join(dir, ".git", "index.lock");
  const seen = statOf(lock);
  if (!seen || Date.now() - seen.mtimeMs < (opts.olderThanMs ?? 60_000)) return false;
  if (await (opts.running ?? gitRunning)()) return false;
  // A git that started meanwhile made a lock of its own; that one is not stale.
  const now = statOf(lock);
  if (!now || now.ino !== seen.ino || now.mtimeMs !== seen.mtimeMs) return false;
  fs.rmSync(lock, { force: true });
  return true;
}
