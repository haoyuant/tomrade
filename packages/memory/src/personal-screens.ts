import type {} from "@tomradex/ipc";
import { overlap } from "@tomradex/domain";
import type { Context } from "cordis";
import type { Elsewhere, Found } from "./elsewhere.js";
import { pointsIn } from "./elsewhere.js";
import { dueOf, type Due } from "./due.js";
import type { Ledger } from "./ledger.js";
import type { Choice, PersonalCopy, PlaceState } from "./personal-copy.js";
import { OWN, Full, Moved, Unfit, PERSONAL_MAX, PERSONAL_TEXT_MAX, changeOf, offeredBy, personalStanding, projectsOf, type Personal, type PersonalInput, type PersonalKind, type PersonalStanding, type PersonalVerdict } from "./personal.js";
import { shown } from "./text.js";
import type { Stored } from "./types.js";
import type { MEMORY_WORDS } from "./words.js";

export interface PersonalView {
  id: string;
  /** Another whenever anything of it is: the person's answer names what they read. */
  rev: string;
  kind: PersonalKind;
  text: string;
  standing: PersonalStanding;
  /** Null for all of them. */
  projects: string[] | null;
  /** Null for what the person wrote themselves. */
  offered: { by: string; projectId: string | null; said: string | null; doubted: boolean; /** The place somebody wrote it in. */ place: string | null } | null;
  /** What it was made from, and takes the place of once the person agrees. */
  replaces: { text: string; kind: PersonalKind; projects: string[] | null } | null;
  /** Why the person is to look at it again. */
  due: Due | null;
  /** Something in use that says about the same. */
  like: string | null;
  /** Its copy was deleted where copies are kept. */
  missing: boolean;
  at: number;
}

export interface PersonalPage {
  on: boolean;
  entries: PersonalView[];
  max: Record<PersonalKind, number>;
  textMax: number;
  /** How many are kept that do not read. */
  broken: number;
  /** Lessons kept here of projects that were removed, for the day one comes back. */
  left: number;
  /** Where a copy is kept, and why that cannot be reached now. */
  place: PlaceState;
  /** Where plugins offer to keep one. */
  places: { id: string; title: string; folder: boolean }[];
}

declare module "@tomradex/ipc" {
  interface Channels {
    "memory.personal": () => PersonalPage;
    /** `id` and `rev` null for a new one. */
    "memory.savePersonal": (id: string | null, rev: string | null, input: PersonalInput) => PersonalPage;
    "memory.judgePersonal": (id: string, rev: string, verdict: PersonalVerdict) => PersonalPage;
    /** For good. */
    "memory.removePersonal": (id: string, rev: string) => PersonalPage;
    /** Deletes, for good, the lessons kept here of a project; null for those of all that were removed. */
    "memory.forgetLessons": (projectId: string | null) => void;
    /** Writes a copy there and keeps it up; `HERE` ends that. `agreed`: the person knows that it may leave this computer. */
    "memory.choosePlace": (id: string, folder: string | null, agreed: boolean) => Choice;
    /** Writes one again whose copy was deleted. */
    "memory.putBackPersonal": (id: string) => PersonalPage;
    /** Reads what the person told their agents outside Tomrade, only as they ask for it. */
    "memory.personalElsewhere": () => { found: Found[]; skipped: number };
  }
}

/** Two sentences this alike are shown side by side; which is right is the person's to say. */
const ALIKE = 0.45;
const UNFIT = { short: "personalShort", long: "personalLong", comment: "personalComment", secret: "personalSecret" } as const;

export interface PersonalHost {
  on(): boolean;
  inTurn<T>(run: () => Promise<T>): Promise<T>;
  /** Rules of the project an offer came from, which may say the same already. */
  rulesOf(projectId: string): Pick<Stored, "id" | "title">[];
  elsewhere(): Promise<Elsewhere[]>;
  left(): number;
  ledger: Ledger;
  copy: PersonalCopy;
  forgetLessons(projectId: string | null): Promise<void>;
  words(): ReturnType<typeof MEMORY_WORDS>;
}

/** The person's side of what is their own. */
export function servePersonal(ctx: Context, own: Personal, host: PersonalHost): void {
  const page = (): PersonalPage => {
    const all = own.entries();
    const traceOf = host.ledger.traces(OWN);
    const inUse = all.filter((entry) => personalStanding(entry) === "inUse");
    const missing = host.copy.missing();
    const entries = all.map((entry): PersonalView => {
      const offered = offeredBy(entry);
      const standing = personalStanding(entry);
      const replaces = standing === "waits" || standing === "declined" ? all.find((one) => one.id === changeOf(entry) && ["inUse", "resting"].includes(personalStanding(one))) : undefined;
      const near = standing === "waits" ? [...inUse, ...(offered?.projectId ? host.rulesOf(offered.projectId) : [])].find((one) => one.id !== entry.id && one.id !== replaces?.id && overlap(one.title, entry.title) >= ALIKE) : undefined;
      return {
        id: entry.id, rev: entry.rev, kind: entry.kind as PersonalKind, text: shown(entry.title), standing, projects: projectsOf(entry)?.slice() ?? null,
        offered: offered && { by: offered.by, projectId: offered.projectId, said: offered.said === null ? null : shown(offered.said), doubted: offered.doubted, place: offered.by === "place" ? offered.via : null },
        replaces: replaces ? { text: shown(replaces.title), kind: replaces.kind as PersonalKind, projects: projectsOf(replaces)?.slice() ?? null } : null, like: near ? shown(near.title) : null, missing: standing === "inUse" && missing.has(entry.id),
        due: dueOf(entry, traceOf(entry.id), () => false, Date.now()), at: entry.updatedAt
      };
    });
    return { on: host.on(), entries, max: PERSONAL_MAX, textMax: PERSONAL_TEXT_MAX, broken: own.broken(), left: host.left(), place: host.copy.state(), places: host.copy.offered() };
  };
  const then = (run: () => Promise<void>) => host.inTurn(async () => {
    try {
      await run();
    } catch (error) {
      const w = host.words();
      if (error instanceof Moved) throw new Error(w("reviewMoved"));
      if (error instanceof Full) throw new Error(w(error.kind === "rule" ? "personalRulesFull" : "personalFactsFull", { max: error.max }));
      if (error instanceof Unfit) throw new Error(w(UNFIT[error.why], { max: PERSONAL_TEXT_MAX }));
      throw error;
    }
    return page();
  });
  ctx.ipc.handle("memory.personal", page);
  ctx.ipc.handle("memory.savePersonal", (id, rev, input) => then(() => own.save(id, rev, input)));
  ctx.ipc.handle("memory.judgePersonal", (id, rev, verdict) => then(async () => {
    await own.judge(id, rev, verdict);
    // An offer the person agreed to may have gone into the entry it was made from.
    if (own.entries().some((entry) => entry.id === id)) host.ledger.look(OWN, id, null);
  }));
  ctx.ipc.handle("memory.removePersonal", (id, rev) => then(() => own.remove(id, rev)));
  ctx.ipc.handle("memory.choosePlace", async (id, folder, agreed) => {
    try {
      return await host.copy.choose(id, folder, agreed);
    } catch (error) {
      throw new Error(host.words()("placeFailed", { why: error instanceof Error ? error.message : String(error) }));
    }
  });
  ctx.ipc.handle("memory.putBackPersonal", async (id) => {
    await host.copy.putBack(id);
    return page();
  });
  ctx.ipc.handle("memory.forgetLessons", (projectId) => host.forgetLessons(projectId));
  ctx.ipc.handle("memory.personalElsewhere", async () => pointsIn(await host.elsewhere(), own.entries().filter((entry) => personalStanding(entry) !== "declined").map(({ title }) => title)));
}
