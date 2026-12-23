import type { Context } from "cordis";
import type {} from "@tomradex/boards";
import { GitHubReader, type GitHubReads } from "@tomradex/github";
import { githubRepo } from "@tomradex/inbox-github";
import type {} from "@tomradex/items";
import type {} from "@tomradex/repos";
import type { PickupEvent, Stream } from "./rules.js";
import type { LiveEvents, PickupSource } from "./source.js";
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
// A pull request from a fork whose branch is also called main is not this repository's branch.
const EVENTS = new Set(["push", "schedule"]);

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const time = (value: unknown): number => Date.parse(str(value)) || 0;

export function runsOf(raw: unknown, repo: string): CiRun[] {
  const rows = (raw as { workflow_runs?: unknown } | null)?.workflow_runs;
  return (Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [])
    .filter((r) => r.status === "completed" && EVENTS.has(str(r.event)) && str((r.head_repository as { full_name?: unknown } | null)?.full_name).toLowerCase() === repo.toLowerCase())
    .map((r) => ({
      id: Number(r.id), workflow: String(r.workflow_id), name: str(r.name) || "CI", n: Number(r.run_number), attempt: Number(r.run_attempt) || 1, sha: str(r.head_sha),
      at: time(r.created_at), done: time(r.updated_at), url: str(r.html_url) || null, red: RED.has(str(r.conclusion)), green: r.conclusion === "success"
    }));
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

const eventId = (place: Place, streak: Streak): string => `ci:${place.repo}:${streak.workflow}:${streak.runs[0]!.id}`;

/** `stillRed`: runs that failed on an earlier attempt too. */
export function eventOf(place: Place, streak: Streak, stillRed: Set<number>, words: PickupWords): PickupEvent {
  const first = streak.runs[0]!;
  const last = streak.runs.at(-1)!;
  const row = streak.runs.length > 1;
  const proven = row || stillRed.has(first.id);
  const note = row
    ? words("ciRow", { count: streak.runs.length, first: short(first.sha), last: short(last.sha) })
    : words(proven ? "ciRerun" : streak.green ? "ciRecovered" : "ciWaiting", { sha: short(first.sha) });
  return {
    id: eventId(place, streak), at: first.at, state: proven ? "ready" : streak.green ? "recovered" : "waiting",
    title: words("ciTitle", { workflow: last.name, branch: place.branch, repo: place.repo }), url: last.url, who: null, standing: null, text: "", note,
    recoveredAt: streak.green?.done ?? null, stream: { key: `${place.repo}:${streak.workflow}`, from: first.n, last: last.n }
  };
}

/**
 * Streaks as they stand now against the ones already on record. The window read has an end, and a re-run can turn an
 * old run green, so a streak may seem to start elsewhere than last time: it stays the same one until a run at or after
 * the last failure on record passes.
 */
export function follow(place: Place, runs: CiRun[], stillRed: Set<number>, open: (Stream & { eventId: string })[], words: PickupWords): LiveEvents {
  const events = new Map<string, PickupEvent>();
  const recovered: NonNullable<LiveEvents["recovered"]> = [];
  const streaks = streaksOf(runs).reverse();
  const known = new Map<Streak, string>();
  for (const was of open.filter((o) => o.key.startsWith(`${place.repo}:`))) {
    const workflow = was.key.slice(place.repo.length + 1);
    const greens = runs.filter((r) => r.workflow === workflow && r.green && r.n >= was.last);
    const same = streaks.find((s) => s.workflow === workflow && !known.has(s) && s.runs.at(-1)!.n >= was.from && !greens.some((g) => g.n < s.runs[0]!.n));
    if (same) known.set(same, was.eventId);
    else if (greens.length) {
      const green = greens.reduce((a, b) => (a.n <= b.n ? a : b));
      recovered.push({ eventId: was.eventId, at: green.done, note: words("ciRecovered", { sha: short(green.sha) }) });
    }
  }
  const settled = new Set(recovered.map((r) => r.eventId));
  // Newest first, and one event per id: an older stretch must not close the one that goes on.
  for (const streak of [...streaks].sort((a, b) => Number(known.has(b)) - Number(known.has(a)))) {
    const event = eventOf(place, streak, stillRed, words);
    const id = known.get(streak) ?? event.id;
    if (!events.has(id) && !settled.has(id)) events.set(id, { ...event, id });
  }
  return { events: [...events.values()].sort((a, b) => a.at - b.at), recovered };
}

const DAY = 86_400_000;
const PER_PAGE = 100;
const LIVE_PAGES = 3;
const PAST_PAGES = 10;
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

  const runsSince = async (place: Place, from: number, pages: number): Promise<CiRun[]> => {
    // By day, so the route and with it the remembered answer hold for a day.
    const since = new Date(from).toISOString().slice(0, 10);
    const runs: CiRun[] = [];
    for (let page = 1; page <= pages; page++) {
      const route = `/repos/${place.repo}/actions/runs?branch=${encodeURIComponent(place.branch)}&status=completed&created=${encodeURIComponent(`>=${since}`)}&per_page=${PER_PAGE}&page=${page}`;
      const { all, kept } = await reader.read(route, (raw) => ({ all: ((raw as { workflow_runs?: unknown[] } | null)?.workflow_runs ?? []).length, kept: runsOf(raw, place.repo) }));
      runs.push(...kept);
      if (all < PER_PAGE) break;
    }
    return [...new Map(runs.map((r) => [r.id, r])).values()];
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
    live: async ({ projectId, open }) => {
      const out: LiveEvents = { events: [], recovered: [] };
      for (const place of await places(projectId)) {
        const runs = await runsSince(place, Date.now() - LIVE_WINDOW, LIVE_PAGES);
        const seen = follow(place, runs, await stillRed(place, runs), open, words());
        out.events.push(...seen.events);
        out.recovered!.push(...(seen.recovered ?? []));
      }
      return out;
    },
    past: async (projectId, from) => {
      const out: PickupEvent[] = [];
      for (const place of await places(projectId)) {
        const runs = await runsSince(place, from, PAST_PAGES);
        const red = await stillRed(place, runs);
        out.push(...streaksOf(runs).map((streak) => eventOf(place, streak, red, words())));
      }
      return out.sort((a, b) => b.at - a.at);
    },
    take: async (projectId, record) =>
      ctx.items.create({ projectId, boardId: ctx.boards.defaultFor(projectId).id, title: record.title, body: words()("ticketBody", { title: record.title, note: record.reason, url: record.url ?? "" }), by: "human" })
  };
}
