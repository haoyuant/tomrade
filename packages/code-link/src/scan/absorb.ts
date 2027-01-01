import fs from "node:fs";
import path from "node:path";
import type { Context } from "cordis";
import type { Author, Item, Repo } from "@tomradex/domain";
import type { Git } from "@tomradex/git";
import { deliveredKeys, keysInText, parseBranch, subjectPr } from "../keys.js";
import { githubPull, type ForgePull } from "../forge.js";
import { decide, UNSETTLED, type Decision, type Evidence } from "../rules.js";
import { checkedOutBranches, GitMemo, scanRepo, uncommittedBranches, type MergedCommit, type ScanResult, type ScannedBranch } from "../scanner.js";
import type { Sessions } from "../sessions.js";
import type { CodeLinkStore, CodeLinkView, ProposalView, SessionView } from "../store.js";
import { errorMessage } from "@tomradex/contracts";
import { followDefault } from "./follow.js";

/** Who the scanner writes as. Evidence from git is not a person's decision, and it is not a model's either. */
export const AUTHOR: Author = "sync:git";

/** How a proposal from another ticket's merge that names this one in passing begins. */
export const LANDED_ELSEWHERE = "commits landed through ";

const BEFORE_DONE: ReadonlySet<string> = new Set(["backlog", "todo", "doing", "verifying"]);

const realPath = (dir: string): string => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
};

const hasLiveSession = (sessions: SessionView[]): boolean =>
  sessions.some((s) => s.mode === "terminal" || s.state === "running" || s.state === "waiting" || s.state === "error");

/** A branch that names a ticket the project does not have, or a ticket in another project. */
export interface UnlinkedBranch {
  repoId: string;
  repoName: string;
  branch: string;
  keyNum: number | null;
  sha: string;
  committedAt: number;
}

/** A branch with commits the default branch lacks and no ticket holding it, whether or not its name follows the template. */
export interface UnmergedBranch extends UnlinkedBranch {
  ahead: number;
  behind: number;
}

export interface ScanSummary {
  repos: number;
  scanned: number;
  offline: number;
  links: number;
  /** Tickets whose status the evidence moved. */
  changed: number;
  /** Proposals and flags raised. */
  proposals: number;
  skipped: { repoId: string; reason: string }[];
}


/** The link the ticket is judged and shown by: an open pull request first, else the branch that moved last. */
export function primaryOf(links: CodeLinkView[]): CodeLinkView | null {
  if (!links.length) return null;
  return [...links].sort((a, b) => {
    const open = Number(b.prState === "open") - Number(a.prState === "open");
    if (open) return open;
    const pr = Number(b.prNumber !== null) - Number(a.prNumber !== null);
    if (pr) return pr;
    const branch = Number(!!b.branch) - Number(!!a.branch);
    if (branch) return branch;
    return (b.headAt ?? 0) - (a.headAt ?? 0);
  })[0]!;
}

const isMerged = (l: CodeLinkView): boolean => !!l.mergedSha || l.prState === "merged";
/** Left behind, not waiting: a pull request closed unmerged, or a bare branch with nothing on it. */
const isAbandoned = (l: CodeLinkView): boolean =>
  !l.mergedSha && (l.prState === "closed" || (l.prNumber === null && !l.prUrl && !l.prState && l.ahead === 0));

/** A bare branch with commits of its own: no pull request says what becomes of them. */
const isBare = (l: CodeLinkView): boolean => !!l.branch && !l.mergedSha && l.prNumber === null && !l.prUrl && !l.prState && l.ahead > 0;

/**
 * A delivery is merged once something merged and every other link merged too or was abandoned. A branch with
 * uncommitted work (`underway`) is not abandoned while nothing in its repository has merged: that repository's
 * part has yet to land. A backup, draft or trial branch beside what merged in its repository (`leftover`) is passed over.
 */
export function deliveryMerged(links: CodeLinkView[], underway: (link: CodeLinkView) => boolean = () => false, leftover: (link: CodeLinkView) => boolean = () => false): boolean {
  const landed = new Set(links.filter(isMerged).map((l) => l.repoId));
  return landed.size > 0 && links.every((l) => isMerged(l) || (isAbandoned(l) && (landed.has(l.repoId) || !underway(l))) || (landed.has(l.repoId) && isBare(l) && leftover(l)));
}

const signature = (kind: string, to: string | null, reason: string): string => `${kind}|${to ?? ""}|${reason}`;

/** A merge commit shows in the scan itself; a fast-forward only as the head this link last saw ahead of the default branch now sitting inside it. */
const landed = (b: ScannedBranch, was: CodeLinkView | undefined): boolean => b.merged || (b.contained && !!was && was.headSha === b.sha && was.ahead > 0);

/** The links of a ticket's current delivery. */
export function currentLinks(store: CodeLinkStore, projectId: string, itemId: string): CodeLinkView[] {
  const delivery = store.currentDelivery(projectId, itemId);
  return delivery ? store.links(projectId, itemId).filter((link) => link.delivery === delivery.sequence) : [];
}

/** What one pass made of a bare branch beside merged work, and the facts it went by. */
type Weighed = Map<string, { by: string; is: "leftover" | "unsure" }>;

const weighedBy = (link: CodeLinkView, links: CodeLinkView[]): string => [link.headSha, link.source, ...links.filter((l) => l.repoId === link.repoId && isMerged(l)).map((l) => l.id).sort()].join("|");

export interface GitScanDeps {
  ctx: Context;
  store: CodeLinkStore;
  sessions: Sessions;
  git: Git;
  config: { fetch: boolean };
  pulls: (repo: string, number: number, cwd: string | null) => Promise<ForgePull | null>;
  notify: (projectId: string) => void;
  prefixOf: (projectId: string) => string;
  archiveCompletedSessions: (projectId: string) => void;
  superseded: (projectId: string, session: SessionView) => boolean;
}

/**
 * Git scan → ticket status: each repository's branches and default-branch
 * commits become links, and every ticket they touch is judged again — moved
 * forward, or a proposal raised for a person.
 */
export class GitScan {
  readonly unlinkedByProject = new Map<string, UnlinkedBranch[]>();
  readonly unmergedByProject = new Map<string, UnmergedBranch[]>();
  readonly scannedAt = new Map<string, number>();
  readonly inFlight = new Map<string, Promise<ScanSummary>>();
  /** Per repository, the ticket branches with uncommitted changes in a worktree, as the last scan saw them. */
  private readonly uncommitted = new Map<string, Set<string>>();
  /** git's answers about fixed commits, kept between passes: a repository whose refs did not move is read in a few calls. */
  private readonly memo = new GitMemo();
  private readonly ctx: Context;
  private readonly store: CodeLinkStore;
  private readonly sessions: Sessions;
  private readonly git: Git;
  private readonly config: { fetch: boolean };
  private readonly pulls: GitScanDeps["pulls"];
  private readonly notify: GitScanDeps["notify"];
  private readonly prefixOf: GitScanDeps["prefixOf"];
  private readonly archiveCompletedSessions: GitScanDeps["archiveCompletedSessions"];
  private readonly superseded: GitScanDeps["superseded"];

  constructor(deps: GitScanDeps) {
    this.ctx = deps.ctx;
    this.store = deps.store;
    this.sessions = deps.sessions;
    this.git = deps.git;
    this.config = deps.config;
    this.pulls = deps.pulls;
    this.notify = deps.notify;
    this.prefixOf = deps.prefixOf;
    this.archiveCompletedSessions = deps.archiveCompletedSessions;
    this.superseded = deps.superseded;
  }

  private currentLinks(projectId: string, itemId: string): CodeLinkView[] {
    return currentLinks(this.store, projectId, itemId);
  }

  /**
   * A bare branch as this pass weighed it. Nothing outlives the pass: a judgment made without one (a claim, a pull
   * request just linked or merged) leaves the branch in the way, and the next scan settles it.
   */
  private bareIs(projectId: string, link: CodeLinkView, links: CodeLinkView[], weighed: Weighed): "leftover" | "unsure" | "busy" | null {
    const seen = weighed.get(link.id);
    if (!seen || seen.by !== weighedBy(link, links)) return null;
    return hasLiveSession(this.sessionsOn(projectId, link, true)) ? "busy" : seen.is;
  }

  private sessionsOn(projectId: string, link: CodeLinkView, live: boolean): SessionView[] {
    return this.store.sessions(projectId, { itemId: link.itemId, ...(live ? { live } : { delivery: link.delivery }) }).filter((s) => s.branch === link.branch && s.repoId === link.repoId);
  }

  private readonly underway = (link: CodeLinkView): boolean => !!link.branch && !!this.uncommitted.get(link.repoId)?.has(link.branch);

  /** Repoint every checkout still naming a Hub helper at the userData one. Idempotent, so a later scan catches one that appears late. */
  async migrateCredentialHelpers(projectId: string): Promise<void> {
    for (const repo of this.ctx.repos.list(projectId)) {
      const checkout = this.ctx.repos.checkout(repo.remote).checkout;
      if (!checkout || !fs.existsSync(checkout) || (await this.ctx.repos.checkoutAstray(repo.remote))) continue;
      try {
        await this.ctx.github.migrateHelper(this.git, checkout);
      } catch (err) {
        this.ctx.logger.warn(`credential helper migration for ${checkout} failed: ${errorMessage(err)}`);
      }
    }
  }

  /** One scan per project at a time; a second caller gets the running one. */
  scan(projectId: string): Promise<ScanSummary> {
    const running = this.inFlight.get(projectId);
    if (running) return running;
    const job = this.doScan(projectId).finally(() => this.inFlight.delete(projectId));
    this.inFlight.set(projectId, job);
    return job;
  }

  /** A pass that sees a change made just now: it waits out a running pass, which may have started before the change. */
  rescan(projectId: string): Promise<ScanSummary> {
    const running = this.inFlight.get(projectId);
    return (running ? running.catch(() => undefined) : Promise.resolve()).then(() => this.scan(projectId));
  }


  /**
   * What a scan can write, in one line: its links, proposals, repositories' state, deliveries and sessions' last
   * commits. Agents' hooks write sessions on the same connection meanwhile; their activity is not counted.
   */
  private footprint(projectId: string): string {
    const row = this.ctx.db.for(projectId).prepare(
      `SELECT (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM plugin_code_link_links WHERE project_id = @p) AS links,
              (SELECT count(*) || ':' || coalesce(max(created_at), 0) || ':' || coalesce(max(resolved_at), 0) || ':' || sum(state = 'open') FROM plugin_code_link_proposals WHERE project_id = @p) AS proposals,
              (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM plugin_code_link_repos WHERE project_id = @p) AS repos,
              (SELECT count(*) || ':' || coalesce(max(seen_at), 0) FROM plugin_code_link_repo_seen WHERE project_id = @p) AS seen,
              (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM deliveries WHERE project_id = @p) AS deliveries,
              (SELECT coalesce(max(last_commit_at), 0) FROM plugin_code_link_sessions WHERE project_id = @p) AS commits`
    ).get({ p: projectId });
    return JSON.stringify(row);
  }

  private async doScan(projectId: string): Promise<ScanSummary> {
    const firstScan = !this.scannedAt.has(projectId);
    const before = this.footprint(projectId);
    const unlinkedBefore = JSON.stringify(this.unlinkedByProject.get(projectId) ?? []);
    this.archiveCompletedSessions(projectId);
    const summary: ScanSummary = { repos: 0, scanned: 0, offline: 0, links: 0, changed: 0, proposals: 0, skipped: [] };
    const prefix = this.prefixOf(projectId);
    try {
      await this.ctx.repos.adoptOrigins(projectId);
    } catch (err) {
      this.ctx.logger.warn(`adopting new origins in ${projectId} failed: ${errorMessage(err)}`);
    }
    const repos = this.ctx.repos.list(projectId);
    summary.repos = repos.length;
    // Which ticket each key number is, read once a pass; a ticket is read whole only when a branch names it.
    const keyed = new Map((this.ctx.db.for(projectId).prepare("SELECT key_num AS n, id FROM items WHERE project_id = ?").all(projectId) as { n: number; id: string }[]).map((r) => [r.n, r.id]));
    const unlinked: UnlinkedBranch[] = [];
    const unmerged: UnmergedBranch[] = [];
    const now = Date.now();
    await this.migrateCredentialHelpers(projectId);
    // Read before any repository is judged: one repository's merge waits on another's uncommitted work.
    const awaited = this.awaitedBranches(projectId, repos, prefix);
    const astray = new Set<string>();
    const weighed: Weighed = new Map();
    for (const repo of repos) {
      const checkout = this.ctx.repos.checkout(repo.remote).checkout;
      if (await this.ctx.repos.checkoutAstray(repo.remote)) astray.add(repo.id);
      if (awaited && checkout && fs.existsSync(checkout) && !astray.has(repo.id)) this.uncommitted.set(repo.id, await uncommittedBranches(this.git, checkout, awaited));
      else this.uncommitted.delete(repo.id);
    }
    for (const repo of repos) {
      const placement = this.ctx.repos.checkout(repo.remote);
      if (!placement.checkout || !fs.existsSync(placement.checkout) || astray.has(repo.id)) {
        const reason = astray.has(repo.id) ? `${placement.checkout} is no longer a checkout of ${repo.name}: its .git is probably missing or broken` : "no checkout on this machine";
        if (astray.has(repo.id)) this.ctx.logger.warn(`not scanned: ${reason}`);
        summary.skipped.push({ repoId: repo.id, reason });
        if (!this.store.repoState(projectId, repo.id)) this.store.upsertRepoState(projectId, repo.id, {});
        // Nothing here can be read from git, but GitHub can still say what became of its pull requests.
        const outcome = await this.settlePulls(projectId, repo, undefined, weighed);
        this.releaseMerged(projectId, repo.id);
        summary.changed += outcome.changed;
        summary.proposals += outcome.proposals;
        continue;
      }
      const before = this.store.repoState(projectId, repo.id);
      let result: ScanResult;
      try {
        result = await scanRepo(this.git, placement.checkout, { defaultBranch: repo.defaultBranch, prefix, sinceSha: before?.scannedSha ?? null, fetch: this.config.fetch, memo: this.memo });
      } catch (err) {
        summary.skipped.push({ repoId: repo.id, reason: errorMessage(err) });
        continue;
      }
      summary.scanned += 1;
      if (result.offline) summary.offline += 1;
      this.store.upsertRepoState(projectId, repo.id, {
        readiness: result.readiness,
        remote: result.remote,
        remoteDetail: result.remote === "unreachable" ? result.remoteDetail : null,
        remoteAt: result.remote === "ok" ? now : (before?.remoteAt ?? null),
        hasBrief: result.hasBrief,
        manifests: result.manifests,
        summary: result.summary,
        scannedSha: result.defaultSha,
        defaultSha: result.defaultSha,
        scannedAt: now
      });
      if (result.remote === "ok") {
        for (const session of this.store.sessions(projectId, { live: true })) {
          if (session.repoId === repo.id && session.blocked === "credentials") this.store.patchSession(projectId, session.id, { blocked: null, state: "idle", activity: null });
        }
      }
      const outcome = await this.absorb(projectId, repo, result, before?.autoDone ?? true, now, unlinked, keyed, weighed);
      const held = new Set(this.store.linksForRepo(projectId, repo.id).map((l) => l.branch));
      for (const b of result.branches) if (b.ahead > 0 && !held.has(b.name)) unmerged.push({ repoId: repo.id, repoName: repo.name, branch: b.name, keyNum: b.keyNum, sha: b.sha, committedAt: b.committedAt, ahead: b.ahead, behind: b.behind });
      this.releaseMerged(projectId, repo.id);
      summary.links += outcome.links;
      summary.changed += outcome.changed;
      summary.proposals += outcome.proposals;
      // What was just fetched reaches the person's own checkout too, where they said it may and nothing is lost.
      if (result.remote === "ok" && placement.pullDefault) {
        try {
          const followed = await followDefault(this.git, placement.checkout, repo.defaultBranch, (dir) => this.atWork(dir));
          if (followed === "moved") this.ctx.logger.info(`${repo.name}: ${repo.defaultBranch} in ${placement.checkout} fast-forwarded to origin/${repo.defaultBranch}`);
        } catch (err) {
          this.ctx.logger.warn(`${repo.name}: ${repo.defaultBranch} could not follow origin: ${errorMessage(err)}`);
        }
      }
    }
    for (const item of this.closable(projectId)) this.closeEmptyScannedDelivery(projectId, item, now);
    this.unlinkedByProject.set(projectId, unlinked);
    this.unmergedByProject.set(projectId, unmerged);
    this.scannedAt.set(projectId, now);
    // A pass that found nothing new tells no one: every window would read the project's tickets and threads again.
    if (firstScan || this.footprint(projectId) !== before || JSON.stringify(unlinked) !== unlinkedBefore) this.notify(projectId);
    return summary;
  }

  /**
   * The ticket branches whose uncommitted work can hold a delivery open: an unsettled ticket's own, or linked to one.
   * Null when all the work is in one repository, which waits on no other. A repository taken out of the project
   * still counts while a ticket has a link there.
   */
  private awaitedBranches(projectId: string, repos: Repo[], prefix: string): ((branch: string) => boolean) | null {
    const rows = this.ctx.db.for(projectId).prepare(
      `SELECT i.key_num AS keyNum, l.repo_id AS repoId, l.branch AS branch FROM items i
       LEFT JOIN plugin_code_link_links l ON l.project_id = i.project_id AND l.item_id = i.id
       WHERE i.project_id = ? AND (i.status NOT IN ('done', 'cancelled')
         OR EXISTS (SELECT 1 FROM deliveries d WHERE d.project_id = i.project_id AND d.item_id = i.id AND d.state = 'active'))`
    ).all(projectId) as { keyNum: number; repoId: string | null; branch: string | null }[];
    if (new Set([...repos.map((r) => r.id), ...rows.flatMap((r) => r.repoId ?? [])]).size < 2) return null;
    const keys = new Set(rows.map((r) => r.keyNum));
    const linked = new Set(rows.map((r) => r.branch));
    return (branch) => {
      const keyNum = parseBranch(branch, prefix);
      return keyNum !== null && (keys.has(keyNum) || linked.has(branch));
    };
  }

  /** Whether an agent is running in that folder right now, in any open project: a session only open there is not. */
  private atWork(dir: string): boolean {
    const here = realPath(dir);
    return this.ctx.db.openIds().some((projectId) =>
      this.store.sessions(projectId, { live: true }).some((session) => {
        const where = session.worktree ?? session.cwd;
        if (session.state !== "running" || !where) return false;
        const inside = path.relative(here, realPath(where));
        return !inside.startsWith("..") && !path.isAbsolute(inside);
      })
    );
  }

  /** Turn one repository's scan into links, then judge every ticket the repository touches. */
  private async absorb(projectId: string, repo: Repo, result: ScanResult, autoDone: boolean, now: number, unlinked: UnlinkedBranch[], keyed: Map<number, string>, weighed: Weighed): Promise<{ links: number; changed: number; proposals: number }> {
    const ticketOf = (keyNum: number) => {
      const id = keyed.get(keyNum);
      return id ? this.ctx.items.get(projectId, id) : null;
    };
    const previous = new Map(this.store.linksForRepo(projectId, repo.id).map((l) => [l.id, l]));
    const seen = new Set<string>();
    const touched = new Set<string>(previous.size ? [...previous.values()].map((l) => l.itemId) : []);
    let links = 0;

    for (const b of result.branches) {
      for (const keyNum of b.keyNums) {
        const item = ticketOf(keyNum);
        if (!item) {
          unlinked.push({ repoId: repo.id, repoName: repo.name, branch: b.name, keyNum, sha: b.sha, committedAt: b.committedAt });
          continue;
        }
        const sameBranch = [...previous.values()].filter((link) => link.itemId === item.id && link.branch === b.name).sort((a, z) => z.delivery - a.delivery);
        const active = this.store.activeDelivery(projectId, item.id);
        const current = active ? sameBranch.find((link) => link.delivery === active.sequence) : undefined;
        const unchangedHistory = !current ? sameBranch.find((link) => link.headSha === b.sha) : undefined;
        const target = current ?? unchangedHistory;
        // A recreated branch is not a request to reopen a closed ticket.
        if (!target && (item.status === "done" || item.status === "cancelled")) continue;
        const merged = landed(b, target);
        const link = target
          ? this.store.patchLink(projectId, target.id, {
              headSha: b.sha,
              headAt: b.committedAt,
              ahead: b.ahead,
              behind: b.behind,
              mergedSha: merged ? (target.mergedSha ?? result.defaultSha) : undefined,
              lastSeenAt: now
            })
          : this.store.upsertLink(
              projectId,
              { itemId: item.id, repoId: repo.id, branch: b.name },
              { headSha: b.sha, headAt: b.committedAt, ahead: b.ahead, behind: b.behind, mergedSha: merged ? result.defaultSha : undefined, lastSeenAt: now }
            );
        if (merged && link.prState === "open") this.store.patchLink(projectId, link.id, { prState: "merged" });
        if (link.delivery === this.store.activeDelivery(projectId, item.id)?.sequence) seen.add(link.id);
        touched.add(item.id);
        links += 1;
        // A branch with commits is a session's heartbeat too.
        for (const s of this.store.sessions(projectId, { itemId: item.id, delivery: link.delivery, live: true })) if (s.branch === b.name && (s.lastCommitAt ?? 0) < b.committedAt) this.store.patchSession(projectId, s.id, { lastCommitAt: b.committedAt });
      }
    }

    // A branch the scan once linked for a mention (another ticket's branch, a commit naming this one in passing)
    // is not this ticket's work; left in, its unmerged commits hold "every link merged" open for good.
    for (const l of previous.values()) {
      if (seen.has(l.id) || l.source !== "scan" || !l.branch || l.mergedSha || l.prNumber !== null || l.prUrl || l.prState || l.threadId) continue;
      const b = result.branches.find((x) => x.name === l.branch);
      const item = this.ctx.items.get(projectId, l.itemId);
      if (!b || b.ahead === 0 || !item || b.keyNums.includes(item.keyNum)) continue;
      if (l.delivery !== this.store.activeDelivery(projectId, item.id)?.sequence) continue;
      if (this.store.sessions(projectId, { itemId: item.id, delivery: l.delivery }).some((session) => session.branch === l.branch)) continue;
      this.store.removeLink(projectId, l.id);
      touched.add(item.id);
    }

    // A branch linked by hand under a name the template does not know is still one of ours.
    for (const l of previous.values()) {
      if (l.source !== "manual" || seen.has(l.id) || !l.branch) continue;
      const b = result.branches.find((x) => x.name === l.branch);
      if (!b) continue;
      const merged = landed(b, l);
      this.store.patchLink(projectId, l.id, { headSha: b.sha, headAt: b.committedAt, ahead: b.ahead, behind: b.behind, mergedSha: merged ? result.defaultSha : undefined, ...(merged && l.prState === "open" ? { prState: "merged" } : {}), lastSeenAt: now });
      seen.add(l.id);
    }

    // A branch deleted after its merge, or one whose ticket commits landed through
    // another branch, never reads as merged above: settle it from the commits it
    // last pointed at, which stay in the clone after a prune.
    if (result.defaultSha) {
      const prefix = this.prefixOf(projectId);
      const cwd = this.ctx.repos.checkout(repo.remote).checkout!;
      for (const l of previous.values()) {
        if (seen.has(l.id) || l.mergedSha || !l.branch || !l.headSha || l.ahead === 0) continue;
        const item = this.ctx.items.get(projectId, l.itemId);
        if (!item || l.delivery !== this.store.activeDelivery(projectId, item.id)?.sequence) continue;
        const sha = result.branches.find((b) => b.name === l.branch)?.sha ?? l.headSha;
        const stdout = await this.memo.once([cwd, "ahead", result.defaultSha, sha].join("\u0000"), async () => {
          const log = await this.git(["log", "--format=%s%x1f%b%x1e", `${result.defaultSha}..${sha}`], { cwd, ok: true });
          return log.code === 0 ? log.stdout : undefined;
        });
        if (stdout === undefined) continue;
        // A branch named for the ticket is all its work; one found by commit keys owes only the commits naming it.
        const pending = parseBranch(l.branch, prefix) === item.keyNum ? !!stdout.trim() : keysInText(stdout, prefix).includes(item.keyNum);
        if (pending) continue;
        this.store.patchLink(projectId, l.id, { mergedSha: result.defaultSha, ...(l.prState === "open" ? { prState: "merged" as const } : {}) });
        touched.add(item.id);
      }
    }

    // A branch the scan saw with nothing of its own (renamed away, cut and dropped) and gone since was
    // never part of the work; left in, it would hold the delivery's "every link merged" open for good.
    // Only beside another link, and never one an agent, a session or a pull request named.
    if (!result.offline) {
      for (const l of previous.values()) {
        if (seen.has(l.id) || l.source !== "scan" || !l.branch || l.ahead > 0 || l.mergedSha || l.prNumber !== null || l.prUrl || l.prState || l.threadId) continue;
        if (result.branches.some((b) => b.name === l.branch)) continue;
        const item = this.ctx.items.get(projectId, l.itemId);
        if (!item || l.delivery !== this.store.activeDelivery(projectId, item.id)?.sequence) continue;
        if (!this.store.links(projectId, item.id).some((o) => o.id !== l.id && o.delivery === l.delivery)) continue;
        this.store.removeLink(projectId, l.id);
        touched.add(item.id);
      }
      // A claim's suggested branch left beside the pull request the work went into, from before link_code dropped it.
      for (const l of this.store.linksForRepo(projectId, repo.id)) {
        if (l.source !== "mcp" || !l.branch || (l.prNumber === null && !l.prUrl)) continue;
        if (l.delivery !== this.store.activeDelivery(projectId, l.itemId)?.sequence) continue;
        if (this.dropSuggested(projectId, l.itemId, repo.id, l.branch, (name) => result.branches.some((b) => b.name === name))) touched.add(l.itemId);
      }
      // A claim's suggested branch in this repository, never created, once the work showed up in another one.
      for (const l of this.store.linksForRepo(projectId, repo.id)) {
        if (l.source !== "mcp" || !l.branch || l.headSha || l.ahead > 0 || l.mergedSha || l.prNumber !== null || l.prUrl || l.prState || l.threadId) continue;
        if (result.branches.some((b) => b.name === l.branch)) continue;
        if (l.delivery !== this.store.activeDelivery(projectId, l.itemId)?.sequence) continue;
        const real = this.store.links(projectId, l.itemId).some((o) => o.id !== l.id && o.delivery === l.delivery && (!!o.headSha || o.prNumber !== null || !!o.prUrl));
        if (!real) continue;
        this.store.removeLink(projectId, l.id);
        touched.add(l.itemId);
      }
    }

    for (const item of this.closable(projectId)) this.closeEmptyScannedDelivery(projectId, item, now, repo.id);

    // A link's pull request is settled by what GitHub says about it; the commit-message rules
    // below are for links it cannot answer for (no pull request, not GitHub, no account, offline).
    const answered = new Set<string>();
    if (result.defaultRef) {
      const cwd = this.ctx.repos.checkout(repo.remote).checkout!;
      for (const { link: l, item, pull } of await this.askPulls(projectId, repo, cwd)) {
        if (pull.merged && pull.mergeSha) {
          // Merged into the default branch, or into another branch that has not reached it yet.
          const landed = { code: await this.isAncestor(cwd, pull.mergeSha, result.defaultSha ?? result.defaultRef) };
          if (landed.code > 1) continue; // the merge commit is not here yet: the local rules decide
          answered.add(l.id);
          if (landed.code === 0) {
            this.store.patchLink(projectId, l.id, { mergedSha: pull.mergeSha, prState: "merged" });
            touched.add(item.id);
          }
        } else {
          answered.add(l.id);
          if (pull.state === "closed") {
            this.store.patchLink(projectId, l.id, { prState: "closed" });
            touched.add(item.id);
          }
        }
      }
    }

    let passed = 0;
    for (const [keyNum, commit] of result.mergedKeys) {
      const item = ticketOf(keyNum);
      if (!item) continue;
      let active = this.store.activeDelivery(projectId, item.id);
      if (!active && item.status !== "done" && item.status !== "cancelled") active = this.store.ensureActiveDelivery(projectId, item.id, commit.at);
      if (!active) continue;
      const base = active.bases[repo.id];
      if (base && active.sequence > 1) {
        const cwd = this.ctx.repos.checkout(repo.remote).checkout!;
        if ((await this.isAncestor(cwd, commit.sha, base)) !== 1) continue;
      } else if (active.sequence > 1) {
        // Without a known starting ref, require branch/PR evidence instead of
        // assigning a historical ticket mention to a reopened delivery.
        continue;
      }
      const own = this.store.links(projectId, item.id).filter((l) => l.repoId === repo.id && l.delivery === active.sequence);
      // Named only in passing by another ticket's merge: the person decides whether that delivered this one.
      if (commit.passingFor !== null && !own.some((l) => l.prNumber !== null && l.prNumber === subjectPr(commit.subject))) {
        passed += this.proposeLanding(projectId, repo.id, item, active.sequence, own, commit);
        touched.add(item.id);
        continue;
      }
      if (own.length) {
        for (const l of own) {
          if (answered.has(l.id)) continue;
          // A ticket mention in a squash commit cannot identify which of
          // several branches was merged. Multi-link deliveries require
          // branch ancestry or explicit PR evidence for each link.
          if (own.length > 1 && (l.prNumber === null || l.prNumber !== subjectPr(commit.subject))) continue;
          if (!l.mergedSha || l.prState === "open") {
            this.store.patchLink(projectId, l.id, { ...(!l.mergedSha ? { mergedSha: commit.sha } : {}), ...(l.prState === "open" ? { prState: "merged" as const } : {}) });
          }
        }
      } else {
        this.store.upsertLink(projectId, { itemId: item.id, repoId: repo.id, branch: "", delivery: active.sequence }, { headSha: commit.sha, headAt: commit.at, mergedSha: commit.sha, lastSeenAt: now, source: "scan" });
      }
      touched.add(item.id);
    }

    // Without GitHub's answer: a squash merge never makes the branch an ancestor of the default
    // branch, and a scan that read its commit before the links settled will not read it again,
    // so look for the pull request's own commit, `… (#N)`, wherever it is.
    if (result.defaultRef) {
      const cwd = this.ctx.repos.checkout(repo.remote).checkout!;
      for (const l of this.store.linksForRepo(projectId, repo.id)) {
        if (l.prNumber === null || l.mergedSha || l.prState === "closed" || answered.has(l.id)) continue;
        const item = this.ctx.items.get(projectId, l.itemId);
        if (!item || l.delivery !== this.store.activeDelivery(projectId, item.id)?.sequence) continue;
        const log = await this.git(["log", "--format=%H%x1f%s", "-n", "20", "--fixed-strings", `--grep=#${l.prNumber}`, result.defaultRef], { cwd, ok: true });
        if (log.code !== 0) continue;
        const sha = log.stdout.split("\n").map((line) => line.split("\x1f")).find(([, subject]) => subjectPr(subject ?? "") === l.prNumber)?.[0];
        if (!sha) continue;
        this.store.patchLink(projectId, l.id, { mergedSha: sha, prState: "merged" });
        touched.add(item.id);
      }
    }

    // A branch carrying the commits of a sibling whose pull request was squash-merged never reads as merged
    // above: those commits never reach the default branch. With nothing past the merged head, it landed too.
    if (result.defaultRef) {
      const cwd = this.ctx.repos.checkout(repo.remote).checkout!;
      for (const l of this.store.linksForRepo(projectId, repo.id)) {
        if (l.mergedSha || !l.branch || !l.headSha || l.ahead === 0 || l.prNumber !== null || l.prUrl || l.prState) continue;
        if (l.delivery !== this.store.activeDelivery(projectId, l.itemId)?.sequence) continue;
        const sha = result.branches.find((b) => b.name === l.branch)?.sha ?? l.headSha;
        const siblings = this.store.links(projectId, l.itemId).filter((o) => o.id !== l.id && o.repoId === repo.id && o.delivery === l.delivery && o.mergedSha && o.headSha);
        let carrier: CodeLinkView | undefined;
        for (const o of siblings) {
          if (o.headSha === sha || (await this.git(["merge-base", "--is-ancestor", sha, o.headSha!], { cwd, ok: true })).code === 0) {
            carrier = o;
            break;
          }
        }
        if (!carrier) continue;
        this.store.patchLink(projectId, l.id, { mergedSha: carrier.mergedSha });
        touched.add(l.itemId);
      }
    }

    let changed = 0;
    let proposals = passed;
    await this.weigh(projectId, repo, result, touched, weighed);
    for (const itemId of touched) {
      const item = this.ctx.items.get(projectId, itemId);
      if (!item) continue;
      const r = this.judge(projectId, item, repo.id, previous, seen, autoDone, weighed);
      changed += r.changed;
      proposals += r.proposals;
    }
    return { links, changed, proposals };
  }

  /**
   * Weighs the bare branches of these tickets in this repository, where something of theirs merged. A pull request is
   * the delivery its author named; a branch only the scan found beside it, last committed to before the merge, that no
   * one was on and that does not go on from what merged, is a backup, a draft or a trial. In doubt the person is asked.
   */
  private async weigh(projectId: string, repo: Repo, result: ScanResult, itemIds: Iterable<string>, weighed: Weighed): Promise<void> {
    const cwd = this.ctx.repos.checkout(repo.remote).checkout!;
    const prefix = this.prefixOf(projectId);
    const base = result.defaultSha;
    let out: Promise<Set<string> | null> | undefined;
    const ask = (args: string[]) => this.memo.once([cwd, ...args].join("\u0000"), async () => {
      const answer = await this.git(args, { cwd, ok: true });
      return answer.code === 0 ? answer.stdout.trim() : undefined;
    });
    /**
     * When a pull request's head came in. A merge commit read from git alone leaves the default branch's tip as
     * `mergedSha`, so the first commit built on the head is what counts; a squash is its own commit.
     */
    const mergedAt = async (head: string, mergedSha: string): Promise<number> => {
      const inside = await this.isAncestor(cwd, head, mergedSha);
      if (inside > 1) return 0;
      const times = inside === 0 ? (await ask(["log", "--ancestry-path", "--format=%ct", `${head}..${mergedSha}`])) || (await ask(["show", "-s", "--format=%ct", head])) : await ask(["show", "-s", "--format=%ct", mergedSha]);
      return times ? Math.min(...times.split("\n").map(Number)) * 1000 : 0;
    };
    const delivers = (item: Item, commit = ""): boolean => {
      const [subject, body] = commit.split("\x1f");
      return deliveredKeys(subject ?? "", body ?? "", prefix).includes(item.keyNum);
    };
    /** Whether the branch took up the pull request's commits, at any point of them, and has more of this ticket past them; true when git cannot tell. */
    const goesOn = async (item: Item, link: CodeLinkView, head: string): Promise<boolean> => {
      const forks = await ask(["merge-base", "--all", head, link.headSha!]);
      const mainline = await this.memo.newest([cwd, "first-parent"].join("\u0000"), base!, async () => {
        const line = await this.git(["rev-list", "--first-parent", base!], { cwd, ok: true });
        return line.code === 0 ? new Set(line.stdout.split("\n")) : undefined;
      });
      if (!forks || !mainline) return true;
      let took = false;
      for (const fork of forks.split("\n")) {
        // After a fast-forward the pull request's commits are on the default branch's own line: there the key tells.
        took ||= fork === head || !mainline.has(fork) || delivers(item, await ask(["show", "-s", "--format=%s%x1f%b", fork]));
      }
      if (!took) return false;
      const past = await ask(["log", "--format=%s%x1f%b%x1e", link.headSha!, `^${head}`, `^${base}`]);
      if (past === undefined) return true;
      const commits = past.split("\x1e").map((c) => c.trim()).filter(Boolean);
      if (parseBranch(link.branch, prefix) === item.keyNum) return commits.length > 0;
      return commits.some((c) => delivers(item, c));
    };
    const leftover = async (item: Item, link: CodeLinkView, landed: CodeLinkView[]): Promise<boolean> => {
      if (link.source !== "scan" || link.threadId || !link.headSha || !link.headAt || !base) return false;
      const pulls = landed.filter((l) => l.mergedSha && (l.prNumber !== null || l.prUrl));
      if (!pulls.length || this.sessionsOn(projectId, link, false).length) return false;
      // Only on the remote: someone else may be at work on it, where nothing here shows.
      const scanned = result.branches.find((b) => b.name === link.branch);
      if (scanned && !scanned.local) return false;
      const checkedOut = await (out ??= checkedOutBranches(this.git, cwd));
      if (!checkedOut || checkedOut.has(link.branch)) return false;
      let before = false;
      for (const l of pulls) {
        // A pull request linked to a second ticket may have its head only on the first one's link.
        const head = l.headSha ?? this.store.linksForRepo(projectId, repo.id).find((o) => o.headSha && o.branch === l.branch && o.prNumber === l.prNumber)?.headSha;
        if (!head || (await goesOn(item, link, head))) return false;
        before ||= link.headAt <= (await mergedAt(head, l.mergedSha!));
      }
      return before;
    };
    for (const itemId of itemIds) {
      const item = this.ctx.items.get(projectId, itemId);
      if (!item || !this.store.activeDelivery(projectId, itemId)) continue;
      const links = this.currentLinks(projectId, itemId);
      const landed = links.filter((l) => l.repoId === repo.id && isMerged(l));
      if (!landed.length) continue;
      for (const link of links) {
        if (link.repoId !== repo.id || !isBare(link)) continue;
        weighed.set(link.id, { by: weighedBy(link, links), is: (await leftover(item, link, landed)) ? "leftover" : "unsure" });
      }
    }
  }

  /**
   * Another ticket's merge that names this one only in passing — its squash lists a commit of this one, or a closing
   * word names it — proposes Done instead of closing it. The commit is kept on the ticket as a link of its own when
   * the delivery has none, so the person sees where the work went; accepting settles that link as merged.
   */
  private proposeLanding(projectId: string, repoId: string, item: Item, delivery: number, own: CodeLinkView[], commit: MergedCommit): number {
    if (item.status === "done" || item.status === "cancelled") return 0;
    const pr = subjectPr(commit.subject);
    const reason = `${LANDED_ELSEWHERE}${pr !== null ? `#${pr}` : commit.sha.slice(0, 7)} (${this.prefixOf(projectId)}-${commit.passingFor}), which names this ticket only in passing`;
    if (this.store.hasRecentProposal(projectId, item.id, delivery, "propose", "done", reason, commit.sha)) return 0;
    const link =
      own.length === 1 ? own[0]! : own.length ? null : this.store.upsertLink(projectId, { itemId: item.id, repoId, branch: "", delivery }, { headSha: commit.sha, headAt: commit.at, lastSeenAt: Date.now(), source: "scan" });
    this.store.addProposal(projectId, { itemId: item.id, delivery, linkId: link?.id ?? null, kind: "propose", fromStatus: item.status, toStatus: "done", reason, evidenceSha: commit.sha });
    return 1;
  }

  /** What GitHub says about each unsettled pull request of a repository's current deliveries, asked once per pull request. */
  private async askPulls(projectId: string, repo: Repo, cwd: string | null, itemId?: string): Promise<{ link: CodeLinkView; item: Item; pull: ForgePull }[]> {
    const asked = new Map<string, Promise<ForgePull | null>>();
    const out: { link: CodeLinkView; item: Item; pull: ForgePull }[] = [];
    for (const link of this.store.linksForRepo(projectId, repo.id)) {
      if ((itemId && link.itemId !== itemId) || link.mergedSha || link.prState === "closed" || (link.prNumber === null && !link.prUrl)) continue;
      const item = this.ctx.items.get(projectId, link.itemId);
      if (!item || link.delivery !== this.store.activeDelivery(projectId, item.id)?.sequence) continue;
      const ref = await githubPull(link.prUrl, link.prNumber, repo.remote);
      if (!ref) continue;
      const key = `${ref.repo}#${ref.number}`;
      if (!asked.has(key)) asked.set(key, this.pulls(ref.repo, ref.number, cwd));
      const pull = await asked.get(key)!;
      if (pull) out.push({ link, item, pull });
    }
    return out;
  }

  /**
   * A repository with no checkout here: GitHub alone settles its pull requests. Without the
   * default branch to look in, a merge counts only when GitHub says it went into that branch.
   */
  private async settlePulls(projectId: string, repo: Repo, itemId?: string, weighed?: Weighed): Promise<{ changed: number; proposals: number; touched: number }> {
    const touched = new Set<string>();
    for (const { link, item, pull } of await this.askPulls(projectId, repo, null, itemId)) {
      if (pull.merged && pull.mergeSha && pull.base === repo.defaultBranch) this.store.patchLink(projectId, link.id, { mergedSha: pull.mergeSha, prState: "merged" });
      else if (!pull.merged && pull.state === "closed") this.store.patchLink(projectId, link.id, { prState: "closed" });
      else continue;
      touched.add(item.id);
    }
    let changed = 0;
    let proposals = 0;
    const autoDone = this.store.repoState(projectId, repo.id)?.autoDone ?? true;
    for (const itemId of touched) {
      const item = this.ctx.items.get(projectId, itemId);
      if (!item) continue;
      const r = this.judge(projectId, item, repo.id, new Map(), new Set(), autoDone, weighed);
      changed += r.changed;
      proposals += r.proposals;
    }
    return { changed, proposals, touched: touched.size };
  }

  /**
   * What GitHub says now of one ticket's open pull requests, with no pass over git: a claim asks it the moment the
   * agent merged, rather than wait out a fetch and every repository's scan. The timed scan still follows.
   */
  async settleTicket(projectId: string, itemId: string): Promise<void> {
    const open = new Set(this.store.links(projectId, itemId).filter((l) => !l.mergedSha && l.prState !== "closed" && (l.prNumber !== null || !!l.prUrl)).map((l) => l.repoId));
    let touched = 0;
    for (const repo of this.ctx.repos.list(projectId)) {
      if (!open.has(repo.id)) continue;
      touched += (await this.settlePulls(projectId, repo, itemId)).touched;
      this.releaseMerged(projectId, repo.id);
    }
    if (touched) this.notify(projectId);
  }

  /** A merge the agent was refused is over once someone merged it. */
  private releaseMerged(projectId: string, repoId: string): void {
    for (const session of this.store.sessions(projectId, { live: true })) {
      if (session.repoId !== repoId || session.blocked !== "merge") continue;
      const links = session.itemIds.flatMap((id) => this.currentLinks(projectId, id)).filter((l) => l.repoId === repoId);
      // A bare branch beside the merge asks nothing of this session, unless it is the one it works on.
      if (!deliveryMerged(links, this.underway, (l) => l.branch !== session.branch)) continue;
      if (this.superseded(projectId, session)) this.sessions.end(projectId, session.id, "ended", true, "another session took over from it");
      else this.store.patchSession(projectId, session.id, { blocked: null, state: "idle", activity: null });
    }
  }

  /** `git merge-base --is-ancestor`'s exit code: 0 yes, 1 no — fixed for two commits, so asked once — above 1 when git cannot tell. */
  private async isAncestor(cwd: string, sha: string, of: string): Promise<number> {
    const ask = async () => (await this.git(["merge-base", "--is-ancestor", sha, of], { cwd, ok: true })).code;
    if (!/^[0-9a-f]{40,64}$/.test(of)) return ask();
    return (await this.memo.once([cwd, "ancestor", sha, of].join("\u0000"), async () => {
      const code = await ask();
      return code <= 1 ? code : undefined;
    })) ?? 2;
  }

  /** Finished tickets still holding an open delivery: the only ones `closeEmptyScannedDelivery` can act on. */
  private closable(projectId: string): Item[] {
    const ids = this.ctx.db.for(projectId).prepare(
      "SELECT i.id FROM items i WHERE i.project_id = ? AND i.status IN ('done', 'cancelled') AND EXISTS (SELECT 1 FROM deliveries d WHERE d.project_id = i.project_id AND d.item_id = i.id AND d.state = 'active')"
    ).all(projectId) as { id: string }[];
    return ids.flatMap(({ id }) => this.ctx.items.get(projectId, id) ?? []);
  }

  private closeEmptyScannedDelivery(projectId: string, item: Item, now: number, repoId?: string): void {
    if (item.status !== "done" && item.status !== "cancelled") return;
    const active = this.store.activeDelivery(projectId, item.id);
    if (!active) return;
    const links = this.store.links(projectId, item.id).filter(link => link.delivery === active.sequence);
    // Cross-repository attempts must wait until every repository has been scanned.
    if (repoId && links.some(link => link.repoId !== repoId)) return;
    if (!links.length || links.some(link => link.source !== "scan" || link.ahead > 0 || link.mergedSha || link.prNumber !== null || link.prUrl || link.prState || link.threadId)) return;
    if (this.store.sessions(projectId, { itemId: item.id, delivery: active.sequence }).length) return;
    if (item.evidence.resources.some(resource => resource.role === "output" && resource.deliveryId === active.id) || item.evidence.submissions.some(submission => submission.deliveryId === active.id)) return;
    // Keep the accidental attempt as cancelled history; it has no delivery evidence.
    this.store.finishActiveDelivery(projectId, item.id, "cancelled", now);
    for (const proposal of this.store.proposalsForDelivery(projectId, item.id, active.sequence, "open")) this.store.setProposalState(projectId, proposal.id, "stale");
  }

  /** Re-judge one ticket in one repository after a link changed by tool or by hand, taking every branch as present. */
  reevaluate(projectId: string, itemId: string, repoId: string): void {
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) return;
    const links = this.store.links(projectId, itemId).filter((l) => l.repoId === repoId);
    const seen = new Set(links.filter((l) => l.branch).map((l) => l.id));
    this.judge(projectId, item, repoId, new Map(links.map((l) => [l.id, l])), seen, this.store.repoState(projectId, repoId)?.autoDone ?? true);
    this.notify(projectId);
  }

  /**
   * The branch a claim suggested, once the work is linked on `branch` instead: nothing on it (no commit, no pull
   * request, never seen by a scan), yet it would hold the delivery's "every link merged" open for good. It goes,
   * and the sessions on it move to `branch`. A suggested branch with anything on it is real work and stays.
   */
  dropSuggested(projectId: string, itemId: string, repoId: string, branch: string, present: (name: string) => boolean = () => false): boolean {
    const delivery = this.store.activeDelivery(projectId, itemId);
    if (!delivery || !branch) return false;
    const empty = this.store
      .links(projectId, itemId)
      .filter((l) => l.repoId === repoId && l.delivery === delivery.sequence && l.branch && l.branch !== branch && l.source === "mcp")
      .filter((l) => !l.headSha && l.ahead === 0 && !l.mergedSha && l.prNumber === null && !l.prUrl && !l.prState && !l.threadId && !present(l.branch));
    for (const l of empty) {
      this.store.removeLink(projectId, l.id);
      for (const s of this.store.sessions(projectId, { itemId, delivery: delivery.sequence })) if (s.branch === l.branch) this.store.patchSession(projectId, s.id, { branch });
    }
    return empty.length > 0;
  }

  /** Without a remote there is no pull request: a session's scoped hand-over is the request for review. */
  handOver(projectId: string, itemId: string, repoId: string): void {
    if (this.store.repoState(projectId, repoId)?.remote !== "none") return;
    const item = this.ctx.items.get(projectId, itemId);
    if (!item || item.humanLocked || !["backlog", "todo", "doing"].includes(item.status)) return;
    this.ctx.items.update(projectId, itemId, { status: "verifying" }, AUTHOR);
    this.notify(projectId);
  }

  /** Apply the sync matrix to one ticket in one repository. */
  completionPolicy(projectId: string, item: Item): "merge" | "human" {
    if (item.workType === "general") return "human";
    const active = this.store.activeDelivery(projectId, item.id);
    if (item.evidence.resources.some(r => r.role === "output" && r.deliveryId === active?.id) || item.evidence.submissions.some(s => s.deliveryId === active?.id)) return "human";
    const links = this.currentLinks(projectId, item.id);
    const defaultRepo = this.ctx.boards.get(projectId, item.boardId)?.repoId;
    const repos = links.length ? links.map(l => l.repoId) : defaultRepo ? [defaultRepo] : [];
    return repos.length && repos.every(id => this.store.repoState(projectId, id)?.autoDone ?? true) ? "merge" : "human";
  }

  private judge(projectId: string, item: Item, repoId: string, previous: Map<string, CodeLinkView>, seen: Set<string>, autoDone: boolean, weighed: Weighed = new Map()): { changed: number; proposals: number } {
    if (item.workType === "general") return { changed: 0, proposals: 0 };
    const delivery = this.store.activeDelivery(projectId, item.id);
    if (!delivery) return { changed: 0, proposals: 0 };
    autoDone = autoDone && this.completionPolicy(projectId, item) === "merge";
    const links = this.store.links(projectId, item.id).filter((l) => l.repoId === repoId && l.delivery === delivery.sequence);
    if (!links.length) return { changed: 0, proposals: 0 };
    const present = links.filter((l) => l.branch && seen.has(l.id));
    const primary = primaryOf(links);
    const working = hasLiveSession(this.store.sessions(projectId, { itemId: item.id, delivery: delivery.sequence, live: true }));
    const current = this.currentLinks(projectId, item.id);
    const bare = new Map(current.filter(isBare).map((l) => [l.id, this.bareIs(projectId, l, current, weighed)]));
    const merged = deliveryMerged(current, this.underway, (l) => bare.get(l.id) === "leftover");
    const unsure = !merged && deliveryMerged(current, this.underway, (l) => bare.get(l.id) === "leftover" || bare.get(l.id) === "unsure") ? current.filter((l) => bare.get(l.id) === "unsure") : [];
    const evidence: Evidence = {
      branch: present.length > 0,
      ahead: present.reduce((max, l) => Math.max(max, l.ahead), 0),
      merged,
      unsettled: unsure.map((l) => l.branch).sort(),
      working,
      pr: primary?.prState ?? null,
      movedAfterDone:
        item.status === "done" &&
        present.some((l) => {
          const was = previous.get(l.id);
          return !!was?.headSha && was.headSha !== l.headSha && !l.mergedSha;
        })
    };
    const evidenceSha = primary?.mergedSha ?? primary?.headSha ?? null;
    let changed = 0;
    let proposals = 0;
    let status = item.status;
    // A previous scan may have written Done just before an unmerged terminal
    // session was rebound after an app restart. Once the live process is visible
    // again, undo that sync-only transition. Definitive merge evidence still wins.
    if (evidence.working && !evidence.merged && status === "done" && item.updatedBy === AUTHOR) {
      this.ctx.items.update(projectId, item.id, { status: "doing" }, AUTHOR);
      status = "doing";
      changed += 1;
    }
    const standing = new Set<string>();
    for (let d of decide(status, evidence, { autoDone, humanLocked: item.humanLocked })) {
      if (d.kind === "auto") {
        try {
          this.ctx.items.update(projectId, item.id, { status: d.to }, AUTHOR);
          changed += 1;
          continue;
        } catch (err) {
          // A refused write (a policy, a stale version) is a question for a person, not a retry.
          d = { kind: "propose", to: d.to, reason: `${d.reason} — ${errorMessage(err)}` } satisfies Decision;
        }
      }
      const to = d.kind === "propose" ? d.to : null;
      standing.add(signature(d.kind, to, d.reason));
      // What the person is asked about is those branches: a no holds until one of them moves.
      const by = d.reason.startsWith(UNSETTLED) ? unsure.map((l) => l.headSha).sort().join(" ") : evidenceSha;
      if (this.store.hasRecentProposal(projectId, item.id, delivery.sequence, d.kind, to, d.reason, by)) continue;
      this.store.addProposal(projectId, { itemId: item.id, delivery: delivery.sequence, linkId: primary?.id ?? null, kind: d.kind, fromStatus: item.status, toStatus: to, reason: d.reason, evidenceSha: by });
      proposals += 1;
    }
    // A proposal the evidence no longer supports is withdrawn, not left for someone to reject.
    // A passing merge's proposal stands until the ticket's own merge or the person settles it.
    const passing = (p: ProposalView) => p.reason.startsWith(LANDED_ELSEWHERE) && !evidence.merged && BEFORE_DONE.has(this.ctx.items.get(projectId, item.id)?.status ?? "done");
    // Nor does one about branches go because this look did not weigh them.
    const landedIn = new Set(current.filter(isMerged).map((l) => l.repoId));
    const unweighed = !merged && current.some((l) => bare.get(l.id) === null && landedIn.has(l.repoId));
    const asked = (p: ProposalView) => unweighed && p.reason.startsWith(UNSETTLED) && BEFORE_DONE.has(this.ctx.items.get(projectId, item.id)?.status ?? "done");
    for (const p of this.store.proposalsForDelivery(projectId, item.id, delivery.sequence, "open")) if (!standing.has(signature(p.kind, p.toStatus, p.reason)) && !passing(p) && !asked(p)) this.store.setProposalState(projectId, p.id, "stale");
    if (evidence.merged && this.ctx.items.get(projectId, item.id)?.status === "done") this.store.finishActiveDelivery(projectId, item.id, "completed");
    return { changed, proposals };
  }
}
