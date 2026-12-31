/**
 * Decisions are text in the project's own folder: numbered notes an agent reads
 * before it touches a cross-cutting area, and writes once the user has settled
 * one — so no ticket makes the same choice twice, or silently.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CodeLink, continuePrompt, covered, firstPrompt, listDecisions, recordDecision } from "@tomradex/code-link";
import { Contributions } from "@tomradex/contributions";
import { Repos } from "@tomradex/repos";
import GitHubAccount from "@tomradex/github";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { fresh, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-decisions-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;

describe("decision notes", () => {
  it("are not written or read where a link leads out of the project, and are where it stays inside", () => {
    const project = path.join(root, `linked-${n++}`);
    const artifact = path.join(project, ".tomrade");
    const outside = path.join(root, `outside-${n++}`);
    for (const dir of [path.join(artifact, "docs"), path.join(project, "docs", "adr"), outside]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(outside, "0001-theirs.md"), "---\ntitle: Theirs\nstatus: accepted\n---\n");
    const note = { title: "Mine", context: "c", decision: "d" };
    const place = path.join(artifact, "docs", "decisions");
    fs.symlinkSync(outside, place, "junction");
    expect(listDecisions(artifact)).toEqual([]);
    expect(() => recordDecision(artifact, { ...note, supersedes: "0001" })).toThrow(/decisions is a link/);
    expect(fs.readdirSync(outside)).toEqual(["0001-theirs.md"]);
    fs.rmSync(place);

    fs.symlinkSync(path.join(project, "docs", "adr"), place, "junction");
    expect(recordDecision(artifact, note).id).toBe("0001");
    expect(fs.readdirSync(path.join(project, "docs", "adr"))).toEqual(["0001-mine.md"]);
    if (process.platform === "win32") return;
    fs.symlinkSync(path.join(outside, "made.md"), path.join(project, "docs", "adr", "0002-next.md"));
    expect(recordDecision(artifact, { ...note, title: "Next" }).id).toBe("0003");
    expect(fs.readdirSync(outside)).toEqual(["0001-theirs.md"]);
  });

  it("are numbered, carry their areas, and can supersede one another", () => {
    const dir = path.join(root, `p-${n++}`);
    const first = recordDecision(dir, { title: "State: Riverpod", context: "Flutter app, several screens share auth and cart state", decision: "Riverpod with code generation", alternatives: "Bloc, plain ChangeNotifier", areas: ["state management"] }, new Date("2026-09-08T00:00:00Z"));
    expect(first).toMatchObject({ id: "0001", status: "accepted", areas: ["state management"], date: "2026-09-08" });
    expect(path.basename(first.file)).toBe("0001-state-riverpod.md");
    const text = fs.readFileSync(first.file, "utf8");
    expect(text).toMatch(/^---\ntitle: "State: Riverpod"\nstatus: accepted\n/);
    expect(text).toContain("## Alternatives considered\n\nBloc, plain ChangeNotifier");

    const second = recordDecision(dir, { title: "Routing: go_router", context: "deep links", decision: "go_router", areas: ["routing"], status: "proposed" });
    expect(second.id).toBe("0002");
    const third = recordDecision(dir, { title: "State: Bloc after all", context: "team knows it", decision: "Bloc", areas: ["state management"], supersedes: "0001" });
    expect(third.id).toBe("0003");

    const all = listDecisions(dir);
    expect(all.map((d) => [d.id, d.status])).toEqual([
      ["0001", "superseded"],
      ["0002", "proposed"],
      ["0003", "accepted"]
    ]);
    expect(covered(all, "State Management")).toBe(true);
    expect(covered(all, "routing")).toBe(false); // proposed is not settled
    expect(covered(all, "deployment")).toBe(false);
    expect(listDecisions(path.join(root, "nowhere"))).toEqual([]);
  });

  it("reach the agent through tools, and the first prompt names what is settled", async () => {
    const hubDir = path.join(root, `hub-${n++}`);
    fs.mkdirSync(hubDir, { recursive: true });
    const bag = await fresh({
      hubDir,
      plugins: [Tools, [Settings, { path: path.join(hubDir, "settings.json") }], GitHubAccount, [Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }], Repos, Contributions, [CodeLink, { scanMs: 0 }]]
    });
    await settle();
    await bag.ctx.storage.ready;
    const { ctx, project, board, items } = bag;
    const scope = { by: "ai:claude-code" as const, projectId: project.id };

    const before = (await ctx.tools.execute("list_decisions", { area: "state management" }, scope)) as { decisions: unknown[]; covered: boolean };
    expect(before).toEqual({ decisions: [], area: "state management", covered: false });

    const written = (await ctx.tools.execute("record_decision", { title: "State: Riverpod", context: "shared state", decision: "Riverpod", areas: ["state management"] }, scope)) as { id: string; path: string };
    expect(written.id).toBe("0001");
    expect(written.path).toContain(path.join(".tomrade", "docs", "decisions"));
    expect(fs.existsSync(written.path)).toBe(true);

    const after = (await ctx.tools.execute("list_decisions", { area: "state" }, scope)) as { decisions: { title: string }[]; covered: boolean };
    expect(after.covered).toBe(true);
    expect(after.decisions.map((d) => d.title)).toEqual(["State: Riverpod"]);

    const item = items.create({ projectId: project.id, boardId: board.id, title: "Cart badge", status: "todo", by: "human" });
    const repo = ctx.repos.create({ projectId: project.id, remote: "git@github.com:acme/app.git" });
    const prompt = firstPrompt({ item, repo, state: null, branch: "tom-1/cart-badge", blockers: [], bootstrap: false, mcpUrl: null, decisions: listDecisions(ctx.storage.artifactDirFor(project.id)!) });
    expect(prompt).toContain("blocked: push");
    expect(prompt).toContain("the human owns credentials");
    expect(prompt).toContain("Decisions on record");
    expect(prompt).toContain("0001 State: Riverpod [state management]");
    expect(prompt).not.toContain("tomrade-file://");

    const shot = items.update(project.id, item.id, { body: "Badge overlaps: ![shot](tomrade-file://0f1e2d3c-4b5a-4968-8776-655443322110)" }, "human");
    const linked = firstPrompt({ item: shot, repo, state: null, branch: "tom-1/cart-badge", blockers: [], bootstrap: false, mcpUrl: null });
    expect(linked).toContain("get_item lists them under attachments");
  });

  it("tell the agent which language the person reads, from Tomrade's own setting", () => {
    const item = { key: "TOM-1", title: "Cart badge", body: null, status: "todo", labels: [], blockedBy: [], blocks: [] } as never;
    const repo = { name: "app", remote: "git@github.com:acme/app.git", defaultBranch: "main" } as never;
    const base = { item, repo, state: null, branch: "tom-1/cart-badge", blockers: [], bootstrap: false, mcpUrl: null };
    expect(firstPrompt({ ...base, locale: "zh" })).toContain("Tomrade in Simplified Chinese");
    expect(firstPrompt({ ...base, locale: "en" })).toContain("Tomrade in English");
    // A session started before the language was known still says something: English, the app's fallback.
    expect(firstPrompt(base)).toContain("Tomrade in English");
    expect(continuePrompt(item as never, repo as never, null, null, "human", false, "zh")).toContain("Tomrade in Simplified Chinese");
  });
});
