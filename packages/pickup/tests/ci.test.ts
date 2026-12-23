import { describe, expect, it } from "vitest";
import { ciSource, eventOf, follow, runsOf, streaksOf, type CiRun } from "../src/ci.js";
import { PICKUP_WORDS } from "../src/words.js";

const words = PICKUP_WORDS("en");
const place = { repo: "acme/app", branch: "main" };
const run = (n: number, conclusion: "red" | "green" | "cancelled", over: Partial<CiRun> = {}): CiRun => ({
  id: 1000 + n, workflow: "7", name: "CI", n, attempt: 1, sha: `${n}`.padEnd(40, "a"), at: n * 1000, done: n * 1000 + 500, url: `https://github.com/acme/app/actions/runs/${1000 + n}`,
  red: conclusion === "red", green: conclusion === "green", going: null, ...over
});
const states = (runs: CiRun[], stillRed = new Set<number>()) => streaksOf(runs).map((s) => eventOf(place, s, stillRed, words).state);

describe("what counts as failing", () => {
  it("waits after one failure, and counts once the next run or a re-run of the same commit fails too", () => {
    expect(states([run(1, "green"), run(2, "red")])).toEqual(["waiting"]);
    expect(states([run(1, "green"), run(2, "red"), run(3, "red")])).toEqual(["ready"]);
    expect(states([run(2, "red", { attempt: 2 })], new Set([1002]))).toEqual(["ready"]);
    // A second attempt alone proves nothing: the first may have been cancelled.
    expect(states([run(2, "red", { attempt: 2 })])).toEqual(["waiting"]);
  });

  it("does not count a failure that passed next, nor a cancelled run", () => {
    expect(states([run(1, "red"), run(2, "green")])).toEqual(["recovered"]);
    expect(states([run(1, "cancelled"), run(2, "cancelled")])).toEqual([]);
    expect(states([run(1, "red"), run(2, "cancelled"), run(3, "green")])).toEqual(["recovered"]);
  });

  it("makes one event of failures in a row, cancelled runs between them included, and keeps workflows apart", () => {
    expect(states([run(1, "red"), run(2, "cancelled"), run(3, "red"), run(4, "red")])).toEqual(["ready"]);
    expect(states([run(1, "red"), run(2, "red", { workflow: "8" })])).toEqual(["waiting", "waiting"]);
  });

  it("reads only finished pushes and schedules of this repository: not a fork's branch of the same name", () => {
    const raw = (over: Record<string, unknown>) => ({ id: 1, workflow_id: 7, name: "CI", run_number: 1, run_attempt: 1, head_sha: "a", status: "completed", conclusion: "failure", event: "push", head_branch: "main", repository: { id: 5, full_name: "acme/app" }, head_repository: { id: 5 }, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:10:00Z", html_url: "u", ...over });
    const of = (...rows: Record<string, unknown>[]) => runsOf({ workflow_runs: rows.map(raw) }, "main").length;
    expect(of({})).toBe(1);
    expect(of({ event: "pull_request" }, { head_repository: { id: 6 } }, { head_branch: "x" }, { head_repository: null }, { repository: null, head_repository: null })).toBe(0);
    expect(runsOf({ workflow_runs: [raw({ conclusion: "cancelled" })] }, "main")[0]).toMatchObject({ red: false, green: false });
    expect(runsOf({ workflow_runs: [raw({ event: "workflow_dispatch" }), raw({ event: "workflow_dispatch", conclusion: "success" })] }, "main").map((r) => [r.red, r.green])).toEqual([[false, false], [false, true]]);
    expect(runsOf({ workflow_runs: [raw({ status: "in_progress", conclusion: null, run_attempt: 2, run_started_at: "2026-12-02T00:00:00Z" }), raw({ status: "queued", conclusion: null })] }, "main").map((r) => r.going)).toEqual([Date.parse("2026-12-02T00:00:00Z"), Date.parse("2026-12-01T00:00:00Z")]);
    expect(runsOf(null, "main")).toEqual([]);
  });
});

describe("a streak from one look to the next", () => {
  const open = (from: number, last: number, ended = false) => [{ eventId: "ci:acme/app@main:7:1001", key: "acme/app@main:7", from, last, ended }];

  it("stays the same one when its start is no longer read, or its first run passed on a re-run while later ones fail", () => {
    expect(follow(place, [run(5, "red"), run(6, "red")], new Set(), open(1, 4), words).events.map((e) => e.id)).toEqual(["ci:acme/app@main:7:1001"]);
    const again = follow(place, [run(1, "green"), run(2, "red")], new Set(), open(1, 2), words);
    expect(again.events.map((e) => e.id)).toEqual(["ci:acme/app@main:7:1001"]);
    expect(again.recovered).toEqual([]);
  });

  it("ends when its last failure passes on a re-run or a later run passes, and what fails after is another", () => {
    expect(follow(place, [run(1, "green")], new Set(), open(1, 1), words)).toMatchObject({ events: [], recovered: [{ eventId: "ci:acme/app@main:7:1001" }] });
    const next = follow(place, [run(1, "red"), run(2, "green"), run(3, "red")], new Set(), open(1, 1), words);
    expect(next.events.map((e) => [e.id, e.state])).toEqual([["ci:acme/app@main:7:1001", "recovered"], ["ci:acme/app@main:7:1003", "waiting"]]);
    const later = follow(place, [run(2, "green"), run(3, "red")], new Set(), open(1, 1), words);
    expect(later.recovered.map((r) => r.eventId)).toEqual(["ci:acme/app@main:7:1001"]);
    expect(later.events.map((e) => e.id)).toEqual(["ci:acme/app@main:7:1003"]);
  });

  it("stays the same one after it ended, however much of it is still read", () => {
    const ids = (runs: CiRun[]) => follow(place, runs, new Set(), open(1, 3, true), words).events.map((e) => e.id);
    expect(ids([run(2, "red"), run(3, "red"), run(4, "green")])).toEqual(["ci:acme/app@main:7:1001"]);
    expect(ids([run(3, "red"), run(4, "green")])).toEqual(["ci:acme/app@main:7:1001"]);
    expect(ids([run(4, "green"), run(5, "red")])).toEqual(["ci:acme/app@main:7:1005"]);
  });

  it("counts a second failure when the first is on record but no longer read, unless a run between is out of sight", () => {
    const seen = (runs: CiRun[], known = open(1, 1)) => follow(place, runs, new Set(), known, words).events.map((e) => [e.id, e.state, e.note]);
    expect(seen([run(2, "red")])).toEqual([["ci:acme/app@main:7:1001", "ready", "Failed again on 2aaaaaa, after the failure already on record."]]);
    expect(seen([run(2, "cancelled"), run(3, "red")])[0]![1]).toBe("ready");
    expect(seen([run(3, "red")])[0]![1]).toBe("waiting");
    expect(seen([run(900, "red")])[0]![1]).toBe("waiting");
    expect(seen([run(2, "red")], open(1, 1, true))[0]!.slice(0, 2)).toEqual(["ci:acme/app@main:7:1002", "waiting"]);
  });

  it("does not read past a run still going, or going again, unless that is held up", () => {
    const runs = [run(1, "red"), run(2, "cancelled", { going: 1_000 }), run(3, "red"), run(4, "red", { workflow: "8" })];
    const seen = (now: number) => follow(place, runs, new Set(), [], words, now).events.map((e) => [e.id, e.state]);
    expect(seen(2_000)).toEqual([["ci:acme/app@main:7:1001", "waiting"], ["ci:acme/app@main:8:1004", "waiting"]]);
    expect(seen(9 * 3_600_000)[0]).toEqual(["ci:acme/app@main:7:1001", "ready"]);
    // One on record goes on meanwhile: it neither ends nor starts again.
    expect(follow(place, [run(1, "green"), run(2, "cancelled", { going: 1_000 }), run(3, "red")], new Set(), open(1, 3), words, 2_000)).toEqual({ events: [], recovered: [] });
  });

  it("leaves another repository's alone, and one with no run read since", () => {
    for (const other of [{ ...place, repo: "acme/other" }, { ...place, branch: "dev" }]) expect(follow(other, [run(9, "green")], new Set(), open(1, 1), words)).toEqual({ events: [], recovered: [] });
    expect(follow(place, [], new Set(), open(1, 1), words)).toEqual({ events: [], recovered: [] });
  });
});

describe("reading GitHub", () => {
  const raw = (n: number, conclusion: string, over: Record<string, unknown> = {}) => ({
    id: 1000 + n, workflow_id: 7, name: "CI", run_number: n, run_attempt: 1, head_sha: `${n}`.padEnd(40, "a"), status: "completed", conclusion, event: "push", head_branch: "rel/1&x", repository: { id: 5 },
    head_repository: { id: 5 }, created_at: new Date(n * 86_400_000).toISOString(), updated_at: new Date(n * 86_400_000 + 1).toISOString(), html_url: `run/${n}`, ...over
  });
  const source = (answer: (route: URLSearchParams) => Record<string, unknown>[], attempts: Record<string, string> = {}) => {
    const asked: string[] = [];
    const ctx = { repos: { list: () => [{ remote: "git@github.com:acme/app.git", defaultBranch: "rel/1&x" }, { remote: "https://gitlab.com/a/b.git", defaultBranch: "main" }] } };
    const reader = {
      read: async <T>(route: string, pick: (raw: unknown) => T): Promise<T> => {
        asked.push(route);
        const attempt = /attempts\/(\d+)$/.exec(route)?.[1];
        return pick(attempt ? { conclusion: attempts[attempt] } : { workflow_runs: answer(new URL(route, "https://x").searchParams) });
      }
    };
    return { asked, ci: ciSource(ctx as never, () => words, reader) };
  };
  const pushes = (...rows: Record<string, unknown>[]) => (q: URLSearchParams) => (q.get("event") === "push" ? rows : []);

  it("asks for the default branch of the GitHub repositories only, each kind of run apart", async () => {
    const { asked, ci } = source(pushes(raw(3, "failure"), raw(2, "failure"), raw(1, "success")));
    expect(await ci.past("p", 0)).toMatchObject({ cut: null, events: [{ state: "ready", url: "run/3", note: "2 runs in a row failed, 2aaaaaa to 3aaaaaa." }] });
    expect(asked[0]).toBe("/repos/acme/app/actions/runs?branch=rel%2F1%26x&event=push&created=%3E%3D1970-01-01&per_page=100&page=1");
    expect(asked.map((route) => new URL(route, "https://x").searchParams.get("event"))).toEqual(["push", "schedule", "workflow_dispatch"]);
  });

  it("counts a re-run only when an earlier attempt failed too, not when it was cancelled", async () => {
    const again = pushes(raw(2, "failure", { run_attempt: 3 }));
    const state = async (attempts: Record<string, string>) => (await source(again, attempts).ci.past("p", 0)).events[0]!.state;
    expect(await state({ 2: "cancelled", 1: "failure" })).toBe("ready");
    expect(await state({ 2: "cancelled", 1: "cancelled" })).toBe("waiting");
  });

  it("reads every kind of run from the same moment on, so a pass it did not reach makes no row of failures", async () => {
    const list = (q: URLSearchParams) => {
      const page = Number(q.get("page"));
      if (q.get("event") === "schedule") return page === 1 ? [raw(400, "failure", { event: "schedule" }), raw(2, "failure", { event: "schedule" })] : [];
      // Every push passed but in another workflow, so only the reach of the list tells the two failures apart.
      return q.get("event") === "push" ? Array.from({ length: 100 }, (_, i) => raw(399 - (page - 1) * 100 - i, "success", { workflow_id: 8 })) : [];
    };
    const { events } = await source(list).ci.live({ projectId: "p", since: 0, known: [] });
    expect(events).toMatchObject([{ state: "waiting", stream: { from: 400 } }]);
  });

  it("reads on past the thousand GitHub lists at once, and says where it had to stop", async () => {
    const list = (total: number) => (q: URLSearchParams) => {
      if (q.get("event") !== "push") return [];
      const until = q.get("created")!.split("..")[1];
      const all = Array.from({ length: total }, (_, i) => total - i).filter((n) => !until || n * 86_400_000 <= Date.parse(until)).slice(0, 1000);
      return all.slice((Number(q.get("page")) - 1) * 100, Number(q.get("page")) * 100).map((n) => raw(n, n === 5 || n === 6 ? "failure" : "success"));
    };
    expect(await source(list(1500)).ci.past("p", 0)).toMatchObject({ cut: null, events: [{ state: "ready" }] });
    const long = await source(list(5000)).ci.past("p", 0);
    expect(long.events).toEqual([]);
    expect(long.cut).toBeGreaterThan(0);
  });
});
