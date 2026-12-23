import type { Context } from "cordis";
import type {} from "@tomradex/boards";
import { GitHubReader, type GitHubReads } from "@tomradex/github";
import { githubRepo } from "@tomradex/inbox-github";
import type {} from "@tomradex/items";
import type {} from "@tomradex/repos";
import type { PickupEvent } from "./rules.js";
import type { LiveEvents, PickupSource } from "./source.js";
import type { Stretch } from "./store.js";
import type { PickupWords } from "./words.js";

/** One finished workflow run, as far as deciding needs it. */
export interface CiRun {
  id: number;
  workflow: string;
  name: string;
  /** Counts up within the workflow. */
  n: number;
  attempt: number;
  sha: string;
  at: number;
  done: number;
  url: string | null;
  red: boolean;
  /** Neither red nor green when both are false: cancelled, skipped. */
  green: boolean;
  /** When it began, while it has not ended: how it will end, or end again, is not known. */
  going: number | null;
}

/** Runs of one workflow that failed with no success between them. */
export interface Streak {
  workflow: string;
  runs: CiRun[];
  /** The run that ended it. */
  green: CiRun | null;
}

// Cancelled is a person's or a newer push's doing, not a failure.
const RED = new Set(["failure", "timed_out", "startup_failure"]);
// A pull request from a fork whose branch is also called main is not this repository's branch. A run by hand may show
// that things pass again, but one that fails may have been given anything.
const EVENTS = ["push", "schedule", "workflow_dispatch"] as const;
/** The longest a run on GitHub's machines goes; one held up longer holds up nothing here. */
const GOING_MS = 6 * 3_600_000;

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const time = (value: unknown): number => Date.parse(str(value)) || 0;

const idOf = (repo: unknown): unknown => (repo as { id?: unknown } | null)?.id;

export function runsOf(raw: unknown, branch: string): CiRun[] {
  const rows = (raw as { workflow_runs?: unknown } | null)?.workflow_runs;
  return (Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [])
    // By id: a renamed repository answers under its new name.
    .filter((r) => EVENTS.some((event) => event === r.event) && r.head_branch === branch && idOf(r.repository) !== undefined && idOf(r.head_repository) === idOf(r.repository))
    .map((r) => {
      const ended = r.status === "completed";
      const attempt = Number(r.run_attempt) || 1;
      return {
        id: Number(r.id), workflow: String(r.workflow_id), name: str(r.name) || "CI", n: Number(r.run_number), attempt, sha: str(r.head_sha), at: time(r.created_at), done: time(r.updated_at), url: str(r.html_url) || null,
        red: ended && r.event !== "workflow_dispatch" && RED.has(str(r.conclusion)), green: ended && r.conclusion === "success", going: ended ? null : time(r.run_started_at) || time(r.created_at)
      };
    });
}

/** Each workflow up to its first run still going: two failures around that one are in a row only if it fails too. */
export function settled(runs: CiRun[], now = Date.now()): CiRun[] {
  const until = new Map<string, number>();
  for (const run of runs) if (run.going !== null && now - run.going < GOING_MS) until.set(run.workflow, Math.min(until.get(run.workflow) ?? Infinity, run.n));
  return runs.filter((run) => run.n < (until.get(run.workflow) ?? Infinity));
}

export function streaksOf(runs: CiRun[]): Streak[] {
  const out: Streak[] = [];
  const current = new Map<string, Streak>();
  for (const run of [...runs].sort((a, b) => a.n - b.n || a.id - b.id)) {
    const streak = current.get(run.workflow);
    if (run.red && streak) streak.runs.push(run);
    else if (run.red) {
      const begun: Streak = { workflow: run.workflow, runs: [run], green: null };
      out.push(begun);
      current.set(run.workflow, begun);
    } else if (run.green && streak) {
      streak.green = run;
      current.delete(run.workflow);
    }
  }
  return out;
}

const short = (sha: string): string => sha.slice(0, 7);

interface Place {
  repo: string;
  branch: string;
}

const keyOf = (place: Place, workflow: string): string => `${place.repo}@${place.branch}:${workflow}`;

/** `stillRed`: runs that failed on an earlier attempt too. */
export function eventOf(place: Place, streak: Streak, stillRed: Set<number>, words: PickupWords): PickupEvent {
  const first = streak.runs[0]!;
  const last = streak.runs.at(-1)!;
  const key = keyOf(place, streak.workflow);
  const row = streak.runs.length > 1;
  const proven = row || stillRed.has(first.id);
  const note = row
    ? words("ciRow", { count: streak.runs.length, first: short(first.sha), last: short(last.sha) })
    : words(proven ? "ciRerun" : streak.green ? "ciRecovered" : "ciWaiting", { sha: short(first.sha) });
  return {
    // It happened when it failed, not when it began.
    id: `ci:${key}:${first.id}`, at: first.done, state: proven ? "ready" : streak.green ? "recovered" : "waiting",
    title: words("ciTitle", { workflow: last.name, branch: place.branch, repo: place.repo }), url: last.url, who: null, standing: null, text: "", note,
    recoveredAt: streak.green?.done ?? null, stream: { key, from: first.n, last: last.n }
  };
}

/**
 * Streaks as they stand now against the ones on record. What is read has an end, old runs finish late and a re-run can
 * turn one green, so the same streak may seem to start or stop elsewhere than last time. It is the same one when it
 * shares a run number with it, or when that one never ended and nothing passed between them.
 */
export function follow(place: Place, all: CiRun[], stillRed: Set<number>, known: Stretch[], words: PickupWords, now = Date.now()): LiveEvents {
  const runs = settled(all, now);
  const greens = runs.filter((r) => r.green);
  const events = new Map<string, PickupEvent>();
  for (const streak of streaksOf(runs).reverse()) {
    const event = eventOf(place, streak, stillRed, words);
    const { key, from, last } = event.stream!;
    const mine = known.filter((was) => was.key === key);
    const same =
      mine.find((was) => from <= was.last && last >= was.from) ??
      mine.find((was) => !was.ended && was.last < from && !greens.some((g) => g.workflow === streak.workflow && g.n >= was.last && g.n < from));
    const id = same?.eventId ?? event.id;
    // The failure on record may be out of reach by now. Every run since must be in sight: one that is not may have passed.
    const seen = new Set(runs.filter((r) => r.workflow === streak.workflow).map((r) => r.n));
    const unbroken = !!same && !same.ended && same.last < from && Array.from({ length: Math.min(from - same.last, MAX_GAP) - 1 }, (_, i) => from - 1 - i).every((n) => seen.has(n));
    if (event.state === "waiting" && unbroken && from - same.last <= MAX_GAP) Object.assign(event, { state: "ready", note: words("ciAgain", { sha: short(streak.runs.at(-1)!.sha) }) });
    // Newest first: an older piece of the same streak must not close it.
    if (!events.has(id)) events.set(id, { ...event, id });
  }
  const recovered: NonNullable<LiveEvents["recovered"]> = [];
  for (const was of known) {
    if (was.ended || events.has(was.eventId)) continue;
    const green = greens.filter((g) => keyOf(place, g.workflow) === was.key && g.n >= was.last).sort((a, b) => a.n - b.n)[0];
    if (green) recovered.push({ eventId: was.eventId, at: green.done, note: words("ciRecovered", { sha: short(green.sha) }) });
  }
  return { events: [...events.values()].sort((a, b) => a.at - b.at), recovered };
}

/** Runs that neither passed nor failed between two failures, at most. */
const MAX_GAP = 50;

const DAY = 86_400_000;
const PER_PAGE = 100;
/** Pages of each kind of run. */
const LIVE_PAGES = 3;
const PAST_PAGES = 30;
/** GitHub answers a filtered list only this far; further back takes a list that ends earlier. */
const LIST_PAGES = 10;
/** Long enough for a scheduled weekly run to be seen twice. */
const LIVE_WINDOW = 14 * DAY;
/** Attempts of one run looked back through. */
const MAX_ATTEMPTS = 5;

/** GitHub Actions on each repository's default branch. It reads; it never re-runs anything. */
export function ciSource(ctx: Context, words: () => PickupWords, reader: GitHubReads = new GitHubReader(() => ctx.github)): PickupSource {
  const places = async (projectId: string): Promise<Place[]> => {
    const found = await Promise.all(
      ctx.repos.list(projectId).map(async (r) => {
        const repo = r.remote ? await githubRepo(r.remote) : null;
        return repo ? { repo, branch: r.defaultBranch } : null;
      })
    );
    return found.filter((p): p is Place => !!p);
  };

  /** `cut`: where reading stopped short of `from`. */
  const runsSince = async (place: Place, from: number, pages: number): Promise<{ runs: CiRun[]; cut: number | null }> => {
    // By day, so the route and with it the remembered answer hold for a day.
    const since = new Date(from).toISOString().slice(0, 10);
    const runs = new Map<number, CiRun>();
    let cut: number | null = null;
    // Kind by kind: on a busy repository most runs are of issues and comments, and would fill every page.
    for (const event of EVENTS) {
      let until = "";
      let oldest = 0;
      let more = true;
      for (let read = 0; more && read < pages; read++) {
        const page = (read % LIST_PAGES) + 1;
        if (read && page === 1) until = new Date(oldest).toISOString();
        const created = until ? `${since}..${until}` : `>=${since}`;
        const route = `/repos/${place.repo}/actions/runs?branch=${encodeURIComponent(place.branch)}&event=${event}&created=${encodeURIComponent(created)}&per_page=${PER_PAGE}&page=${page}`;
        const got = await reader.read(route, (raw) => {
          const rows = (raw as { workflow_runs?: { created_at?: unknown }[] } | null)?.workflow_runs ?? [];
          return { count: rows.length, oldest: time(rows.at(-1)?.created_at), kept: runsOf(raw, place.branch) };
        });
        for (const run of got.kept) runs.set(run.id, run);
        if (got.oldest) oldest = got.oldest;
        more = got.count === PER_PAGE;
      }
      if (more) cut = Math.max(cut ?? 0, oldest);
    }
    // Every kind from the same moment on, or a pass that was not read would leave two failures side by side.
    return { runs: [...runs.values()].filter((run) => run.at >= (cut ?? 0)), cut };
  };

  /** Of the runs that failed alone after a re-run, those an earlier attempt failed too: it may have been cancelled instead. */
  const stillRed = async (place: Place, runs: CiRun[]): Promise<Set<number>> => {
    const out = new Set<number>();
    for (const { runs: [run, next] } of streaksOf(runs)) {
      if (!run || next || run.attempt < 2) continue;
      for (let attempt = run.attempt - 1; attempt >= Math.max(1, run.attempt - MAX_ATTEMPTS); attempt--) {
        const conclusion = await reader.read(`/repos/${place.repo}/actions/runs/${run.id}/attempts/${attempt}`, (raw) => str((raw as { conclusion?: unknown } | null)?.conclusion)).catch(() => "");
        if (!RED.has(conclusion)) continue;
        out.add(run.id);
        break;
      }
    }
    return out;
  };

  return {
    id: "ci",
    title: () => words()("sourceCi"),
    conditional: false,
    unavailable: async (projectId) => ((await places(projectId)).length ? null : words()("noGithubRepo")),
    live: async ({ projectId, known }) => {
      const out: LiveEvents = { events: [], recovered: [] };
      for (const place of await places(projectId)) {
        const { runs } = await runsSince(place, Date.now() - LIVE_WINDOW, LIVE_PAGES);
        const seen = follow(place, runs, await stillRed(place, runs), known, words());
        out.events.push(...seen.events);
        out.recovered!.push(...(seen.recovered ?? []));
      }
      return out;
    },
    past: async (projectId, from) => {
      const out: PickupEvent[] = [];
      let cut: number | null = null;
      for (const place of await places(projectId)) {
        const { runs: read, cut: short } = await runsSince(place, from, PAST_PAGES);
        const runs = settled(read);
        if (short) cut = Math.max(cut ?? 0, short);
        const red = await stillRed(place, runs);
        out.push(...streaksOf(runs).map((streak) => eventOf(place, streak, red, words())));
      }
      return { events: out.sort((a, b) => b.at - a.at), cut };
    },
    take: async (projectId, record) =>
      ctx.items.create({ projectId, boardId: ctx.boards.defaultFor(projectId).id, title: record.title, body: words()("ticketBody", { title: record.title, note: record.reason, url: record.url ?? "" }), by: "human" })
  };
}
