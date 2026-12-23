import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "cordis";
import type { CommandCheck } from "@tomradex/agent";
import { GitFolder, type Git } from "@tomradex/git";
import type { CodeWords } from "./words.js";
import type { StartDefaultsStore } from "./defaults.js";
import type { CodeLinkStore, CodeLinkView } from "./store.js";
import { commandOk, exec } from "./terminal.js";
import { currentLinks, primaryOf, type ScanSummary } from "./scan/absorb.js";
import { bestEffort, errorMessage } from "@tomradex/contracts";

export interface OpenPrResult {
  pushed: boolean;
  /** The pull request's URL when one was created or found; otherwise a compare page to open one by hand, or null. */
  url: string | null;
  created: boolean;
  message: string;
}

/** Why a merge did not go through: what the person (or the agent) can do about it hangs on this. */
export type MergeCause = "conflict" | "dirty" | "no-branch" | "no-pr" | "no-checkout" | "no-gh" | "refused" | "policy" | "moved";

/**
 * What an agent's review says of the commit a merge without a person would take: `clear` for that commit alone,
 * `waiting` while its review is not over, `stopped` when it is the person's to decide.
 */
export type MergeReview = { state: "clear"; head: string } | { state: "waiting" | "stopped"; why: string };

/** Who answers for the reviews; null where the ticket's changes are not reviewed by themselves. */
export type MergeReviewer = (projectId: string, itemId: string) => Promise<MergeReview | null>;

/** What a pull request's checks say: `none` when nothing runs on it, `unknown` when they could not be read. */
export type PrChecks = "none" | "pending" | "passed" | "failed" | "unknown";

interface CheckRollup {
  status?: string | null;
  conclusion?: string | null;
  state?: string | null;
}

/** gh's statusCheckRollup in one word: check runs carry status and conclusion, commit statuses a state. */
export function rollupChecks(rollup: CheckRollup[]): PrChecks {
  if (!rollup.length) return "none";
  const bad = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
  if (rollup.some((c) => bad.has(c.conclusion ?? "") || bad.has(c.state ?? ""))) return "failed";
  const waiting = rollup.some((c) => (c.status ? c.status !== "COMPLETED" : c.state === "PENDING" || c.state === "EXPECTED"));
  return waiting ? "pending" : "passed";
}

export interface MergeLocalResult {
  merged: boolean;
  /** The default branch's head after the merge; null when nothing was merged, or when GitHub did it and the scan reads it later. */
  sha: string | null;
  message: string;
  /** Present when nothing was merged. */
  cause?: MergeCause;
}

/** One merge from Tomrade, whichever way it went: the branch here without a remote, or the pull request on GitHub. */
export type MergeResult = MergeLocalResult;

/** The command an agent merges with when the repository lets it. */
export const MERGE_COMMAND = "gh pr merge";

/** The permission mode engines share for a run that asks nothing and is sandboxed nowhere. */
const FULL_ACCESS = "full-access";

/** Whether one local coding agent's own settings let it merge; `check` is null when Tomrade cannot read them. */
export interface MergeCheckView {
  engine: string;
  title: string;
  check: CommandCheck | null;
}

/** git's last word on a failure, which is the one that says why. */
const lastLine = (text: string | undefined) => (text ?? "").trim().split("\n").pop() ?? "";

/** A GitHub remote's compare page for a branch, or null for another host. */
export function compareUrl(remote: string, defaultBranch: string, branch: string): string | null {
  const m = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote);
  return m ? `https://github.com/${m[1]}/${m[2]}/compare/${encodeURIComponent(defaultBranch)}...${encodeURIComponent(branch)}?expand=1` : null;
}

export interface LandingDeps {
  ctx: Context;
  store: CodeLinkStore;
  git: Git;
  defaults: StartDefaultsStore;
  words: () => CodeWords;
  notify: (projectId: string) => void;
  reevaluate: (projectId: string, itemId: string, repoId: string) => void;
  scan: (projectId: string) => Promise<ScanSummary>;
  worktreeOf: (projectId: string, itemId: string) => string | null;
}

/** Getting a ticket's branch in: whether agents may merge, a local merge without a remote, and a pull request. */
export class Landing {
  private readonly ctx: Context;
  private readonly store: CodeLinkStore;
  private readonly git: Git;
  private readonly defaults: StartDefaultsStore;
  private readonly words: LandingDeps["words"];
  private readonly notify: LandingDeps["notify"];
  private readonly reevaluate: LandingDeps["reevaluate"];
  private readonly scan: LandingDeps["scan"];
  private readonly worktreeOf: LandingDeps["worktreeOf"];

  constructor(deps: LandingDeps) {
    this.ctx = deps.ctx;
    this.store = deps.store;
    this.git = deps.git;
    this.defaults = deps.defaults;
    this.words = deps.words;
    this.notify = deps.notify;
    this.reevaluate = deps.reevaluate;
    this.scan = deps.scan;
    this.worktreeOf = deps.worktreeOf;
  }

  private currentLinks(projectId: string, itemId: string): CodeLinkView[] {
    return currentLinks(this.store, projectId, itemId);
  }

  /**
   * Read, not run: each installed coding agent's own permission settings for
   * gh pr merge, under the mode a headless run here would use.
   */
  async mergeChecks(projectId: string, repoId: string): Promise<MergeCheckView[]> {
    const agent = this.ctx.get("agent");
    if (!agent) return [];
    const views: MergeCheckView[] = [];
    for (const engine of agent.codeEngines()) {
      if (!(await engine.available().catch(() => ({ ok: false }))).ok) continue;
      views.push({ engine: engine.id, title: engine.title, check: await this.mergeCheck(projectId, repoId, engine.id, false) });
    }
    return views;
  }

  async allowMerge(projectId: string, repoId: string, engineId: string): Promise<MergeCheckView> {
    const engine = this.ctx.get("agent")?.codeEngines().find((e) => e.id === engineId);
    if (!engine) throw new Error(`unknown engine ${engineId}`);
    if (!engine.local?.commands?.allow) throw new Error(`${engine.title}'s settings cannot be changed from Tomrade — allow gh pr merge there yourself`);
    return { engine: engine.id, title: engine.title, check: await this.mergeCheck(projectId, repoId, engineId, true) };
  }

  private async mergeCheck(projectId: string, repoId: string, engineId: string, allow: boolean): Promise<CommandCheck | null> {
    const repo = this.ctx.repos.get(projectId, repoId);
    if (!repo) throw new Error(`unknown repository ${repoId}`);
    const engine = this.ctx.get("agent")?.codeEngines().find((e) => e.id === engineId);
    if (!engine) return null;
    const remembered = this.defaults.read();
    const permissionMode = remembered?.engine === engineId && remembered.permissionMode ? remembered.permissionMode : engine.permissionModes?.default;
    // Tomrade itself hands full access to the run, so no setting of the agent's can stop the command.
    const commands = engine.local?.commands;
    if (!commands) return permissionMode === FULL_ACCESS ? { state: "allowed", why: "bypass", mode: FULL_ACCESS } : null;
    const placement = this.ctx.repos.checkout(repo.remote);
    const opts = { cwd: placement.checkout ?? null, worktree: !placement.runInCheckout, ...(permissionMode ? { permissionMode } : {}) };
    return allow && commands.allow ? commands.allow(MERGE_COMMAND, opts) : commands.check(MERGE_COMMAND, opts);
  }

  /**
   * In a repository with no remote, merge the ticket's branch into the default
   * branch here and record that merge as the link's evidence, whatever its
   * message says. Only where nothing can be lost: the default branch checked out
   * with a clean tree, or not checked out at all (a temporary worktree). A
   * conflict is aborted. `agent`: asked by an agent, which needs agent merging on. `head`: only that commit.
   */
  async mergeLocal(projectId: string, itemId: string, opts: { agent?: boolean; head?: string } = {}): Promise<MergeLocalResult> {
    const w = this.words();
    const no = (message: string, cause: MergeCause): MergeLocalResult => ({ merged: false, sha: null, message, cause });
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) throw new Error(`unknown item ${itemId}`);
    const open = this.currentLinks(projectId, itemId).filter((l) => l.branch && !l.mergedSha);
    if (!open.length) return no(w("mergeNoBranch", { key: item.key }), "no-branch");
    if (open.length > 1) return no(w("mergeMany", { key: item.key }), "no-branch");
    const link = open[0]!;
    const repo = this.ctx.repos.get(projectId, link.repoId);
    if (!repo) return no(w("mergeNoBranch", { key: item.key }), "no-branch");
    const base = repo.defaultBranch;
    if (link.branch === base) return no(w("mergeNoBranch", { key: item.key }), "no-branch");
    const checkout = this.ctx.repos.checkout(repo.remote).checkout;
    if (!checkout || !fs.existsSync(checkout)) return no(w("mergeNoCheckout", { repo: repo.name }), "no-checkout");
    if (await new GitFolder(this.git, checkout).remoteUrl()) return no(w("mergeHasRemote", { repo: repo.name }), "no-pr");
    if (opts.agent && !this.store.repoState(projectId, repo.id)?.agentMerge) return no(w("mergeAgentOff", { repo: repo.name }), "policy");
    if (opts.head && (await this.branchTip(checkout, link.branch)) !== opts.head) return no(w("mergeMoved", { branch: link.branch }), "moved");
    // The commit itself where one is named: the branch may still move under the merge.
    const from = opts.head ?? link.branch;

    const list = await this.git(["worktree", "list", "--porcelain"], { cwd: checkout, ok: true });
    const holder = list.stdout.split("\n\n").map((block) => ({ path: /^worktree (.+)$/m.exec(block)?.[1], branch: /^branch (.+)$/m.exec(block)?.[1] })).find((b) => b.branch === `refs/heads/${base}`)?.path;
    let cwd = holder;
    let temporary: string | null = null;
    if (cwd) {
      const dirty = await this.git(["status", "--porcelain", "--untracked-files=no"], { cwd, ok: true });
      if (dirty.code !== 0 || dirty.stdout.trim()) return no(w("mergeDirty", { base, where: cwd }), "dirty");
    } else {
      temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-merge-"));
      cwd = path.join(temporary, "repo");
      const added = await this.git(["worktree", "add", "-q", cwd, base], { cwd: checkout, ok: true });
      if (added.code !== 0) {
        fs.rmSync(temporary, { recursive: true, force: true });
        return no(w("mergeFailed", { error: lastLine(added.stderr) }), "refused");
      }
    }
    try {
      const head = async () => (await this.git(["rev-parse", "HEAD"], { cwd: cwd! })).stdout.trim();
      let message: string;
      if ((await this.git(["merge-base", "--is-ancestor", from, "HEAD"], { cwd, ok: true })).code === 0) {
        message = w("mergeAlready", { branch: link.branch, base });
      } else {
        // The subject leads with the key, so the commit also reads as this ticket's on any later scan.
        const merged = await this.git(["merge", "--no-ff", "-m", `${item.key}: ${item.title}`, "-m", `Merge branch '${link.branch}'`, from], { cwd, ok: true });
        if (merged.code !== 0) {
          const conflicted = (await this.git(["diff", "--name-only", "--diff-filter=U"], { cwd, ok: true })).stdout.trim().split("\n").filter(Boolean);
          await this.git(["merge", "--abort"], { cwd, ok: true });
          return no(conflicted.length ? w("mergeConflict", { branch: link.branch, base, files: conflicted.join(", ") }) : w("mergeFailed", { error: lastLine(merged.stderr || merged.stdout) }), conflicted.length ? "conflict" : "refused");
        }
        message = "";
      }
      const sha = await head();
      this.store.patchLink(projectId, link.id, { mergedSha: sha, ahead: 0 });
      this.reevaluate(projectId, itemId, repo.id);
      this.notify(projectId);
      return { merged: true, sha, message: message || w("mergeDone", { branch: link.branch, base, sha: sha.slice(0, 7) }) };
    } finally {
      if (temporary) {
        await this.git(["worktree", "remove", "--force", cwd!], { cwd: checkout, ok: true });
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    }
  }

  /**
   * Land the ticket's current delivery on the person's word: the branch into the default branch here
   * when the repository has no remote, else its open pull request through gh. Never past what
   * GitHub allows: a refused merge comes back as its message, for the person to settle. With `head`,
   * nothing but that commit is merged.
   */
  async merge(projectId: string, itemId: string, opts: { head?: string } = {}): Promise<MergeResult> {
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) throw new Error(`unknown item ${itemId}`);
    const links = this.currentLinks(projectId, itemId).filter((l) => l.branch && !l.mergedSha && l.prState !== "merged");
    const link = primaryOf(links);
    const repo = link ? this.ctx.repos.get(projectId, link.repoId) : null;
    if (link && repo && this.store.repoState(projectId, repo.id)?.remote === "none") return this.mergeLocal(projectId, itemId, opts);
    return this.mergePr(projectId, itemId, opts);
  }

  private async branchTip(cwd: string, branch: string): Promise<string | null> {
    const tip = await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], { cwd, ok: true });
    return tip.code === 0 ? tip.stdout.trim() : null;
  }

  /** The commit `merge` would take right now, and the code link it is on: the pull request's own head, which the last scan may trail. Null when it cannot be read. */
  async mergeTip(projectId: string, itemId: string): Promise<{ linkId: string; head: string } | null> {
    const open = this.currentLinks(projectId, itemId).filter((l) => l.branch && !l.mergedSha && l.prState !== "merged");
    const link = primaryOf(open);
    const repo = link ? this.ctx.repos.get(projectId, link.repoId) : null;
    if (link && repo && this.store.repoState(projectId, repo.id)?.remote === "none") {
      const checkout = this.ctx.repos.checkout(repo.remote).checkout;
      const head = checkout && fs.existsSync(checkout) ? await this.branchTip(checkout, link.branch) : null;
      return head ? { linkId: link.id, head } : null;
    }
    const pr = open.find((l) => l.prUrl && l.prState === "open");
    const head = pr ? (await this.viewPr<{ headRefOid?: string }>(projectId, itemId, pr, "headRefOid"))?.headRefOid : null;
    return pr && head ? { linkId: pr.id, head } : null;
  }

  /** One field of a pull request, asked of gh now; null when it cannot be. */
  private async viewPr<T>(projectId: string, itemId: string, pr: CodeLinkView, field: string): Promise<T | null> {
    const repo = this.ctx.repos.get(projectId, pr.repoId);
    if (!pr.prUrl || !repo) return null;
    const cwd = this.worktreeOf(projectId, itemId) ?? this.ctx.repos.checkout(repo.remote).checkout;
    if (!cwd || !fs.existsSync(cwd) || !(await commandOk("gh"))) return null;
    try {
      const env = await this.ctx.github.environment(this.git, cwd);
      return JSON.parse(await exec("gh", ["pr", "view", pr.prUrl, "--json", field], cwd, env)) as T;
    } catch {
      return null;
    }
  }

  /** `gh pr merge` goes through on red or running checks where the branch is not protected, so whoever merges unattended asks here first. */
  async prChecks(projectId: string, itemId: string): Promise<PrChecks> {
    const open = this.currentLinks(projectId, itemId).filter((l) => l.branch && !l.mergedSha && l.prState !== "merged");
    const link = primaryOf(open);
    const repo = link ? this.ctx.repos.get(projectId, link.repoId) : null;
    if (link && repo && this.store.repoState(projectId, repo.id)?.remote === "none") return "none";
    const pr = open.find((l) => l.prUrl && l.prState === "open");
    const view = pr ? await this.viewPr<{ statusCheckRollup?: CheckRollup[] }>(projectId, itemId, pr, "statusCheckRollup") : null;
    return view ? rollupChecks(view.statusCheckRollup ?? []) : "unknown";
  }

  /** What the ticket's delivery changed, read from git; null when git no longer has it to show. `patch` stops at `maxBytes`. */
  async deliveryDiff(projectId: string, itemId: string, maxBytes = 30_000): Promise<{ stat: string; patch: string; lines: number } | null> {
    const link = primaryOf(this.currentLinks(projectId, itemId).filter((l) => l.branch));
    const repo = link ? this.ctx.repos.get(projectId, link.repoId) : null;
    if (!link || !repo) return null;
    const cwd = this.worktreeOf(projectId, itemId) ?? this.ctx.repos.checkout(repo.remote).checkout;
    if (!cwd || !fs.existsSync(cwd)) return null;
    const local = this.store.repoState(projectId, repo.id)?.remote === "none";
    const range = link.mergedSha ? [`${link.mergedSha}^1`, link.mergedSha] : [`${local ? "" : "origin/"}${repo.defaultBranch}...${link.branch}`];
    const stat = await this.git(["diff", "--stat", ...range], { cwd, ok: true });
    if (stat.code !== 0) return null;
    const patch = await this.git(["diff", ...range], { cwd, ok: true });
    const lines = patch.stdout.split("\n").filter((line) => /^[+-](?![+-]{2})/.test(line)).length;
    return { stat: stat.stdout.trim(), patch: patch.stdout.slice(0, maxBytes), lines };
  }

  /** Merge the ticket's open pull request with gh, by the first method the repository allows: squash, then merge commit, then rebase. */
  async mergePr(projectId: string, itemId: string, opts: { head?: string } = {}): Promise<MergeResult> {
    const w = this.words();
    const no = (message: string, cause: MergeCause): MergeResult => ({ merged: false, sha: null, message, cause });
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) throw new Error(`unknown item ${itemId}`);
    const open = this.currentLinks(projectId, itemId).filter((l) => l.branch && !l.mergedSha && l.prState !== "merged");
    if (!open.length) return no(w("mergeNoBranch", { key: item.key }), "no-branch");
    const link = open.find((l) => l.prUrl && l.prState === "open") ?? null;
    if (!link?.prUrl) return no(w("mergeNoPr", { key: item.key }), "no-pr");
    const repo = this.ctx.repos.get(projectId, link.repoId);
    if (!repo) return no(w("mergeNoBranch", { key: item.key }), "no-branch");
    const cwd = this.worktreeOf(projectId, itemId) ?? this.ctx.repos.checkout(repo.remote).checkout;
    if (!cwd || !fs.existsSync(cwd)) return no(w("mergeNoCheckout", { repo: repo.name }), "no-checkout");
    if (!(await commandOk("gh"))) return no(w("mergeNoGh"), "no-gh");
    const env = await this.ctx.github.environment(this.git, cwd);
    let method = "--squash";
    try {
      const allowed = JSON.parse(await exec("gh", ["repo", "view", "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"], cwd, env)) as Record<string, boolean>;
      method = allowed.squashMergeAllowed ? "--squash" : allowed.mergeCommitAllowed ? "--merge" : allowed.rebaseMergeAllowed ? "--rebase" : "--squash";
    } catch {
      // The repository's settings could not be read: squash is what the brief tells agents to use.
    }
    try {
      await exec("gh", ["pr", "merge", link.prUrl, method, ...(opts.head ? ["--match-head-commit", opts.head] : [])], cwd, env);
    } catch (err) {
      const error = lastLine(errorMessage(err)) || errorMessage(err);
      if (opts.head && /head branch was modified/i.test(error)) return no(w("mergeMoved", { branch: link.branch }), "moved");
      // GitHub names a conflict as "not mergeable"; everything else (checks, protection, reviews) stays with the person.
      return no(w("mergePrRefused", { pr: link.prUrl, error }), /not mergeable|conflict/i.test(error) ? "conflict" : "refused");
    }
    this.store.patchLink(projectId, link.id, { prState: "merged", lastSeenAt: Date.now() });
    this.reevaluate(projectId, itemId, repo.id);
    this.notify(projectId);
    // The merge commit and the default branch's new head are read from git, not guessed.
    void bestEffort(this.scan(projectId), this.ctx.logger, `code scan of ${projectId} after merging ${item.key}`);
    return { merged: true, sha: null, message: w("mergePrDone", { pr: link.prUrl, base: repo.defaultBranch }) };
  }

  /** Push the ticket's branch from its Tomrade worktree and open a pull request. Never from the user's own checkout, never the default branch. */
  async openPr(projectId: string, itemId: string): Promise<OpenPrResult> {
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) throw new Error(`unknown item ${itemId}`);
    const links = this.currentLinks(projectId, itemId).filter((l) => l.branch);
    const link = primaryOf(links);
    if (!link) return { pushed: false, url: null, created: false, message: `${item.key} has no branch yet` };
    const repo = this.ctx.repos.get(projectId, link.repoId);
    if (!repo) return { pushed: false, url: null, created: false, message: "the repository row is gone" };
    const state = this.store.repoState(projectId, repo.id);
    if (state && !state.agentPush) return { pushed: false, url: compareUrl(repo.remote, repo.defaultBranch, link.branch), created: false, message: `pushing from Tomrade is off for ${repo.name} — push ${link.branch} yourself` };
    if (link.branch === repo.defaultBranch) return { pushed: false, url: null, created: false, message: "never the default branch" };
    const cwd = this.worktreeOf(projectId, itemId);
    if (!cwd) return { pushed: false, url: compareUrl(repo.remote, repo.defaultBranch, link.branch), created: false, message: `no Tomrade worktree for ${link.branch} on this machine — push it from where you work` };
    if (!(await new GitFolder(this.git, cwd).remoteUrl())) return { pushed: false, url: null, created: false, message: `${repo.name} has no remote — merge ${link.branch} into ${repo.defaultBranch} in your checkout instead` };

    const pushed = await this.git(["push", "-q", "-u", "origin", `HEAD:refs/heads/${link.branch}`], { cwd, ok: true });
    if (pushed.code !== 0) return { pushed: false, url: null, created: false, message: `git push failed — check your credentials for ${repo.remote}` };

    // An empty repository has no default branch to open a pull request against:
    // the bootstrap's branch becomes it. Creating a branch from nothing is not
    // rewriting one, and it is what the bootstrap ticket exists to do.
    const remoteDefault = await this.git(["ls-remote", "--exit-code", "--heads", "origin", repo.defaultBranch], { cwd, ok: true });
    if (remoteDefault.code === 2) {
      const created = await this.git(["push", "-q", "origin", `HEAD:refs/heads/${repo.defaultBranch}`], { cwd, ok: true });
      if (created.code === 0) {
        this.store.patchLink(projectId, link.id, { lastSeenAt: Date.now() });
        void bestEffort(this.scan(projectId), this.ctx.logger, `code scan of ${projectId} after the push`);
        return { pushed: true, url: null, created: false, message: `${repo.name} had no ${repo.defaultBranch} yet — ${link.branch} became it, so this ticket counts as merged` };
      }
    }

    let url: string | null = null;
    let created = false;
    if (await commandOk("gh")) {
      const env = await this.ctx.github.environment(this.git, cwd);
      try {
        const out = await exec("gh", ["pr", "create", "--head", link.branch, "--base", repo.defaultBranch, "--title", `${item.key}: ${item.title}`, "--body", `${item.body ?? ""}\n\nRefs ${item.key}`.trim()], cwd, env);
        url = out.trim().split("\n").pop() ?? null;
        created = !!url;
      } catch {
        // Already open, most likely: find it rather than fail.
        try {
          url = (await exec("gh", ["pr", "view", link.branch, "--json", "url", "-q", ".url"], cwd, env)).trim() || null;
        } catch {
          url = null;
        }
      }
    }
    if (url) {
      const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]) || null;
      this.store.patchLink(projectId, link.id, { prUrl: url, prNumber: number, prState: "open", lastSeenAt: Date.now() });
      this.reevaluate(projectId, itemId, repo.id);
      return { pushed: true, url, created, message: created ? `opened ${url}` : `pull request already open: ${url}` };
    }
    const compare = compareUrl(repo.remote, repo.defaultBranch, link.branch);
    this.notify(projectId);
    return { pushed: true, url: compare, created: false, message: compare ? "branch pushed — open the pull request from the compare page" : "branch pushed — open the pull request on your forge" };
  }
}
