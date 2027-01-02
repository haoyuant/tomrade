/**
 * Two machines each do something to the same table that always travels: every pair of changes, a table for each, so that one
 * run of an order of syncing tries them all. Whatever the order, each row taken away is gone and every other one is there
 * (but see `SILENT`).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "cordis";
import { afterAll, describe, expect, it, vi } from "vitest";
import { disposeFresh, fresh, settle, spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR, GitFolder, Storage, digestState, readArtifact, writeArtifact, writeHubManifest } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-grid-"));
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(root, { recursive: true, force: true });
});
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0, autoRestore: false };

type Act = { name: string; gone: string[]; made: string[] };
const act = (name: string, gone: string[] = [], made: string[] = []): Act => ({ name, gone, made });
const acts = (start: string[], who: string): Act[] => {
  const all = [act("keeps"), act("adds", [], [who])];
  if (start.length) all.push(act("clears", start), act("replaces", start, [who]));
  if (start.length > 1) all.push(act("drops one", [who === "a" ? "x" : "y"]));
  return all;
};
type Cell = { table: string; start: string[]; a: Act; b: Act; end: string[] };
const CELLS: Cell[] = [[], ["x"], ["x", "y"]]
  .flatMap((start) => acts(start, "a").flatMap((a) => acts(start, "b").map((b) => ({ start, a, b, end: [...start.filter((row) => !a.gone.includes(row) && !b.gone.includes(row)), ...a.made, ...b.made].sort() }))))
  .map((cell, i) => ({ table: `plugin_grid_t${i}`, ...cell }));
const said = (cell: Cell) => `[${cell.start}] a ${cell.a.name}, b ${cell.b.name}`;

const grid = {
  name: "grid",
  inject: ["db"],
  apply(ctx: Context) {
    ctx.db.migrate("grid", [{ version: 1, up: CELLS.map(({ table }) => `CREATE TABLE ${table} (id TEXT PRIMARY KEY, project_id TEXT NOT NULL);`).join("\n") }], {
      tables: Object.fromEntries(CELLS.map(({ table }) => [table, { project: "project_id", export: { order: "id", always: true } }]))
    });
  }
};

let n = 0;
async function machine(name: string) {
  const hubDir = path.join(root, `${name}-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({ hubDir, cacheDir: path.join(root, `cache-${n++}`), device: name, plugins: [[Storage, QUIET], storageGit] });
  await settle();
  await bag.ctx.storage.ready;
  let plugin: { dispose(): unknown };
  const on = async () => {
    plugin = (await bag.ctx.plugin(grid)) as unknown as { dispose(): unknown };
    await settle();
  };
  const off = async () => {
    await plugin.dispose();
    await settle();
  };
  await on();
  return { ...bag, storage: bag.ctx.storage, hubDir, on, off };
}
type Machine = Awaited<ReturnType<typeof machine>>;

const STEPS = ["before it landed", "half way", "once it had landed", "before it was in the cache", "once it was in the cache", "once its copy was kept", "before that was noted", "once that was noted"] as const;
type Step = (typeof STEPS)[number];

async function pair() {
  const a = await machine("grid-a");
  const id = a.project.id;
  const put = (bag: Machine, table: string, rows: string[]) => rows.forEach((row) => bag.dbFor(id).prepare(`INSERT INTO ${table} (id, project_id) VALUES (?, ?)`).run(row, id));
  for (const cell of CELLS) put(a, cell.table, cell.start);
  const remote = path.join(root, `remote-${n++}.git`);
  git(["init", "-q", "--bare", "-b", "main", remote], root);
  const config = { remote, branch: "main" };
  await a.storage.bind(id, "git", config);
  const b = await machine("grid-b");
  writeHubManifest(b.hubDir, { v: 1, projects: [{ id, name: "P", keyPrefix: "PRJ", remote: { provider: "git", config }, hint: null, updatedAt: 1 }], repos: [], removed: [] });
  expect(await b.storage.attachAll()).toEqual([id]);
  const change = (bag: Machine, who: "a" | "b", cells = CELLS) => {
    for (const cell of cells) {
      for (const row of cell[who].gone) bag.dbFor(id).prepare(`DELETE FROM ${cell.table} WHERE id = ?`).run(row);
      put(bag, cell.table, cell[who].made);
    }
  };
  const rows = (bag: Machine, table: string) => (bag.dbFor(id).prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map((r) => r.id);
  /** A snapshot without these tables, as from a machine that knows nothing of them. */
  const silent = () => {
    const work = path.join(root, `silent-${n++}`);
    git(["clone", "-q", "--branch", "main", remote, work], root);
    const state = readArtifact(work)!;
    delete state.plugins.grid;
    state.manifest.snapshot!.digest = digestState(state);
    writeArtifact(work, state, {});
    git(["add", "-A"], work);
    git(["-c", "user.name=O", "-c", "user.email=o@localhost", "commit", "-q", "-m", "without them"], work);
    expect(git(["ls-tree", "-r", "--name-only", "HEAD"], work)).not.toContain("plugins/grid");
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], work);
  };
  /** The remote takes nothing while this runs. */
  const refused = async (run: () => Promise<unknown>) => {
    const hook = path.join(remote, "hooks", "pre-receive");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await run().catch(() => undefined);
    fs.rmSync(hook);
  };
  /** Tomrade ends at this step of a merge with the remote: nothing that it would do after that is done. */
  const broken = async (run: () => Promise<unknown>, step: Step = "before it landed") => {
    const own = Storage.prototype as unknown as Record<"mergeWith" | "keepUnread" | "setCommon" | "nowTravels" | "keep", (...args: unknown[]) => unknown>;
    const cut = () => new Error("cut off");
    const real = GitFolder.prototype.land;
    const ends = { "before it was in the cache": "mergeWith", "once it was in the cache": "keepUnread", "once its copy was kept": "setCommon", "before that was noted": "nowTravels", "once that was noted": "keep" } as const;
    const keep = own.keep;
    let merging = false;
    const spy = step in ends
      ? vi.spyOn(own, ends[step as keyof typeof ends]).mockImplementation(function (this: unknown, ...args) {
          if (step === "once that was noted" && !merging) {
            merging = args[2] !== undefined;
            return keep.apply(this, args);
          }
          throw cut();
        })
      : vi.spyOn(GitFolder.prototype, "land").mockImplementation(async function (this: GitFolder, landing) {
          if (step === "half way") fs.writeFileSync(path.join(this.dir, ARTIFACT_DIR, "state", "items.jsonl"), "");
          if (step === "once it had landed") await real.call(this, landing);
          throw cut();
        });
    await expect(run()).rejects.toThrow("cut off");
    if (step !== "once that was noted") expect(spy).toHaveBeenCalledOnce();
    spy.mockRestore();
  };
  const agreed = async (cells = CELLS) => {
    for (let round = 0; round < 3; round++) for (const bag of [a, b]) await bag.storage.sync(id);
    for (const bag of [a, b]) {
      expect(cells.filter((cell) => String(rows(bag, cell.table)) !== String(cell.end)).map((cell) => `${said(cell)}: [${rows(bag, cell.table)}], not [${cell.end}]`)).toEqual([]);
      expect((await bag.storage.statusFor(id)).state).toBe("synced");
    }
  };
  return { a, b, id, config, put, rows, change, silent, refused, broken, agreed };
}
type Pair = Awaited<ReturnType<typeof pair>>;

const ORDERS: Record<string, (p: Pair) => Promise<unknown>> = {
  "the one syncs over what the other has pushed": async ({ a, b, id, change }) => {
    change(a, "a");
    change(b, "b");
    await b.storage.publish(id);
    await a.storage.sync(id);
  },
  "its own push was refused first": async ({ a, b, id, change, refused }) => {
    change(a, "a");
    await refused(() => a.storage.publish(id));
    change(b, "b");
    await b.storage.publish(id);
    await a.storage.sync(id);
  },
  "its push was refused and its cache rebuilt": async ({ a, b, id, change, refused }) => {
    change(a, "a");
    await refused(() => a.storage.publish(id));
    await refused(() => a.storage.rebuild(id));
    change(b, "b");
    await b.storage.publish(id);
    await a.storage.sync(id);
  },
  "a snapshot without them came before": async ({ a, b, id, change, silent }) => {
    silent();
    change(a, "a");
    await a.storage.sync(id);
    change(b, "b");
    await b.storage.sync(id);
  },
  "a snapshot without them came between the change and the push": async ({ a, b, id, change, silent, refused }) => {
    change(a, "a");
    change(b, "b");
    await refused(() => a.storage.publish(id));
    silent();
    await a.storage.sync(id);
  },
  "the remote was let go in between": async ({ a, b, id, config, change }) => {
    await a.storage.unbind(id);
    change(a, "a");
    await a.storage.publish(id);
    change(b, "b");
    await b.storage.publish(id);
    await a.storage.bind(id, "git", config);
  },
  "the project was in another folder in between": async ({ a, b, id, config, change }) => {
    const { dir } = a.hub.catalog.project(id)!;
    await a.storage.setFolder(id, path.join(root, `elsewhere-${n++}`));
    change(a, "a");
    await a.storage.publish(id);
    change(b, "b");
    await b.storage.publish(id);
    await a.storage.setFolder(id, dir!);
    await a.storage.claim(id);
    await a.storage.bind(id, "git", config);
  },
  "its push was refused and its plugin switched off until after the merge": async ({ a, b, id, change, refused }) => {
    change(a, "a");
    await refused(() => a.storage.publish(id));
    await a.off();
    change(b, "b");
    await b.storage.publish(id);
    await a.storage.sync(id);
    await a.on();
  },
  "its plugin was switched off before the change was written out": async ({ a, b, id, change }) => {
    change(a, "a");
    await a.off();
    change(b, "b");
    await b.storage.publish(id);
    await a.storage.sync(id);
    await a.on();
  },
  "its plugin was off for a merge that could not be sent, and a snapshot without them came then": async ({ a, b, id, change, silent, refused }) => {
    change(a, "a");
    await refused(() => a.storage.publish(id));
    await a.off();
    change(b, "b");
    await b.storage.publish(id);
    await refused(() => a.storage.sync(id));
    await a.on();
    await b.storage.sync(id);
    silent();
    await a.storage.sync(id);
  },
  "its plugin was off for a merge that could not be sent, and for a snapshot without them": async ({ a, b, id, change, silent, refused }) => {
    change(a, "a");
    await refused(() => a.storage.publish(id));
    await a.off();
    change(b, "b");
    await b.storage.publish(id);
    await refused(() => a.storage.sync(id));
    silent();
    await a.storage.sync(id);
    await a.on();
  }
};

/**
 * In these a snapshot without them was the last one both had. What comes after it does not tell a row that was taken away
 * from one its writer never saw, so a removal may be undone; but no row is lost that somebody still has.
 */
const SILENT: Record<string, (p: Pair) => Promise<unknown>> = {
  "before its own push": async ({ a, b, id, change, silent, refused }) => {
    silent();
    await refused(() => a.storage.sync(id));
    change(a, "a");
    change(b, "b");
    await b.storage.sync(id);
    await a.storage.sync(id);
  },
  "with nothing written in between": async ({ a, b, id, change, silent }) => {
    change(a, "a");
    change(b, "b");
    silent();
    await a.storage.refresh(id);
    await b.storage.sync(id);
    await a.storage.refresh(id);
  },
  "and it was broken off in the merge": async ({ a, b, id, change, silent, refused, broken }) => {
    silent();
    await refused(() => a.storage.sync(id));
    change(b, "b");
    await b.storage.sync(id);
    change(a, "a");
    await broken(() => a.storage.refresh(id));
    await a.storage.refresh(id);
  }
};

describe("two changes to one table", { timeout: spawnBudget(60_000) }, () => {
  it.each(Object.keys(ORDERS))("are both kept where %s", async (order) => {
    const p = await pair();
    await ORDERS[order]!(p);
    await p.agreed();
  });

  it.each(Object.keys(SILENT))("lose no row where a snapshot without them came, and then what the other did, %s", async (order) => {
    const p = await pair();
    await SILENT[order]!(p);
    for (let round = 0; round < 3; round++) for (const bag of [p.a, p.b]) await bag.storage.sync(p.id);
    const told = (bag: Machine) => CELLS.map((cell) => `${said(cell)}: [${p.rows(bag, cell.table)}]`);
    expect(told(p.a)).toEqual(told(p.b));
    const lost = CELLS.filter((cell) => cell.end.some((row) => !p.rows(p.a, cell.table).includes(row)));
    expect(lost.map((cell) => `${said(cell)}: [${p.rows(p.a, cell.table)}], not [${cell.end}]`)).toEqual([]);
  });

  /** A third machine that opens the project from the remote as it is now. */
  const third = async ({ id, config }: Pair) => {
    const c = await machine("grid-c");
    writeHubManifest(c.hubDir, { v: 1, projects: [{ id, name: "P", keyPrefix: "PRJ", remote: { provider: "git", config }, hint: null, updatedAt: 1 }], repos: [], removed: [] });
    expect(await c.storage.attachAll()).toEqual([id]);
    return c;
  };
  const KEPT = CELLS.find((cell) => String(cell.start) === "x" && cell.a.name === "keeps" && cell.b.name === "keeps")!;

  it.each([
    ["adds a row", ["x", "z"]],
    ["adds a row and takes it away again", ["x"]]
  ])("lose no row to a third machine that only knows a snapshot without them and %s", async (what, end) => {
    const p = await pair();
    p.silent();
    await p.a.storage.refresh(p.id);
    const c = await third(p);
    p.put(c, KEPT.table, ["z"]);
    await c.storage.sync(p.id);
    if (what !== "adds a row") {
      c.dbFor(p.id).exec(`DELETE FROM ${KEPT.table}`);
      await c.storage.sync(p.id);
    }
    await p.agreed([{ ...KEPT, end }]);
  });

  /** Its push was refused and it changed again, so that the folder has what is no longer so here; and the other has pushed. */
  const behind = async ({ a, b, id, put, change, refused }: Pair) => {
    const add = (bag: Machine, title: string) => bag.items.create({ title, projectId: id, boardId: a.board.id, by: "human" }).id;
    const [edited, sent] = [add(a, "As it was"), add(a, "Sent, then deleted")];
    await a.storage.publish(id);
    await b.storage.sync(id);
    for (const { table } of CELLS) put(a, table, ["q"]);
    a.items.update(id, edited, { title: "Edited" }, "human");
    const unsent = add(a, "Deleted before it was sent");
    await refused(() => a.storage.publish(id));
    for (const { table } of CELLS) a.dbFor(id).exec(`DELETE FROM ${table} WHERE id = 'q'`);
    a.items.update(id, edited, { title: "Edited again" }, "human");
    for (const gone of [sent, unsent]) a.items.delete(id, gone, "human");
    change(a, "a");
    change(b, "b");
    add(b, "Theirs");
    await b.storage.publish(id);
  };
  const TITLES = ["Edited again", "Theirs"];
  const titles = (bag: Machine, id: string) => bag.items.list({ projectId: id }).map((item) => item.title).sort();
  const MOVED = "has its folder moved by hand";
  const AFTER: Record<string, (p: Pair) => Promise<unknown>> = {
    "goes on": ({ a, id }) => a.storage.refresh(id),
    "has its cache rebuilt": ({ a, id }) => a.storage.rebuild(id),
    "has its plugin off for a while": async ({ a, id }) => {
      await a.off();
      await a.storage.refresh(id);
      await a.on();
    },
    "has its plugin off and on before it goes on": async ({ a, id }) => {
      await a.off();
      await a.on();
      await a.storage.refresh(id);
    },
    [MOVED]: async ({ a, id, config }) => {
      const moved = path.join(root, `moved-${n++}`);
      fs.renameSync(a.hub.catalog.project(id)!.dir!, moved);
      await a.storage.setFolder(id, moved);
      await a.storage.claim(id);
      await a.storage.bind(id, "git", config);
    }
  };
  /** Where the folder has the merge and the cache has not, and where both have it and it is not noted. */
  const TOLD: Step[] = ["once it had landed", "once it was in the cache"];
  const BREAKS = STEPS.flatMap((step) => Object.keys(AFTER).filter((then) => then === "goes on" || TOLD.includes(step)).map((then) => [step, then] as const));
  it.each(BREAKS)("are both kept where the merge was broken off %s, and it %s", async (step, then) => {
    const p = await pair();
    await behind(p);
    await p.broken(() => p.a.storage.refresh(p.id), step);
    await AFTER[then]!(p);
    if (then !== MOVED) await p.agreed();
    else {
      // Nothing says whether it is the folder the merge was made in, so that rows taken away may come back. None is lost.
      await p.agreed([]);
      for (const { table, end } of CELLS) {
        expect(p.rows(p.a, table)).toEqual(expect.arrayContaining(end));
        expect(p.rows(p.b, table)).toEqual(p.rows(p.a, table));
      }
    }
    for (const bag of [p.a, p.b]) expect(titles(bag, p.id)).toEqual(TITLES);
  });

  it.each(TOLD)("are both kept where only snapshots without them came, and the merge was broken off %s", async (step) => {
    const p = await pair();
    const cells = CELLS.filter((cell) => cell.b.name === "keeps");
    p.silent();
    await p.refused(() => p.a.storage.sync(p.id));
    const c = await third(p);
    c.items.create({ title: "Elsewhere", projectId: p.id, boardId: p.a.board.id, by: "human" });
    await c.storage.sync(p.id);
    p.change(p.a, "a", cells);
    await p.broken(() => p.a.storage.refresh(p.id), step);
    await p.a.storage.refresh(p.id);
    await p.a.storage.sync(p.id);
    await p.agreed(cells);
  });

  it("knows a table whose plugin came on after the merge was broken off, and sends its removal", async () => {
    const p = await pair();
    const { a, id, silent, refused } = p;
    await a.off();
    silent();
    await refused(() => a.storage.sync(id));
    const c = await third(p);
    c.items.create({ title: "Elsewhere", projectId: id, boardId: a.board.id, by: "human" });
    await c.storage.sync(id);
    await p.broken(() => a.storage.refresh(id));
    await a.on();
    await refused(() => a.storage.sync(id));
    a.dbFor(id).exec(`DELETE FROM ${KEPT.table}`);
    await p.agreed([{ ...KEPT, end: [] }]);
  });

  it("takes in an earlier snapshot put back by hand after the merge was broken off half way", async () => {
    const p = await pair();
    const { a, b, id, put, refused } = p;
    put(a, KEPT.table, ["q"]);
    await refused(() => a.storage.publish(id));
    b.items.create({ title: "Elsewhere", projectId: id, boardId: a.board.id, by: "human" });
    await b.storage.publish(id);
    const { dir } = a.hub.catalog.project(id)!;
    const had = git(["rev-parse", "HEAD"], dir!);
    await p.broken(() => a.storage.refresh(id), "half way");
    a.dbFor(id).exec(`DELETE FROM ${KEPT.table} WHERE id = 'q'`);
    await refused(() => a.storage.publish(id));
    git(["checkout", "-q", had, "--", ARTIFACT_DIR], dir!);
    await a.storage.refresh(id);
    await p.agreed([{ ...KEPT, end: ["q", "x"] }]);
  });

  /** Without the remote's news, which would be merged as well. */
  const offline = async (run: () => Promise<unknown>) => {
    const spy = vi.spyOn(Storage.prototype as unknown as { askRemote(): Promise<string> }, "askRemote").mockResolvedValue("offline");
    await run();
    spy.mockRestore();
  };

  it("keeps what was put back here where a merge could not land, and the folder changed by itself", async () => {
    const p = await pair();
    const { a, b, id, put, refused } = p;
    const item = a.items.create({ title: "As it was", projectId: id, boardId: a.board.id, by: "human" }).id;
    a.dbFor(id).exec(`DELETE FROM ${KEPT.table}`);
    await refused(() => a.storage.publish(id));
    b.items.create({ title: "Theirs", projectId: id, boardId: a.board.id, by: "human" });
    await b.storage.publish(id);
    // Tomrade goes on, where `broken` stands for its end as well.
    await p.broken(() => a.storage.refresh(id));
    put(a, KEPT.table, ["x"]);
    const { dir } = a.hub.catalog.project(id)!;
    const state = readArtifact(dir!)!;
    state.tables.items!.find((row) => row.id === item)!.title = "Changed in the folder";
    state.manifest.snapshot = { ...state.manifest.snapshot!, at: Date.now(), digest: digestState(state) };
    writeArtifact(dir!, state, {});
    await offline(() => a.storage.refresh(id));
    expect(a.items.get(id, item)!.title).toBe("Changed in the folder");
    await p.agreed([KEPT]);
  });

  it("keeps an unsent row where the merge was broken off, and a damaged cache is rebuilt", async () => {
    const p = await pair();
    const { a, b, id, put, rows, refused } = p;
    put(a, KEPT.table, ["q"]);
    await refused(() => a.storage.publish(id));
    b.items.create({ title: "Theirs", projectId: id, boardId: a.board.id, by: "human" });
    await b.storage.publish(id);
    await p.broken(() => a.storage.refresh(id), "once it had landed");
    const db = a.dbFor(id);
    const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'oplog'").get() as { rootpage: number };
    const size = db.pragma("page_size") as number;
    a.ctx.db.close(id);
    const file = fs.openSync(a.ctx.db.pathFor(id), "r+");
    fs.writeSync(file, Buffer.alloc(size, 0x5a), 0, size, (rootpage - 1) * size);
    fs.closeSync(file);
    a.ctx.db.open(id);
    expect((await a.storage.rebuild(id)).unkept).toMatchObject({ unread: true });
    expect(rows(a, KEPT.table)).toEqual(["q", "x"]);
  });

  it("rebuilds the cache where rows that come back hang on a table that was emptied", async () => {
    const { a, id } = await pair();
    const hung = {
      name: "hung",
      inject: ["db"],
      apply(ctx: Context) {
        ctx.db.migrate("hung", [{ version: 1, up: "CREATE TABLE plugin_hung_on (id TEXT PRIMARY KEY, project_id TEXT NOT NULL); CREATE TABLE plugin_hung_by (id TEXT PRIMARY KEY REFERENCES plugin_hung_on(id) ON DELETE CASCADE, project_id TEXT NOT NULL);" }], {
          tables: { plugin_hung_on: { project: "project_id", export: { order: "id", always: true } }, plugin_hung_by: { project: "project_id", export: { order: "id" } } }
        });
      }
    };
    await a.ctx.plugin(hung);
    await settle();
    await a.storage.setExports(id, ["hung"]);
    for (const table of ["plugin_hung_on", "plugin_hung_by"]) a.dbFor(id).prepare(`INSERT INTO ${table} (id, project_id) VALUES ('h', ?)`).run(id);
    await a.storage.sync(id);
    expect(readArtifact(a.hub.catalog.project(id)!.dir!)!.plugins.hung).toMatchObject({ plugin_hung_on: [{ id: "h" }], plugin_hung_by: [{ id: "h" }] });
    a.dbFor(id).exec("DELETE FROM plugin_hung_on");
    await a.storage.rebuild(id);
    expect(a.dbFor(id).prepare("SELECT id FROM plugin_hung_by").all()).toEqual(a.dbFor(id).prepare("SELECT id FROM plugin_hung_on").all());
  });

  it("are both kept where its cache was rebuilt before it was written out that none are left", async () => {
    const p = await pair();
    const cells = CELLS.filter((cell) => cell.a.name === "clears" || cell.a.name === "keeps");
    p.change(p.a, "a", cells);
    await p.refused(() => p.a.storage.rebuild(p.id));
    p.change(p.b, "b", cells);
    await p.b.storage.publish(p.id);
    await p.a.storage.sync(p.id);
    await p.agreed(cells);
  });

  const QUIETLY: Record<string, (p: Pair) => Promise<unknown>> = {
    "": async () => undefined,
    ", and a snapshot without them comes then": async ({ a, id, silent }) => {
      silent();
      await a.storage.sync(id);
    },
    ", and a snapshot without them comes then, which the other takes in first": async ({ a, b, id, silent }) => {
      silent();
      await b.storage.sync(id);
      await a.storage.sync(id);
    },
    ", and a snapshot without them is only read then": async ({ a, id, silent }) => {
      silent();
      await a.storage.refresh(id);
    }
  };
  it.each(Object.keys(QUIETLY))("are both kept where the plugin of the one that changed nothing is off meanwhile%s", async (then) => {
    const p = await pair();
    const cells = CELLS.filter((cell) => cell.a.name === "keeps");
    await p.a.off();
    p.change(p.b, "b", cells);
    await p.b.storage.publish(p.id);
    await p.a.storage.sync(p.id);
    await QUIETLY[then]!(p);
    await p.a.on();
    await p.agreed(cells);
  });
});
