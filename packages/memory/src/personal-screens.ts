import type {} from "@tomradex/ipc";
import { overlap } from "@tomradex/domain";
import type { Context } from "cordis";
import type { Elsewhere, Found } from "./elsewhere.js";
import { pointsIn } from "./elsewhere.js";
import { Full, Moved, Unfit, PERSONAL_MAX, PERSONAL_TEXT_MAX, offeredBy, personalStanding, projectsOf, type Personal, type PersonalInput, type PersonalKind, type PersonalStanding, type PersonalVerdict } from "./personal.js";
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
  offered: { by: string; projectId: string | null; said: string | null; doubted: boolean } | null;
  /** Something in use that says about the same. */
  like: string | null;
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
  forgetLessons(projectId: string | null): Promise<void>;
  words(): ReturnType<typeof MEMORY_WORDS>;
}

/** The person's side of what is their own. */
export function servePersonal(ctx: Context, own: Personal, host: PersonalHost): void {
  const page = (): PersonalPage => {
    const all = own.entries();
    const inUse = all.filter((entry) => personalStanding(entry) === "inUse");
    const entries = all.map((entry): PersonalView => {
      const offered = offeredBy(entry);
      const standing = personalStanding(entry);
      const near = standing === "waits" ? [...inUse, ...(offered?.projectId ? host.rulesOf(offered.projectId) : [])].find((one) => one.id !== entry.id && overlap(one.title, entry.title) >= ALIKE) : undefined;
      return {
        id: entry.id, rev: entry.rev, kind: entry.kind as PersonalKind, text: shown(entry.title), standing, projects: projectsOf(entry)?.slice() ?? null,
        offered: offered && { by: offered.by, projectId: offered.projectId, said: offered.said === null ? null : shown(offered.said), doubted: offered.doubted },
        like: near ? shown(near.title) : null, at: entry.updatedAt
      };
    });
    return { on: host.on(), entries, max: PERSONAL_MAX, textMax: PERSONAL_TEXT_MAX, broken: own.broken(), left: host.left() };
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
  ctx.ipc.handle("memory.judgePersonal", (id, rev, verdict) => then(() => own.judge(id, rev, verdict)));
  ctx.ipc.handle("memory.removePersonal", (id, rev) => then(() => own.remove(id, rev)));
  ctx.ipc.handle("memory.forgetLessons", (projectId) => host.forgetLessons(projectId));
  ctx.ipc.handle("memory.personalElsewhere", async () => pointsIn(await host.elsewhere(), own.entries().filter((entry) => personalStanding(entry) !== "declined").map(({ title }) => title)));
}
