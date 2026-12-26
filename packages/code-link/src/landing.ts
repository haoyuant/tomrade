import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "cordis";
import type { CommandCheck } from "@tomradex/agent";
import { GitFolder, isWorktreeRoot, type Git } from "@tomradex/git";
import type { CodeWords } from "./words.js";
import type { StartDefaultsStore } from "./defaults.js";
import type { CodeLinkStore, CodeLinkView } from "./store.js";
import { commandOk, exec } from "./terminal.js";
import { holdsBranch } from "./held.js";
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
export type MergeCause = "conflict" | "dirty" | "no-branch" | "no-pr" | "no-checkout" | "no-gh" | "moved" | "refused" | "policy" | "checks";

/** What a pull request's checks say: `none` when nothing runs on it, `unknown` when they could not be read. */
export type PrChecks = "none" | "pending" | "passed" | "failed" | "unknown";

/** The checks, and the commit they ran on; null where there is no pull request or it could not be read. */
export interface PrStanding {
  checks: PrChecks;
  head: string | null;
  /** GitHub could not be asked just now: worth another look, where any other `unknown` is an answer. */
  unread?: true;
  /** Nothing is red or running, on a commit first seen only just now: GitHub may not have listed all its checks, or any, yet. */
  early?: true;
}

/** Which commit a merge is for. */
export interface MergeOptions {
  /** The one whose checks were read; nothing newer is merged. */
  head?: string | null;
  /** Merge what the agent just handed over, as the person asked for beforehand: there is no earlier look to hold it to. */
  handedOver?: boolean;
}

/** What gh says when asking again would get the same answer: no sign-in, no access, no such pull request. */
const DEFINITE = /auth login|HTTP 40[134]\b|not accessible|could not resolve to an? /i;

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
  /** How long after a commit is first seen its list of checks counts as whole. */
  listedMs: number;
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
  private readonly listedMs: number;
  /** Since when each pull request is seen at its commit, by code link. */
  private readonly firstSeen = new Map<string, { head: string; at: number }>();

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
    this.listedMs = deps.listedMs;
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
   * conflict is aborted. `agent`: asked by an agent, which needs agent merging on.
   */
  async mergeLocal(projectId: string, itemId: string, opts: { agent?: boolean; head?: string | null } = {}): Promise<MergeLocalResult> {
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

    if (opts.head) {
      const tip = (await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${link.branch}`], { cwd: checkout, ok: true })).stdout.trim();
      if (tip !== opts.head) return no(w("mergePrMoved", { pr: link.branch, sha: tip.slice(0, 7) }), "moved");
    }
    const from = opts.head ?? link.branch;
    const list = await this.git(["worktree", "list", "--porcelain"], { cwd: checkout, ok: true });
    const holder = list.stdout.split("\n\n").map((block) => ({ path: /^worktree (.+)$/m.exec(block)?.[1], branch: /^branch (.+)$/m.exec(block)?.[1] })).find((b) => b.branch === `refs/heads/${base}`)?.path;
    // A folder deleted by hand still holds the branch to git, whose refusal below names it.
    let cwd = holder && fs.existsSync(holder) ? holder : undefined;
    let temporary: string | null = null;
    if (cwd) {
      if (!(await holdsBranch(this.git, checkout, cwd, base))) return no(w("mergeBroken", { base, where: cwd, checkout }), "refused");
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
   * GitHub allows: a refused merge comes back as its message, for the person to settle.
   */
  async merge(projectId: string, itemId: string, opts: MergeOptions = {}): Promise<MergeResult> {
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) throw new Error(`unknown item ${itemId}`);
    const links = this.currentLinks(projectId, itemId).filter((l) => l.branch && !l.mergedSha && l.prState !== "merged");
    const link = primaryOf(links);
    const repo = link ? this.ctx.repos.get(projectId, link.repoId) : null;
    if (link && repo && this.store.repoState(projectId, repo.id)?.remote === "none") return this.mergeLocal(projectId, itemId, { head: opts.head });
    return this.mergePr(projectId, itemId, opts);
  }

  /** `gh pr merge` goes through on red or running checks where the branch is not protected, so whoever merges unattended asks here first. */
  async prStanding(projectId: string, itemId: string): Promise<PrStanding> {
    const only = (checks: PrChecks): PrStanding => ({ checks, head: null });
    const open = this.currentLinks(projectId, itemId).filter((l) => l.branch && !l.mergedSha && l.prState !== "merged");
    const link = primaryOf(open);
    const repo = link ? this.ctx.repos.get(projectId, link.repoId) : null;
    if (link && repo && this.store.repoState(projectId, repo.id)?.remote === "none") return only("none");
    const pr = open.find((l) => l.prUrl && l.prState === "open");
    const prRepo = pr ? this.ctx.repos.get(projectId, pr.repoId) : null;
    if (!pr?.prUrl || !prRepo) return only("unknown");
    const cwd = this.worktreeOf(projectId, itemId) ?? this.ctx.repos.checkout(prRepo.remote).checkout;
    if (!cwd || !fs.existsSync(cwd) || !(await commandOk("gh"))) return only("unknown");
    try {
      const env = await this.ctx.github.environment(this.git, cwd);
      const view = JSON.parse(await exec("gh", ["pr", "view", pr.prUrl, "--json", "statusCheckRollup,headRefOid"], cwd, env)) as { statusCheckRollup?: CheckRollup[]; headRefOid?: string };
      const head = view.headRefOid;
      if (!head) return only("unknown");
      const checks = rollupChecks(view.statusCheckRollup ?? []);
      const early = this.early(pr.id, head);
      return { checks, head, ...(early && (checks === "none" || checks === "passed") ? { early } : {}) };
    } catch (err) {
      return { ...only("unknown"), ...(DEFINITE.test(errorMessage(err)) ? {} : { unread: true }) };
    }
  }

  private early(linkId: string, head: string): boolean {
    const now = Date.now();
    const seen = this.firstSeen.get(linkId);
    const at = seen?.head === head ? seen.at : now;
    this.firstSeen.set(linkId, { head, at });
    return now - at < this.listedMs;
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

  /** The pull request head a person's merge is for, by code link: the one handed over, or a newer one they were told of. A scan never moves it. */
  private readonly offeredHeads = new Map<string, string>();
  private readonly offering = new Map<string, Promise<void>>();

  /** This link's pull request was just handed over: a merge the person asks for is for the commit it is at now. */
  handedOver(projectId: string, link: CodeLinkView): void {
    const repo = this.ctx.repos.get(projectId, link.repoId);
    if (!link.prUrl || link.prState !== "open" || !repo) return;
    // Until it is read, the commit of an earlier hand-over is not this one's.
    this.offeredHeads.delete(link.id);
    const url = link.prUrl;
    const read = async () => {
      const cwd = this.worktreeOf(projectId, link.itemId) ?? this.ctx.repos.checkout(repo.remote).checkout;
      if (!cwd || !fs.existsSync(cwd) || !(await commandOk("gh"))) return;
      const head = await this.headOf(url, cwd, await this.ctx.github.environment(this.git, cwd));
      // A later hand-over has a read of its own.
      if (this.offering.get(link.id) === settled) this.offeredHeads.set(link.id, head);
    };
    const settled: Promise<void> = bestEffort(read(), this.ctx.logger, `the commit of ${url}`).then(() => {
      if (this.offering.get(link.id) === settled) this.offering.delete(link.id);
    });
    this.offering.set(link.id, settled);
  }

  private async headOf(url: string, cwd: string, env: Record<string, string>): Promise<string> {
    const { headRefOid } = JSON.parse(await exec("gh", ["pr", "view", url, "--json", "headRefOid"], cwd, env)) as { headRefOid?: string };
    if (!headRefOid) throw new Error("gh named no commit");
    return headRefOid;
  }

  /**
   * Merge the ticket's open pull request with gh, by the first method the repository allows: squash, then merge commit,
   * then rebase. Always one named commit: the one asked for, else the pull request's head as long as it is the one
   * handed over, or, where that is not known, the one last scanned. Without a commit to name, nothing is merged.
   */
  async mergePr(projectId: string, itemId: string, opts: MergeOptions = {}): Promise<MergeResult> {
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
    const url = link.prUrl;
    const moved = (to: string) => {
      // An auto run tells nobody: the person's own merge is still for what they were offered.
      if (opts.head === undefined) this.offeredHeads.set(link.id, to);
      return no(w("mergePrMoved", { pr: url, sha: to.slice(0, 7) }), "moved");
    };
    const unread = (error: string) => no(w("mergePrNoHead", { pr: url, error }), "refused");
    let head: string;
    if (opts.head !== undefined) {
      if (!opts.head) return unread("-");
      head = opts.head;
    } else {
      while (this.offering.has(link.id)) await this.offering.get(link.id);
      try {
        head = await this.headOf(url, cwd, env);
      } catch (err) {
        return unread(lastLine(errorMessage(err)));
      }
      const offered = this.offeredHeads.get(link.id) ?? link.headSha;
      if (!opts.handedOver && offered && offered !== head) return moved(head);
    }
    let method = "--squash";
    try {
      const allowed = JSON.parse(await exec("gh", ["repo", "view", "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"], cwd, env)) as Record<string, boolean>;
      method = allowed.squashMergeAllowed ? "--squash" : allowed.mergeCommitAllowed ? "--merge" : allowed.rebaseMergeAllowed ? "--rebase" : "--squash";
    } catch {
      // The repository's settings could not be read: squash is what the brief tells agents to use.
    }
    try {
      await exec("gh", ["pr", "merge", link.prUrl, method, "--match-head-commit", head], cwd, env);
    } catch (err) {
      const error = lastLine(errorMessage(err)) || errorMessage(err);
      // Read again rather than told from gh's words: a protected branch refuses newer commits before comparing them.
      const now = await this.headOf(url, cwd, env).catch(() => head);
      if (now !== head) return moved(now);
      // GitHub names a conflict as "not mergeable"; everything else (checks, protection, reviews) stays with the person.
      return no(w("mergePrRefused", { pr: link.prUrl, error }), /not mergeable|conflict/i.test(error) ? "conflict" : "refused");
    }
    this.offeredHeads.delete(link.id);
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
    // Pushing HEAD from a folder that lost its `.git` would push the repository around it. A conversation runs in a worktree of Tomrade's, or in the checkout or a subfolder of it, which is no root.
    const root = this.ctx.repos.worktreesDir();
    const inside = root ? path.relative(root, cwd) : "";
    const own = !!inside && !inside.startsWith("..") && !path.isAbsolute(inside);
    if (own ? !(await isWorktreeRoot(this.git, cwd)) : await this.ctx.repos.checkoutAstray(repo.remote)) return { pushed: false, url: null, created: false, message: `nothing was pushed: git no longer works on ${repo.name} in ${cwd}, its .git is probably missing or broken` };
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
      const pr = { prUrl: url, prNumber: number, prState: "open" as const, lastSeenAt: Date.now() };
      this.store.patchLink(projectId, link.id, pr);
      this.handedOver(projectId, { ...link, ...pr });
      this.reevaluate(projectId, itemId, repo.id);
      return { pushed: true, url, created, message: created ? `opened ${url}` : `pull request already open: ${url}` };
    }
    const compare = compareUrl(repo.remote, repo.defaultBranch, link.branch);
    this.notify(projectId);
    return { pushed: true, url: compare, created: false, message: compare ? "branch pushed — open the pull request from the compare page" : "branch pushed — open the pull request on your forge" };
  }
}
