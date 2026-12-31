import type { RepoStateView } from "@tomradex/code-link";
import type { Board, Repo } from "@tomradex/domain";
import type { FilesInfo, FilesStatus } from "@tomradex/files";
import type { CheckoutView } from "@tomradex/repos";
import type { StorageInfo, StorageStatus } from "@tomradex/storage";
import type { MessageKey } from "./i18n";
import { normalizeRemote, unplacedWorkstreams } from "./remotes";

/** The three things a project is made of, each kept somewhere on this machine and perhaps at a remote. */
export type PlaceKind = "data" | "code" | "files";

/**
 * One vocabulary for all three. `unset`: nobody decided about a remote yet; `local`: the person decided against one;
 * `carried`: it lies in the person's own code repository, whose git is theirs; `reachable`: a code remote that answers,
 * which says nothing of being in step; `held`: in step but for files the person has to decide about; `away`: not on this machine; `none`: the project has no code.
 */
export type PlaceState = "unknown" | "synced" | "waiting" | "unset" | "local" | "carried" | "reachable" | "unchecked" | "none" | "offline" | "conflicted" | "held" | "failed" | "away";

export interface Place {
  kind: PlaceKind;
  state: PlaceState;
}

/** What a person has to do something about. Being offline mends itself, so it is shown and not counted. */
const NEEDS: ReadonlySet<PlaceState> = new Set(["unset", "conflicted", "held", "failed", "away"]);
const needsPerson = (place: Place): boolean => NEEDS.has(place.state);
export const countNeeds = (places: Place[]): number => places.filter(needsPerson).length;

/** The sample project is this computer's alone, and syncs nowhere by design. */
export const forSample = (place: Place): Place => (place.state === "unset" ? { ...place, state: "local" } : place);

export function dataPlace(info: StorageInfo | undefined, state: StorageStatus["state"] | undefined = info?.state): Place {
  const at = (state: PlaceState): Place => ({ kind: "data", state });
  if (!info) return at("unknown");
  if (state === "error" || state === "unavailable") return at("failed");
  if (state === "diverged") return at("conflicted");
  if (info.heldBack.asked.length) return at("held");
  if (info.git === "shared") return at("carried");
  if (!info.remote) return at(info.localOnly.includes("data") ? "local" : "unset");
  if (state === "offline") return at("offline");
  return at(state === "ahead" || state === "behind" || state === "syncing" ? "waiting" : "synced");
}

/** Failures that a retry, not a person, puts right. */
const PASSING: ReadonlySet<FilesStatus["failure"]> = new Set(["network", "interrupted", "locked"] as const);

export function filesPlace(files: Pick<FilesInfo, "dir" | "remote" | "status"> | undefined, info: StorageInfo | undefined, status: FilesStatus | undefined = files?.status): Place {
  const at = (state: PlaceState): Place => ({ kind: "files", state });
  // Without a folder the project's data says so already.
  if (!files || !info || !files.dir) return at("unknown");
  if (status?.state === "conflicted" || status?.state === "diverged") return at("conflicted");
  if (status?.state === "offline" || (status?.failure && PASSING.has(status.failure))) return at("offline");
  if (status?.state === "error" || status?.state === "unavailable") return at("failed");
  if (!files.remote) return at(info.localOnly.includes("files") ? "local" : "unset");
  return at(status?.state === "ahead" || status?.state === "behind" || status?.state === "syncing" ? "waiting" : "synced");
}

export function codePlace(repos: Repo[] | undefined, boards: Board[] | undefined, checkouts: CheckoutView[] | undefined, states: RepoStateView[] | undefined): Place {
  const at = (state: PlaceState): Place => ({ kind: "code", state });
  if (!repos || !boards || !checkouts) return at("unknown");
  if (!repos.length) return at("none");
  if (unplacedWorkstreams(boards, repos, checkouts).length) return at("away");
  // A repository no workstream stands on needs no folder, and says nothing here.
  const placed = new Set(checkouts.filter((c) => c.checkout && !c.problem).map((c) => c.remote));
  const here = repos.filter((r) => placed.has(normalizeRemote(r.remote)));
  if (!here.length) return at("unchecked");
  const of = here.map((r) => states?.find((s) => s.repoId === r.id));
  const down = of.filter((s) => s?.remote === "unreachable");
  if (down.length) return at(down.every((s) => s!.remoteCause === "network") ? "offline" : "failed");
  if (of.every((s) => s?.remote === "none")) return at("local");
  return at(of.some((s) => s?.remote === "ok") ? "reachable" : "unchecked");
}

/** Shape first: the icon and the word carry a state, the tone only confirms it. */
export const PLACE_LOOK: Record<PlaceState, { icon: "i-check" | "i-ring" | "i-monitor" | "i-warn" | "i-clock" | null; tone: "ok" | "open" | "bad" | "quiet"; label: MessageKey }> = {
  unknown: { icon: null, tone: "quiet", label: "places.stateUnknown" },
  synced: { icon: "i-check", tone: "ok", label: "places.stateSynced" },
  waiting: { icon: "i-clock", tone: "quiet", label: "places.stateWaiting" },
  unset: { icon: "i-ring", tone: "open", label: "places.stateUnset" },
  local: { icon: "i-monitor", tone: "quiet", label: "places.stateLocal" },
  carried: { icon: "i-check", tone: "ok", label: "places.stateCarried" },
  reachable: { icon: "i-check", tone: "ok", label: "places.stateReachable" },
  unchecked: { icon: "i-clock", tone: "quiet", label: "places.stateUnchecked" },
  none: { icon: null, tone: "quiet", label: "places.stateNone" },
  offline: { icon: "i-warn", tone: "quiet", label: "places.stateOffline" },
  conflicted: { icon: "i-warn", tone: "bad", label: "places.stateConflicted" },
  held: { icon: "i-ring", tone: "open", label: "places.stateHeld" },
  failed: { icon: "i-warn", tone: "bad", label: "places.stateFailed" },
  away: { icon: "i-warn", tone: "bad", label: "places.stateAway" }
};

/** A repository name GitHub takes, from the project's; one without a Latin letter in it goes by the ticket prefix. */
export function repoNameFor(name: string, keyPrefix: string): string {
  const slug = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return `${slug || keyPrefix.toLowerCase()}-tomrade`;
}

/** An owner may be named before the repository, as GitHub writes it. Room is left for the files' own name beside it. */
export const isRepoName = (name: string): boolean => /^([A-Za-z0-9-]+\/)?[A-Za-z0-9._-]{1,94}$/.test(name) && !/(^|\/)\.{1,2}$/.test(name) && !/\.git$/i.test(name);

/** The files' own repository beside the project's. */
export const filesRepoNameFor = (repo: string): string => `${repo.replace(/-tomrade$/, "")}-files`;

/**
 * Ways to give what has no remote one. `one`: a new repository for both, a branch each; `two`: a new one each;
 * `single`: a new one for the only thing missing; `beside`: the files into the project's own repository, on a branch
 * of their own; `own`: a repository chosen by hand; `local`: none, by choice. The first is the one to suggest.
 */
export type SetupPlan = "one" | "two" | "single" | "beside" | "own" | "local";

export interface SetupOffer {
  kinds: PlaceKind[];
  plans: SetupPlan[];
  /** For `beside`: the project's repository, on the branch the files would take. */
  beside: { owner: string; repo: string; branch: string } | null;
}

/** `hosted`: a host that can make repositories is there for the project's data and its files. */
export function setupPlans(info: Pick<StorageInfo, "dir" | "git" | "remote" | "visibility">, files: Pick<FilesInfo, "dir" | "remote">, hosted: boolean): SetupOffer {
  const kinds: PlaceKind[] = [...(info.dir && info.git !== "shared" && !info.remote ? (["data"] as const) : []), ...(files.dir && !files.remote ? (["files"] as const) : [])];
  const config = info.git === "dedicated" && info.remote?.provider === "github" ? (info.remote.config as { owner?: string; repo?: string; branch?: string }) : null;
  // Only into a repository known to be private: the files were never meant for everyone.
  const beside = hosted && kinds.join() === "files" && config?.owner && config.repo && info.visibility === "private" ? { owner: config.owner, repo: config.repo, branch: config.branch === "files" ? "project-files" : "files" } : null;
  const plans: SetupPlan[] = [...(beside ? (["beside"] as const) : []), ...(!hosted ? [] : kinds.length > 1 ? (["one", "two"] as const) : (["single"] as const)), "own", "local"];
  return { kinds, plans, beside };
}
