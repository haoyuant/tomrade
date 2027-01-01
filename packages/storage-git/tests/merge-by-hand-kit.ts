/**
 * Two machines, and a person who merges, rebases or resets here with git themselves.
 */
import fs from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { bareRemote, git, machine } from "./git-kit.js";

export const begun = async () => {
  const a = await machine("begun");
  const remote = bareRemote();
  a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
  fs.writeFileSync(path.join(a.dir, "README.md"), "base\n");
  await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
  const b = await machine("begun-b", {}, "device-b");
  await b.storage.attachRemote("git", { remote, branch: "main" });
  b.items.create({ title: "Theirs", projectId: a.project.id, boardId: a.board.id, by: "human" });
  return { a, b, remote };
};
export const titles = (m: { items: { list(q: { projectId: string }): { title: string }[] } }, projectId: string) => m.items.list({ projectId }).map((i) => i.title).sort();
export const as = ["-c", "user.email=a@localhost", "-c", "user.name=A"];
export const tryGit = (args: string[], dir: string) => { try { git(args, dir); } catch { /* it stops at a conflict */ } };

/** Theirs pushed, ours committed while the remote was out of reach, and the person at it with git. */
export const both = async (step: string[]) => {
  const { a, b, remote } = await begun();
  const theirDir = b.storage.entry(a.project.id)!.dir!;
  fs.mkdirSync(path.join(theirDir, ".tomrade", "docs"), { recursive: true });
  fs.writeFileSync(path.join(theirDir, ".tomrade", "docs", "plan.md"), "theirs\n");
  await b.storage.sync(a.project.id);
  fs.renameSync(remote, `${remote}-away`);
  a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
  fs.mkdirSync(path.join(a.dir, ".tomrade", "docs"), { recursive: true });
  fs.writeFileSync(path.join(a.dir, ".tomrade", "docs", "plan.md"), "ours\n");
  await a.storage.sync(a.project.id).catch(() => {});
  fs.renameSync(`${remote}-away`, remote);
  git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir);
  tryGit([...as, ...step], a.dir);
  return { a, b, remote };
};
export const all = (dir: string): Record<string, string> => Object.fromEntries((fs.readdirSync(dir, { recursive: true }) as string[]).filter((rel) => !rel.startsWith(".git") && fs.statSync(path.join(dir, rel)).isFile()).map((rel) => [rel, fs.readFileSync(path.join(dir, rel), "utf8")]));

export const during = async (m: Awaited<ReturnType<typeof both>>["a"], title: string) => {
  m.items.create({ title, projectId: m.project.id, boardId: m.board.id, by: "human" });
  await m.storage.publish(m.project.id, "write").catch(() => {});
};
/** The titles of the tickets the logs in the folder tell the making of. */
const logged = (dir: string) => fs.readdirSync(path.join(dir, ".tomrade", "log")).flatMap((name) => fs.readFileSync(path.join(dir, ".tomrade", "log", name), "utf8").split("\n"))
  .flatMap((line) => { try { const op = JSON.parse(line) as { op?: string; entity?: string; patch?: { title?: string } }; return op.op === "create" && op.entity === "item" ? [op.patch?.title] : []; } catch { return []; } }).sort();
export const settled = async ({ a, b, remote }: Awaited<ReturnType<typeof both>>, all: string[]) => {
  await a.storage.reconcile(a.project.id);
  expect((await a.storage.sync(a.project.id)).state).toBe("synced");
  for (const m of [b, a, b]) await m.storage.sync(a.project.id);
  const tip = git(["rev-parse", "main"], remote);
  for (const m of [a, b]) await m.storage.sync(a.project.id);
  // Neither goes on telling the other the same.
  expect(git(["rev-parse", "main"], remote)).toBe(tip);
  for (const m of [a, b]) {
    expect(titles(m, a.project.id)).toEqual(all);
    expect((await m.storage.statusFor(a.project.id)).state).toBe("synced");
    expect(logged(m.storage.entry(a.project.id)!.dir!)).toEqual(expect.arrayContaining(all));
  }
  expect(() => git(["grep", "-q", "-E", "<<<<<<<|>>>>>>>", "main", "--", ".tomrade/project.json", ".tomrade/state", ".tomrade/plugins", ".tomrade/log"], remote)).toThrow();
};
export const everyone = ["During", "Later", "Mine", "Theirs"];
export const later = () => new Promise((resolve) => setTimeout(resolve, 1100));

// Every way a person can have settled `.tomrade`, to the loss of one side or to files that do not read.
export const ways: [string, (dir: string) => void][] = [
  ["ours", (dir) => git(["checkout", "HEAD", "--", ".tomrade"], dir)],
  ["theirs", (dir) => git(["checkout", "origin/main", "--", ".tomrade"], dir)],
  ["with the marks left in", () => {}],
  ["with the marks taken out", (dir) => {
    for (const rel of git(["diff", "--name-only", "--diff-filter=U"], dir).split("\n").filter(Boolean)) {
      const at = path.join(dir, rel);
      fs.writeFileSync(at, fs.readFileSync(at, "utf8").split("\n").filter((line) => !/^(<{7}|={7}|>{7})/.test(line)).join("\n"));
    }
  }]
];

/** Theirs pushed and fetched, and nothing of ours that they lack. */
export const onlyTheirs = async () => {
  const { a, b, remote } = await begun();
  await b.storage.sync(a.project.id);
  git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir);
  return { a, b, remote };
};

/** The person's merge, settled and pushed by hand. */
export const pushedByHand = (dir: string, settle: (dir: string) => void) => {
  tryGit([...as, "merge", "-q", "origin/main"], dir);
  settle(dir);
  git(["add", "-A"], dir);
  git([...as, "commit", "-q", "-m", "merged by hand"], dir);
  git(["push", "-q", "origin", "HEAD:main"], dir);
};

export const titled = (m: { items: Awaited<ReturnType<typeof both>>["b"]["items"] }, id: string, from: string, to: string) => m.items.update(id, m.items.list({ projectId: id }).find((i) => i.title === from)!.id, { title: to }, "human");

/** Two tickets everyone has. */
export const twoShared = async () => {
  const { a, b, remote } = await begun();
  const id = a.project.id;
  a.items.create({ title: "Second", projectId: id, boardId: a.board.id, by: "human" });
  await a.storage.sync(id);
  await b.storage.sync(id);
  await a.storage.sync(id);
  return { a, b, remote, id };
};
