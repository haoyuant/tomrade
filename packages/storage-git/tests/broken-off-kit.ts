/**
 * A machine with a teammate's news still to come, and Tomrade broken off while it takes them in.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, vi } from "vitest";
import { ARTIFACT_DIR, Storage, readArtifact, type ProjectState } from "@tomradex/storage";
import { bareRemote, bind, git, mate, owner } from "./ticks-kit.js";

export const titles = (m: Awaited<ReturnType<typeof mate>>) => m.items.list({ projectId: m.id }).map((i) => i.title);
export const page = (state: ProjectState, body: string) => void state.plugins.notes!.plugin_notes_pages!.push({ ...state.plugins.notes!.plugin_notes_pages![0], id: "p3", body });
/** Two machines, news of the mate on the remote, and here maybe a commit that could not be pushed. */
export async function behind(unpushed = true) {
  const a = await owner();
  const remote = bareRemote();
  await bind(a, remote);
  const b = await mate(remote);
  b.ticket("From the mate");
  fs.writeFileSync(path.join(b.dir(), "README.md"), "from the mate\n");
  await b.sync();
  const offline = async (during: () => Promise<unknown>) => {
    fs.renameSync(remote, `${remote}.away`);
    await during().finally(() => fs.renameSync(`${remote}.away`, remote));
  };
  if (unpushed) {
    a.ticket("Not pushed yet");
    await offline(() => a.storage.publish(a.id));
  }
  return { a, b, remote, offline };
}

/** Has one git step of the project's folder go as `how` says, the first time. */
export function midway(m: { storage: Storage; dir(): string }, step: string, how: (real: () => Promise<unknown>) => Promise<unknown>) {
  type Steps = Record<string, (...args: unknown[]) => Promise<unknown>>;
  const steps = Object.getPrototypeOf((m.storage as unknown as { git(dir: string): Steps }).git(m.dir())) as Steps;
  const real = steps[step]!;
  const spy = vi.spyOn(steps, step).mockImplementation(async function (this: Steps, ...args) {
    if (this.dir as unknown !== m.dir()) return real.apply(this, args);
    spy.mockRestore();
    return how(() => real.apply(this, args));
  });
  return () => spy.mockRestore();
}

export const CUT = new Error("cut off");
export const items = `${ARTIFACT_DIR}/state/items.jsonl`;
/** The next sync ends where `step` is next called; `first` is what is done of it. */
export const cutAt = async (m: Awaited<ReturnType<typeof owner>>, step: string, first: (real: () => Promise<unknown>) => unknown = () => undefined) => {
  const off = midway(m, step, async (real) => {
    await first(real);
    throw CUT;
  });
  await expect(m.sync()).rejects.toThrow("cut off");
  off();
};
/** Files of the snapshot are put in place one by one; the third is not. */
export const tornWrite = (dir: string) => {
  const real = fs.renameSync;
  let left = 2;
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to).startsWith(path.join(dir, ARTIFACT_DIR)) && left-- <= 0) throw CUT;
    real(from, to);
  });
  return () => spy.mockRestore();
};
export const readme = (m: { dir(): string }) => fs.readFileSync(path.join(m.dir(), "README.md"), "utf8");
export const logOf = (m: { dir(): string }, device: string) =>
  fs.readFileSync(path.join(m.dir(), ARTIFACT_DIR, "log", `${device}.jsonl`), "utf8").trim().split("\n").flatMap((line) => (JSON.parse(line) as { id?: string }).id ?? []);
/** Every version of every file the remote ever got, on a merge's sides too. */
export const everThere = (remote: string) => git(["cat-file", "--batch-all-objects", "--batch"], remote);

export const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
/** Stopped at `step`, once the remote's files are in the folder. */
export const afterLanding = (m: Awaited<ReturnType<typeof owner>>, step: string, how: (real: () => Promise<unknown>) => Promise<unknown>) => {
  let off = () => {};
  const none = midway(m, "land", async (real) => {
    await real();
    off = midway(m, step, how);
  });
  return m.sync().finally(() => {
    off();
    none();
  });
};
export const cuts = {
  "on its way there, with nothing in the folder yet": (a) => cutAt(a, "land"),
  "while git put the files in place": (a) => cutAt(a, "land", () => {
    fs.writeFileSync(path.join(a.dir(), "README.md"), "from the mate\n");
    fs.writeFileSync(path.join(a.dir(), items), `${git(["show", `origin/main:${items}`], a.dir())}\n`);
    expect(() => readArtifact(a.dir())).toThrow();
  }),
  "with the remote's news in the folder and not here yet": (a) => cutAt(a, "land", (real) => real()),
  "with the folder half written": async (a) => {
    let off = () => {};
    const stopped = afterLanding(a, "headOrNone", async (real) => {
      const head = await real();
      off = tornWrite(a.dir());
      return head;
    });
    await expect(stopped).rejects.toThrow("cut off");
    off();
    expect(() => readArtifact(a.dir())).toThrow();
  },
  "with the folder written and not committed": (a) => expect(afterLanding(a, "commit", () => Promise.reject(CUT))).rejects.toThrow("cut off")
} satisfies Record<string, (a: Awaited<ReturnType<typeof owner>>) => Promise<unknown>>;
