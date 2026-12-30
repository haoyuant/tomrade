import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context } from "cordis";
import { afterAll, describe, expect, it } from "vitest";
import { Catalog, FolderTakenError, Hub, folderName } from "@tomradex/hub";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-hub-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const files = (name: string) => ({
  stateFile: path.join(dir, name, "hub.json"),
  catalogFile: path.join(dir, name, "catalog.json"),
  deviceFile: path.join(dir, name, "device.json"),
  defaultDir: path.join(dir, name, "Tomrade")
});

describe("the catalog", () => {
  it("round-trips projects and repos through an atomic file, sorted by creation", () => {
    const file = path.join(dir, "catalog.json");
    const a = new Catalog(file);
    a.upsertProject({ id: "p2", name: "Later", createdAt: 2 });
    a.upsertProject({ id: "p1", name: "Earlier", createdAt: 1, git: "dedicated", remote: { provider: "github", config: { owner: "acme", repo: "app" } } });
    a.setRepo("git@github.com:acme/app.git", { checkout: "/code/app" });
    const b = new Catalog(file);
    expect(b.projects().map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(b.project("p1")?.remote).toEqual({ provider: "github", config: { owner: "acme", repo: "app" } });
    expect(b.project("p2")?.git).toBe("none");
    expect(b.repo("git@github.com:acme/app.git")?.checkout).toBe("/code/app");
    b.patchProject("p2", { archived: true, lastLoggedSeq: 12 });
    b.removeProject("p1");
    const c = new Catalog(file);
    expect(c.projects().map((p) => [p.id, p.archived, p.lastLoggedSeq])).toEqual([["p2", true, 12]]);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
  });

  it("keeps a file it cannot parse beside itself and saves nothing over it until told to", () => {
    const file = path.join(dir, "broken.json");
    fs.writeFileSync(file, "{ not json");
    const catalog = new Catalog(file);
    expect(catalog.projects()).toEqual([]);
    expect(catalog.corrupt).toMatchObject({ dropped: null, detail: expect.stringMatching(/JSON/) });
    const keptAs = catalog.corrupt!.keptAs;
    expect(keptAs).toMatch(/broken\.json\.corrupt-\d{8}T\d{6}$/);
    expect(fs.readFileSync(keptAs, "utf8")).toBe("{ not json");
    catalog.upsertProject({ id: "p1", name: "New" });
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
    // The next launch finds the same bytes already kept and adds no copy.
    expect(new Catalog(file).corrupt?.keptAs).toBe(keptAs);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith("broken.json.corrupt-"))).toHaveLength(1);
    catalog.confirmOverwrite();
    expect(catalog.corrupt).toBeNull();
    expect(new Catalog(file).projects().map((p) => p.id)).toEqual(["p1"]);
    expect(fs.readFileSync(keptAs, "utf8")).toBe("{ not json");
  });

  it("salvages the entries that read from a file a newer build wrote", () => {
    const file = path.join(dir, "newer.json");
    const good = { id: "p1", name: "Readable", createdAt: 1 };
    const bad = { id: "p2", name: "From a newer build", git: "mirrored", createdAt: 2 };
    fs.writeFileSync(file, JSON.stringify({ v: 1, projects: [good, bad], repos: { "git@github.com:acme/app.git": { checkout: "/code/app" }, odd: { checkout: 42 } } }));
    const catalog = new Catalog(file);
    expect(catalog.projects().map((p) => p.id)).toEqual(["p1"]);
    expect(Object.keys(catalog.repos())).toEqual(["git@github.com:acme/app.git"]);
    expect(catalog.corrupt).toMatchObject({ dropped: { count: 2, of: 4 }, detail: expect.stringMatching(/^projects\.1\.git/) });
    expect(JSON.parse(fs.readFileSync(catalog.corrupt!.keptAs, "utf8")).projects).toHaveLength(2);
    catalog.patchProject("p1", { archived: true });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).projects).toHaveLength(2);
    catalog.confirmOverwrite();
    expect(new Catalog(file).projects().map((p) => [p.id, p.archived])).toEqual([["p1", true]]);
  });
});

describe("the hub", () => {
  it("keeps one device id per machine across restarts", async () => {
    const config = files("device");
    const first = new Context();
    await first.plugin(Hub, config);
    const id = first.hub.deviceId;
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    await first.fiber.dispose();
    const second = new Context();
    await second.plugin(Hub, config);
    expect(second.hub.deviceId).toBe(id);
  });

  it("is unconfigured until a folder is chosen, then remembers it", async () => {
    const config = files("configure");
    const ctx = new Context();
    await ctx.plugin(Hub, config);
    expect(ctx.hub.configured).toBe(false);
    expect(ctx.hub.dir).toBeNull();
    expect(ctx.hub.info().defaultDir).toBe(config.defaultDir);
    const chosen = path.join(dir, "configure", "MyTomrade");
    ctx.hub.configure(chosen);
    expect(fs.existsSync(chosen)).toBe(true);
    await ctx.fiber.dispose();
    const again = new Context();
    await again.plugin(Hub, config);
    expect(again.hub.dir).toBe(chosen);
    expect(again.hub.configured).toBe(true);
  });

  it("in memory mode is configured at the default dir and writes nothing", async () => {
    const ctx = new Context();
    await ctx.plugin(Hub, { memory: true, defaultDir: "/nowhere" });
    expect(ctx.hub.dir).toBe("/nowhere");
    expect(ctx.hub.deviceId).toBe("test-device");
    ctx.hub.catalog.upsertProject({ id: "x", name: "X" });
    expect(ctx.hub.catalog.project("x")?.name).toBe("X");
  });
});

describe("project folders", () => {
  it("names a folder after the project in any script, and never one a system refuses", () => {
    expect(folderName("Tomrade Desktop")).toBe("tomrade-desktop");
    expect(folderName("记账")).toBe("记账");
    expect(folderName(" 读书笔记：v2 / テスト ")).toBe("读书笔记-v2-テスト");
    expect(folderName("Ｃａｆé")).toBe("café");
    expect(folderName("!?…")).toBe("project");
    expect(folderName("..")).toBe("project");
    expect(folderName("CON")).toBe("project-con");
    expect(folderName("com1")).toBe("project-com1");
    expect(folderName("a".repeat(47) + " b")).toBe("a".repeat(47));
    expect(folderName("❤️")).toBe("project");
    expect(folderName("⚙️ Tools 1️⃣")).toBe("tools-1");
    expect(folderName("\u0301\u3164")).toBe("project");
    expect(folderName("हिन्दी")).toBe("हिन्दी");
    // Cut by letter, never through one that takes two code units.
    expect(folderName("𠮷".repeat(60))).toBe("𠮷".repeat(48));
  });

  const boot = async (name: string) => {
    const ctx = new Context();
    await ctx.plugin(Hub, files(name));
    return ctx.hub;
  };
  const write = (folder: string, manifest: string) => {
    fs.mkdirSync(path.join(folder, ".tomrade"), { recursive: true });
    fs.writeFileSync(path.join(folder, ".tomrade", "project.json"), manifest);
  };

  it("offers a folder nobody has, on disk or in the catalog", async () => {
    const hub = await boot("offers");
    expect(hub.folderFor("记账")).toBeNull();
    hub.configure(path.join(dir, "offers", "Hub"));
    const base = path.join(hub.projectsDir, "记账");
    expect(hub.folderFor("记账")).toBe(base);
    fs.mkdirSync(base, { recursive: true });
    // Its disk is away, its project is not.
    hub.catalog.upsertProject({ id: "away", name: "Away", dir: `${base}-2` });
    expect(hub.folderFor("记账")).toBe(`${base}-3`);
  });

  it("refuses a folder that is another project's, registered or written there", async () => {
    const hub = await boot("refuses");
    const at = (name: string) => path.join(dir, "refuses", name);
    fs.mkdirSync(at("known"), { recursive: true });
    fs.symlinkSync(at("known"), at("link"), "junction");
    hub.catalog.upsertProject({ id: "p1", name: "记账", dir: at("known") });
    expect(() => hub.refuseTaken(at("known"))).toThrow(FolderTakenError);
    expect(() => hub.refuseTaken(at("link"), "p2")).toThrow(/记账/);
    expect(() => hub.refuseTaken(at("known"), "p1")).not.toThrow();
    expect(() => hub.refuseTaken(at("free"), "p2")).not.toThrow();

    write(at("written"), JSON.stringify({ project: { id: "p9", name: "Elsewhere" } }));
    expect(() => hub.refuseTaken(at("written"), "p1")).toThrow(/Elsewhere/);
    expect(() => hub.refuseTaken(at("written"), "p9")).not.toThrow();
    // Two projects registered in one folder: the one written there may choose it again, the other may not.
    hub.catalog.upsertProject({ id: "p9", name: "Elsewhere", dir: at("written") });
    hub.catalog.upsertProject({ id: "p2", name: "Astray", dir: at("written") });
    expect(() => hub.refuseTaken(at("written"), "p9")).not.toThrow();
    expect(() => hub.refuseTaken(at("written"), "p2")).toThrow(/Elsewhere/);
    write(at("broken"), "{ not json");
    expect(() => hub.refuseTaken(at("broken"))).toThrow(/another project/);
    expect(() => hub.refuseTaken(at("broken"), "p1")).toThrow(/another project/);
    // Damaged in the project's own folder, it is still the project's own.
    hub.catalog.upsertProject({ id: "p5", name: "Own", dir: at("broken") });
    expect(() => hub.refuseTaken(at("broken"), "p5")).not.toThrow();
    expect(hub.othersIn(at("broken"), "p5")).toEqual([]);
    hub.catalog.upsertProject({ id: "p6", name: "Beside", dir: at("broken") });
    expect(() => hub.refuseTaken(at("broken"), "p5")).toThrow(/Beside/);
  });

  it("refuses a folder another project is registered in, though it holds the asking project's own data", async () => {
    const hub = await boot("both");
    const shared = path.join(dir, "both", "shared");
    write(shared, JSON.stringify({ project: { id: "p9", name: "Elsewhere" } }));
    hub.catalog.upsertProject({ id: "p2", name: "Astray", dir: shared });
    expect(() => hub.refuseTaken(shared, "p9")).toThrow(/Astray/);
  });

  it("refuses a folder inside another project's, or around one", async () => {
    const hub = await boot("nested");
    const at = (...names: string[]) => path.join(dir, "nested", ...names);
    fs.mkdirSync(at("code", "outer", "deep"), { recursive: true });
    fs.symlinkSync(at("code", "outer", "deep"), at("link"), "junction");
    hub.catalog.upsertProject({ id: "p1", name: "Outer", dir: at("code", "outer") });
    for (const inside of [at("code", "outer", "deep"), at("link"), at("link", "new"), at("code", "outer", "not", "there")]) expect(() => hub.refuseTaken(inside, "p2")).toThrow(/inside the folder of the project “Outer”/);
    expect(() => hub.refuseTaken(at("code"), "p2")).toThrow(/holds the folder of the project “Outer”/);
    expect(() => hub.refuseTaken(at("code"))).toThrow(FolderTakenError);
    // Beside it, or its own folder's inside and outside: nobody else's.
    for (const free of [at("code", "outer-2"), at("code", "other")]) expect(() => hub.refuseTaken(free, "p2")).not.toThrow();
    for (const own of [at("code"), at("code", "outer", "deep")]) expect(() => hub.refuseTaken(own, "p1")).not.toThrow();
    // As earlier builds left them, one in the other: each may choose its own folder again.
    hub.catalog.upsertProject({ id: "p2", name: "Inner", dir: at("code", "outer", "deep") });
    expect(() => hub.refuseTaken(at("code", "outer"), "p1")).not.toThrow();
    expect(() => hub.refuseTaken(at("link"), "p2")).not.toThrow();
  });

  it.skipIf(!fs.existsSync(os.tmpdir().toUpperCase()))("knows a folder by other capitals", async () => {
    const hub = await boot("capitals");
    const at = (...names: string[]) => path.join(dir, "capitals", ...names);
    fs.mkdirSync(at("Outer", "Deep"), { recursive: true });
    hub.catalog.upsertProject({ id: "p1", name: "Outer", dir: at("outer") });
    expect(() => hub.refuseTaken(at("OUTER"), "p2")).toThrow(/already belongs/);
    expect(() => hub.refuseTaken(at("OUTER", "deep"), "p2")).toThrow(/inside the folder/);
    expect(() => hub.refuseTaken(at("OUTER"), "p1")).not.toThrow();
  });

  it("never gives a project the folder all projects are kept in, or one above it", async () => {
    const hub = await boot("root");
    hub.configure(path.join(dir, "root", "Hub"));
    for (const above of [hub.projectsDir, path.join(dir, "root", "Hub"), path.join(dir, "root")]) expect(() => hub.refuseTaken(above, "p1")).toThrow(/keeps its projects/);
    // An earlier build let one in: it stays where it is, and new projects still get their usual place.
    hub.catalog.upsertProject({ id: "p1", name: "All", dir: path.join(dir, "root", "Hub") });
    expect(() => hub.refuseTaken(path.join(dir, "root", "Hub"), "p1")).not.toThrow();
    expect(() => hub.refuseTaken(hub.folderFor("New")!)).not.toThrow();
    expect(() => hub.refuseTaken(path.join(dir, "root", "Hub", "elsewhere"))).toThrow(/“All”/);
  });

  it("never keeps all projects in one project's folder", async () => {
    const hub = await boot("moved");
    const at = (...names: string[]) => path.join(dir, "moved", ...names);
    hub.configure(at("Hub"));
    hub.catalog.upsertProject({ id: "p1", name: `Outer\n${"x".repeat(200)}`, dir: at("outer") });
    for (const inside of [at("outer"), at("outer", "hub")]) expect(() => hub.configure(inside)).toThrow(/in the folder of the project “Outer x{74}”\./);
    hub.catalog.upsertProject({ id: "p3", name: "There", dir: at("Hub-3", "projects") });
    expect(() => hub.configure(at("Hub-3"))).toThrow(`all projects in ${at("Hub-3", "projects")}, which is in the folder of the project “There”`);
    expect(hub.othersIn(dir, "p3")).toContain(`Outer ${"x".repeat(74)}`);
    expect(fs.existsSync(at("outer"))).toBe(false);
    expect(hub.dir).toBe(at("Hub"));
    expect(hub.configure(at("Hub-2")).dir).toBe(at("Hub-2"));
    // One an earlier build let have it goes on, and its folder is not deleted with it.
    hub.catalog.upsertProject({ id: "p2", name: "All", dir: at("Hub-2") });
    expect(hub.configure(at("Hub-2")).dir).toBe(at("Hub-2"));
    expect(hub.othersIn(at("Hub-2"), "p2")).toEqual([hub.projectsDir]);
  });

  it("offers no folder that would go around another project's", async () => {
    const hub = await boot("around");
    hub.configure(path.join(dir, "around", "Hub"));
    hub.catalog.upsertProject({ id: "away", name: "Away", dir: path.join(hub.projectsDir, "new", "inside") });
    expect(hub.folderFor("New")).toBe(path.join(hub.projectsDir, "new-2"));
  });

  it("reads a manifest anyone may have written without being held up or flooded by it", async () => {
    const hub = await boot("hostile");
    const at = (name: string) => path.join(dir, "hostile", name);
    write(at("long"), JSON.stringify({ project: { id: "x", name: `a\u202E\n${"b".repeat(5000)}` } }));
    expect(hub.othersIn(at("long"), "p1")).toEqual([`a ${"b".repeat(78)}`]);
    write(at("huge"), " ".repeat(1024 * 1024) + "{}");
    expect(() => hub.refuseTaken(at("huge"))).toThrow(/another project/);
    fs.mkdirSync(at("loop"), { recursive: true });
    fs.symlinkSync(path.join(at("loop"), ".tomrade"), path.join(at("loop"), ".tomrade"), "junction");
    expect(hub.othersIn(at("loop"), "p1")).toEqual([]);
    fs.mkdirSync(path.join(at("folder"), ".tomrade", "project.json"), { recursive: true });
    expect(() => hub.refuseTaken(at("folder"))).toThrow(/another project/);
  });

  it("tells which other projects are in a folder or below it", async () => {
    const hub = await boot("others");
    const at = (name: string) => path.join(dir, "others", name);
    write(at("a"), JSON.stringify({ project: { id: "gone", name: "Forgotten" } }));
    hub.catalog.upsertProject({ id: "p1", name: "One", dir: at("a"), createdAt: 1 });
    hub.catalog.upsertProject({ id: "p2", name: "Two", dir: path.join(at("a"), "inside"), createdAt: 2 });
    hub.catalog.upsertProject({ id: "p3", name: "Three", dir: at("a-b"), createdAt: 3 });
    expect(hub.othersIn(at("a"), "p1")).toEqual(["Two", "Forgotten"]);
    expect(hub.othersIn(at("a-b"), "p3")).toEqual([]);
  });
});
