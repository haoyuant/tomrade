import { describe, expect, it } from "vitest";
import { ciSource, eventOf, follow, runsOf, streaksOf, type CiRun } from "../src/ci.js";
import { PICKUP_WORDS } from "../src/words.js";

const words = PICKUP_WORDS("en");
const place = { repo: "acme/app", branch: "main" };
const run = (n: number, conclusion: "red" | "green" | "cancelled", over: Partial<CiRun> = {}): CiRun => ({
  id: 1000 + n, workflow: "7", name: "CI", n, attempt: 1, sha: `${n}`.padEnd(40, "a"), at: n * 1000, done: n * 1000 + 500, url: `https://github.com/acme/app/actions/runs/${1000 + n}`,
  red: conclusion === "red", green: conclusion === "green", ...over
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
    const raw = (over: Record<string, unknown>) => ({ id: 1, workflow_id: 7, name: "CI", run_number: 1, run_attempt: 1, head_sha: "a", status: "completed", conclusion: "failure", event: "push", head_repository: { full_name: "Acme/App" }, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:10:00Z", html_url: "u", ...over });
    const of = (...rows: Record<string, unknown>[]) => runsOf({ workflow_runs: rows.map(raw) }, "acme/app").length;
    expect(of({})).toBe(1);
    expect(of({ event: "pull_request" }, { head_repository: { full_name: "someone/app" } }, { head_repository: null }, { status: "in_progress" })).toBe(0);
    expect(runsOf({ workflow_runs: [raw({ conclusion: "cancelled" })] }, "acme/app")[0]).toMatchObject({ red: false, green: false });
    expect(runsOf(null, "acme/app")).toEqual([]);
  });
});

describe("a streak from one look to the next", () => {
  const open = (from: number, last: number) => [{ eventId: "ci:acme/app:7:1001", key: "acme/app:7", from, last }];

  it("stays the same one when its start is no longer read, or its first run passed on a re-run while later ones fail", () => {
    expect(follow(place, [run(5, "red"), run(6, "red")], new Set(), open(1, 4), words).events.map((e) => e.id)).toEqual(["ci:acme/app:7:1001"]);
    const again = follow(place, [run(1, "green"), run(2, "red")], new Set(), open(1, 2), words);
    expect(again.events.map((e) => e.id)).toEqual(["ci:acme/app:7:1001"]);
    expect(again.recovered).toEqual([]);
  });

  it("ends when its last failure passes on a re-run or a later run passes, and what fails after is another", () => {
    expect(follow(place, [run(1, "green")], new Set(), open(1, 1), words)).toMatchObject({ events: [], recovered: [{ eventId: "ci:acme/app:7:1001" }] });
    const next = follow(place, [run(1, "red"), run(2, "green"), run(3, "red")], new Set(), open(1, 1), words);
    expect(next.events.map((e) => [e.id, e.state])).toEqual([["ci:acme/app:7:1001", "recovered"], ["ci:acme/app:7:1003", "waiting"]]);
    const later = follow(place, [run(2, "green"), run(3, "red")], new Set(), open(1, 1), words);
    expect(later.recovered.map((r) => r.eventId)).toEqual(["ci:acme/app:7:1001"]);
    expect(later.events.map((e) => e.id)).toEqual(["ci:acme/app:7:1003"]);
  });

  it("leaves another repository's alone, and one with no run read since", () => {
    expect(follow({ ...place, repo: "acme/other" }, [run(9, "green")], new Set(), open(1, 1), words)).toEqual({ events: [], recovered: [] });
    expect(follow(place, [], new Set(), open(1, 1), words)).toEqual({ events: [], recovered: [] });
  });
});

describe("reading GitHub", () => {
  const raw = (n: number, conclusion: string, over: Record<string, unknown> = {}) => ({
    id: 1000 + n, workflow_id: 7, name: "CI", run_number: n, run_attempt: 1, head_sha: `${n}`.padEnd(40, "a"), status: "completed", conclusion, event: "push",
    head_repository: { full_name: "acme/app" }, created_at: `2026-12-${String(n).padStart(2, "0")}T00:00:00Z`, updated_at: `2026-12-${String(n).padStart(2, "0")}T00:10:00Z`, html_url: `run/${n}`, ...over
  });
  const source = (rows: Record<string, unknown>[], attempts: Record<string, string> = {}) => {
    const asked: string[] = [];
    const ctx = { repos: { list: () => [{ remote: "git@github.com:acme/app.git", defaultBranch: "rel/1&x" }, { remote: "https://gitlab.com/a/b.git", defaultBranch: "main" }] } };
    const reader = {
      read: async <T>(route: string, pick: (raw: unknown) => T): Promise<T> => {
        asked.push(route);
        const attempt = /attempts\/(\d+)$/.exec(route)?.[1];
        return pick(attempt ? { conclusion: attempts[attempt] } : { workflow_runs: rows });
      }
    };
    return { asked, ci: ciSource(ctx as never, () => words, reader) };
  };

  it("asks for the default branch of the GitHub repositories only", async () => {
    const { asked, ci } = source([raw(3, "failure"), raw(2, "failure"), raw(1, "success")]);
    expect(await ci.past("p", 0)).toMatchObject([{ state: "ready", url: "run/3", note: "2 runs in a row failed, 2aaaaaa to 3aaaaaa." }]);
    expect(asked).toEqual(["/repos/acme/app/actions/runs?branch=rel%2F1%26x&status=completed&created=%3E%3D1970-01-01&per_page=100&page=1"]);
  });

  it("counts a re-run only when an earlier attempt failed too, not when it was cancelled", async () => {
    const again = [raw(2, "failure", { run_attempt: 3 })];
    expect((await source(again, { 2: "cancelled", 1: "failure" }).ci.past("p", 0))[0]!.state).toBe("ready");
    expect((await source(again, { 2: "cancelled", 1: "cancelled" }).ci.past("p", 0))[0]!.state).toBe("waiting");
  });
});
