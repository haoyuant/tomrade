/** A plugin's rows that are also files a person reads: both in one commit, and never a mix of two machines' files that nobody wrote. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import type { Context } from "cordis";
import { disposeFresh, fresh, settle } from "@tomradex/testkit";
import { ARTIFACT_DIR, Storage, putCopies, type ContestedRow, type CopySides, type FoundCopies } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-copies-"));
afterAll(async () => {
  await disposeFresh();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
let n = 0;
const tmp = (name: string) => {
  const dir = path.join(root, `${name}-${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0 };

async function machine(device: string) {
  const heard = { looks: [] as FoundCopies[], merging: [] as (CopySides | null)[], contested: [] as ContestedRow[][] };
  const lines = {
    name: "lines",
    inject: ["db", "storage"],
    apply(ctx: Context) {
      ctx.db.migrate("lines", [{ version: 1, up: "CREATE TABLE plugin_lines_all (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT, by TEXT, place INTEGER, updated_at INTEGER)" }], {
        tables: { plugin_lines_all: { project: "project_id", export: { order: "id", always: true, latest: { clock: "updated_at", together: ["body", "by"] } } } }
      });
      ctx.on("storage/contested", (_id, rows) => void heard.contested.push(rows));
      ctx.storage.writesCopies({
        id: "lines",
        under: ["lines.md", "pages"],
        rows: { namespace: "lines", tables: ["plugin_lines_all"] },
        owns: (rel) => rel === "lines.md" || /^pages\/\w+\.md$/.test(rel),
        look: (_id, there) => void heard.looks.push(there),
        merging: (_id, sides) => void heard.merging.push(sides),
        write: (id) => {
          const rows = ctx.db.for(id).prepare("SELECT body, by FROM plugin_lines_all ORDER BY place, id").all() as { body: string; by: string }[];
          return new Map([["lines.md", rows.length ? rows.map((r) => `${r.body} (${r.by})\n`).join("") : null], ["elsewhere.md", "not its own"]]);
        }
      });
    }
  };
  const bag = await fresh({ hubDir: tmp("hub"), cacheDir: tmp("cache"), device, plugins: [[Storage, QUIET], storageGit, lines] });
  await bag.ctx.storage.ready;
  const { storage } = bag.ctx;
  const at = (id: string) => ({
    heard,
    dir: path.join(storage.entry(id)!.dir!, ARTIFACT_DIR),
    put: (line: string, body: string, by: string, place: number, at: number) => void bag.ctx.db.for(id).prepare("INSERT OR REPLACE INTO plugin_lines_all VALUES (?, ?, ?, ?, ?, ?)").run(line, id, body, by, place, at),
    sync: () => storage.sync(id),
    /** Committed here before the remote's news is taken in. */
    publish: () => storage.publish(id),
    lines: () => fs.readFileSync(path.join(storage.entry(id)!.dir!, ARTIFACT_DIR, "lines.md"), "utf8")
  });
  return { ...bag, storage, at };
}

async function two() {
  const remote = tmp("remote");
  git(["init", "--bare", "-b", "main", "."], remote);
  const first = await machine("first");
  const id = first.project.id;
  const a = first.at(id);
  a.put("1", "one", "a", 1, 1);
  a.put("2", "two", "a", 2, 1);
  await first.storage.bind(id, "git", { remote, branch: "main" });
  await a.sync();
  const second = await machine("second");
  await second.storage.attachRemote("git", { remote, branch: "main" });
  await settle();
  return { a, b: second.at(id), remote };
}

it("writes the file with the rows, in one commit, and never outside what the plugin owns", async () => {
  const { a, remote } = await two();
  expect(git(["show", "main:.tomrade/lines.md"], remote)).toBe("one (a)\ntwo (a)");
  expect(fs.existsSync(path.join(a.dir, "elsewhere.md"))).toBe(false);
  a.put("3", "three", "a", 3, 2);
  await a.sync();
  const commits = (file: string) => git(["log", "--format=%H", "main", "--", file], remote).split("\n");
  expect(commits(".tomrade/lines.md")).toEqual(commits(".tomrade/plugins/lines/plugin_lines_all.jsonl"));
});

it("settles a row both changed by its clock, keeps what belongs together, and tells of it", async () => {
  const { a, b } = await two();
  a.put("1", "one, by a", "a", 1, 10);
  b.put("1", "one, by b", "b", 9, 20);
  a.put("2", "two, by a", "a", 2, 40);
  b.put("2", "two, by b", "b", 2, 30);
  await a.sync();
  await b.sync();
  await a.sync();
  for (const m of [a, b]) expect(m.lines()).toBe("two, by a (a)\none, by b (b)\n");
  expect(b.heard.contested).toHaveLength(1);
  expect(b.heard.contested[0]!.map((r) => [r.table, r.ours?.body, r.theirs?.body])).toEqual([["plugin_lines_all", "one, by b", "one, by a"], ["plugin_lines_all", "two, by b", "two, by a"]]);
});

it("gives each side's files of a merge as they were, and leaves none of them mixed", async () => {
  const { a, b } = await two();
  fs.mkdirSync(path.join(a.dir, "pages"));
  fs.writeFileSync(path.join(a.dir, "pages", "one.md"), "by hand\n");
  a.put("3", "three", "a", 3, 2);
  await a.sync();
  b.put("4", "four", "b", 4, 2);
  await b.publish();
  const [sides] = b.heard.merging;
  expect(b.heard.merging).toHaveLength(1);
  expect(Object.entries(sides!).map(([side, place]) => [side, [...place.files], place.rows?.get("plugin_lines_all")?.map((row) => row.body)])).toEqual([
    ["base", [["lines.md", "one (a)\ntwo (a)\n"]], ["one", "two"]],
    ["ours", [["lines.md", "one (a)\ntwo (a)\nfour (b)\n"]], ["one", "two", "four"]],
    ["theirs", [["lines.md", "one (a)\ntwo (a)\nthree (a)\n"], ["pages/one.md", "by hand\n"]], ["one", "two", "three"]]
  ]);
  expect(b.lines()).toBe("one (a)\ntwo (a)\nthree (a)\nfour (b)\n");
});

it("says what is there but is no text to go by", async () => {
  const { a } = await two();
  fs.mkdirSync(path.join(a.dir, "pages"));
  fs.writeFileSync(path.join(a.dir, "pages", "bytes.md"), Buffer.from([0xff, 0xfe, 0x41]));
  fs.writeFileSync(path.join(a.dir, "pages", "conflict.md"), "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> theirs\n");
  fs.writeFileSync(path.join(a.dir, "pages", "heading.md"), "A heading\n=======\n");
  if (process.platform !== "win32") fs.symlinkSync(path.join(root, "nowhere"), path.join(a.dir, "pages", "link.md"));
  a.heard.looks.length = 0;
  await a.sync();
  const last = a.heard.looks.at(-1)!;
  expect([...last.files.keys()]).toEqual(["lines.md", "pages/heading.md"]);
  expect(last.unread).toEqual(["pages/bytes.md", "pages/conflict.md", ...(process.platform === "win32" ? [] : ["pages/link.md"])]);
});

it("puts no file where its name leads elsewhere", async () => {
  const { a } = await two();
  const names = ["pages/../../out.md", "../out.md", "/out.md", "pages//one.md", "pages\\..\\one.md", ""];
  const refused = putCopies(a.dir, new Map([...names.map((name) => [name, "x"] as const), ["pages/ok.md", "x"]])).map(({ rel }) => rel);
  expect([refused, fs.readdirSync(path.join(a.dir, "pages")), fs.existsSync(path.join(a.dir, "..", "out.md"))]).toEqual([names, ["ok.md"], false]);
});
