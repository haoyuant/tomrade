import { expect, it, describe } from "vitest";
import type { RepoStateView } from "@tomradex/code-link";
import type { Board, Repo } from "@tomradex/domain";
import type { FilesInfo, FilesStatus } from "@tomradex/files";
import type { StorageInfo } from "@tomradex/storage";
import { codePlace, countNeeds, dataPlace, filesPlace, filesRepoNameFor, forSample, isRepoName, repoNameFor, setupPlans } from "../src/lib/places";

const info = (over: Partial<StorageInfo> = {}): StorageInfo => ({ projectId: "p", dir: "/hub/p", git: "none", remote: null, origin: null, autoCommit: false, state: "synced", localOnly: [], exports: [], awaiting: [], exportable: [], claimable: false, heldBack: { asked: [], kept: [] }, visibility: null, logWindowDays: 90, ...over });
const github = { provider: "github", config: { owner: "acme", repo: "app-tomrade", branch: "main" } };
const files = (status: Partial<FilesStatus> = {}, remote: FilesInfo["remote"] = null): FilesInfo => ({ projectId: "p", dir: "/hub/p/files", remote, status: { state: remote ? "synced" : "local", location: null, lastSyncAt: null, ...status } as FilesStatus });
const shared = { backend: "github", config: {} };

describe("the project's data", () => {
  it("without a remote is not set up, however well the folder agrees", () => {
    expect(dataPlace(info()).state).toBe("unset");
    expect(dataPlace(info({ localOnly: ["data"] })).state).toBe("local");
    // The choice made for the files says nothing about the data.
    expect(dataPlace(info({ localOnly: ["files"] })).state).toBe("unset");
    expect(dataPlace(undefined).state).toBe("unknown");
  });

  it("with a remote follows its sync, and in a code repository goes with it", () => {
    const bound = info({ git: "dedicated", remote: github, localOnly: ["data"] });
    expect(dataPlace(bound).state).toBe("synced");
    expect(dataPlace(bound, "ahead").state).toBe("waiting");
    expect(dataPlace(bound, "offline").state).toBe("offline");
    expect(dataPlace(bound, "diverged").state).toBe("conflicted");
    expect(dataPlace(bound, "error").state).toBe("failed");
    expect(dataPlace(info({ git: "shared" })).state).toBe("carried");
  });

  it("in step but for files that wait for a decision is counted, until there is one", () => {
    const held = (heldBack: StorageInfo["heldBack"]) => dataPlace(info({ git: "dedicated", remote: github, heldBack }));
    const env = { path: ".env", count: 1, some: [".env"] };
    expect(held({ asked: [env], kept: [] }).state).toBe("held");
    expect(countNeeds([held({ asked: [env], kept: [] })])).toBe(1);
    expect(held({ asked: [], kept: [env] }).state).toBe("synced");
  });

  it("whose folder is gone says that first", () => {
    expect(dataPlace(info({ localOnly: ["data"] }), "unavailable").state).toBe("failed");
    expect(dataPlace(info({ git: "shared" }), "error").state).toBe("failed");
  });
});

it("the files have a remote of their own to miss, and a failed exchange that a retry mends is not one to look at", () => {
  expect(filesPlace(files(), info({ git: "dedicated", remote: github })).state).toBe("unset");
  expect(filesPlace(files(), info({ localOnly: ["files"] })).state).toBe("local");
  expect(filesPlace(files({}, shared), info()).state).toBe("synced");
  expect(filesPlace(files({ state: "conflicted" }, shared), info()).state).toBe("conflicted");
  expect(filesPlace(files({ state: "error", failure: "network" }, shared), info()).state).toBe("offline");
  expect(filesPlace(files({ state: "error", failure: "credentials" }, shared), info()).state).toBe("failed");
  // No folder: the data says so, and one thing missing is counted once.
  expect(filesPlace({ ...files(), dir: null }, info({ dir: null })).state).toBe("unknown");
});

describe("the code", () => {
  const board = (repoId: string | null): Board => ({ id: `b-${repoId}`, projectId: "p", name: "b", icon: "", note: null, rank: 0, repoId, repoPath: "", createdAt: 0, updatedAt: 0 });
  const repo = (id: string): Repo => ({ id, projectId: "p", remote: `https://github.com/acme/${id}`, name: id, defaultBranch: "main", createdAt: 0, updatedAt: 0 });
  const here = (id: string) => ({ remote: `https://github.com/acme/${id}`, checkout: `/code/${id}`, runInCheckout: false, pullDefault: true });
  const state = (repoId: string, remote: RepoStateView["remote"], remoteCause: RepoStateView["remoteCause"] = null) => ({ repoId, remote, remoteCause }) as RepoStateView;

  it("is no gap in a project without any, and is one where a workstream has no folder here", () => {
    expect(codePlace([], [board(null)], [], []).state).toBe("none");
    expect(codePlace([repo("app")], [board("app")], [], []).state).toBe("away");
    // Nothing stands on it, so nothing misses its folder.
    expect(codePlace([repo("app")], [board(null)], [], []).state).toBe("unchecked");
    expect(codePlace(undefined, [], [], []).state).toBe("unknown");
  });

  it("is reachable at best, never said to be synced", () => {
    const of = (...states: RepoStateView[]) => codePlace([repo("app"), repo("web")], [board("app"), board("web")], [here("app"), here("web")], states).state;
    expect(of(state("app", "ok"), state("web", "ok"))).toBe("reachable");
    expect(of(state("app", "ok"), state("web", "unreachable", "credentials"))).toBe("failed");
    expect(of(state("app", "ok"), state("web", "unreachable", "network"))).toBe("offline");
    expect(of(state("app", "none"), state("web", "none"))).toBe("local");
    expect(of()).toBe("unchecked");
  });
});

it("counts what a person has to settle, and neither a choice nor a network that is down", () => {
  const at = (state: ReturnType<typeof dataPlace>["state"]) => ({ kind: "data" as const, state });
  expect(countNeeds(["unset", "away", "failed", "conflicted"].map((s) => at(s as never)))).toBe(4);
  expect(countNeeds(["local", "carried", "none", "offline", "waiting", "synced", "unknown", "reachable"].map((s) => at(s as never)))).toBe(0);
});

describe("setting up in one go", () => {
  it("offers one repository for both first, and only fills what has no remote", () => {
    expect(setupPlans(info(), files(), true)).toEqual({ kinds: ["data", "files"], plans: ["one", "two", "own", "local"], beside: null });
    expect(setupPlans(info(), files({}, shared), true)).toMatchObject({ kinds: ["data"], plans: ["single", "own", "local"] });
    expect(setupPlans(info({ git: "shared" }), files(), true)).toMatchObject({ kinds: ["files"], plans: ["single", "own", "local"] });
    expect(setupPlans(info({ git: "dedicated", remote: github }), files({}, shared), true).kinds).toEqual([]);
    expect(setupPlans(info(), files(), false).plans).toEqual(["own", "local"]);
  });

  it("puts files beside the project's data on a branch of their own, only in a repository known to be private", () => {
    const bound = (over: Partial<StorageInfo>) => setupPlans(info({ git: "dedicated", remote: github, ...over }), files(), true);
    expect(bound({ visibility: "private" })).toMatchObject({ plans: ["beside", "single", "own", "local"], beside: { owner: "acme", repo: "app-tomrade", branch: "files" } });
    expect(bound({ visibility: "private", remote: { ...github, config: { ...github.config, branch: "files" } } }).beside?.branch).toBe("project-files");
    expect(bound({ visibility: "public" }).beside).toBeNull();
    expect(bound({ visibility: null }).beside).toBeNull();
    expect(bound({ visibility: "private", remote: { provider: "git", config: { remote: "x", branch: "main" } } }).beside).toBeNull();
  });

  it("names a repository GitHub takes, whatever script the project's name is in", () => {
    expect(repoNameFor("My App", "MYA")).toBe("my-app-tomrade");
    expect(repoNameFor("渐进", "ISS")).toBe("iss-tomrade");
    expect(filesRepoNameFor("my-app-tomrade")).toBe("my-app-files");
    expect(filesRepoNameFor("acme/notes")).toBe("acme/notes-files");
  });

  it("takes a name GitHub takes, and none that is a path or lost its end", () => {
    expect(["notes", "acme/notes", "a.b_c-d"].every(isRepoName)).toBe(true);
    expect(["", ".", "..", "acme/..", "notes.git", "a/b/c", "-x y", "x".repeat(95)].some(isRepoName)).toBe(false);
  });
});

it("asks nothing for the sample, which syncs nowhere by design", () => {
  expect(countNeeds([forSample(dataPlace(info())), forSample(filesPlace(files(), info()))])).toBe(0);
  expect(forSample(dataPlace(info(), "error")).state).toBe("failed");
});
