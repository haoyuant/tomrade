/**
 * Decisions are text in the project's own folder: numbered notes an agent reads
 * before it touches a cross-cutting area, and writes once the user has settled
 * one — so no ticket makes the same choice twice, or silently.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CodeLink, continuePrompt, firstPrompt } from "@tomradex/code-link";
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
    const scope = { by: "ai:claude-code" as const, projectId: project.id, connection: "terminal" };

    const before = (await ctx.tools.execute("list_decisions", { area: "state management" }, scope)) as { decisions: unknown[]; covered: boolean };
    expect(before).toEqual({ decisions: [], area: "state management", covered: false });

    const written = (await ctx.tools.execute("record_decision", { title: "State: Riverpod", context: "shared state", decision: "Riverpod", areas: ["state management"], userSaid: "Riverpod, yes" }, scope)) as { id: string; path: string };
    expect(written.id).toBe("0001");
    expect(written.path).toContain(path.join(".tomrade", "docs", "decisions"));
    await expect.poll(() => fs.existsSync(written.path)).toBe(true);

    const after = (await ctx.tools.execute("list_decisions", { area: "state" }, scope)) as { decisions: { title: string }[]; covered: boolean };
    expect(after.covered).toBe(true);
    expect(after.decisions.map((d) => d.title)).toEqual(["State: Riverpod"]);

    const item = items.create({ projectId: project.id, boardId: board.id, title: "Cart badge", status: "todo", by: "human" });
    const repo = ctx.repos.create({ projectId: project.id, remote: "git@github.com:acme/app.git" });
    const prompt = firstPrompt({ item, repo, state: null, branch: "tom-1/cart-badge", blockers: [], bootstrap: false, mcpUrl: null, decisions: ctx.memory.deliver({ projectId: project.id }, "ticket")[1] });
    expect(prompt).toContain("blocked: push");
    expect(prompt).toContain("the human owns credentials");
    expect(prompt).toContain("Decisions on record");
    expect(prompt).toContain("0001 State: Riverpod [state management]");
    expect(prompt).not.toContain("tomrade-file://");

    const shot = items.update(project.id, item.id, { body: "Badge overlaps: ![shot](tomrade-file://0f1e2d3c-4b5a-4968-8776-655443322110)" }, "human");
    const linked = firstPrompt({ item: shot, repo, state: null, branch: "tom-1/cart-badge", blockers: [], bootstrap: false, mcpUrl: null });
    expect(linked).toContain("get_item lists them under attachments");
  });

  it("are a proposal without the user's word, told apart in the first prompt, and wait where the word may be an outsider's", async () => {
    const hubDir = path.join(root, `hub-${n++}`);
    fs.mkdirSync(hubDir, { recursive: true });
    const { ctx, project, board, items } = await fresh({
      hubDir,
      plugins: [Tools, [Settings, { path: path.join(hubDir, "settings.json") }], GitHubAccount, [Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }], Repos, Contributions, [CodeLink, { scanMs: 0 }]]
    });
    await ctx.storage.ready;
    const record = (args: Record<string, unknown>) => ctx.tools.execute("record_decision", { context: "c", decision: "d", ...args }, { by: "ai:claude-code", projectId: project.id });
    expect(await record({ title: "Routing by file", areas: ["routing"] })).toMatchObject({ id: "0001", status: "proposed", note: expect.stringContaining("nothing shows that the user agreed") });
    expect(await ctx.tools.execute("list_decisions", { area: "routing" }, { by: "ai:claude-code", projectId: project.id })).toMatchObject({ covered: false, decisions: [{ status: "proposed" }] });
    const item = items.create({ projectId: project.id, boardId: board.id, title: "Cart badge", status: "todo", by: "human" });
    const repo = ctx.repos.create({ projectId: project.id, remote: "git@github.com:acme/app.git" });
    const told = () => firstPrompt({ item, repo, state: null, branch: "tom-1/cart-badge", blockers: [], bootstrap: false, mcpUrl: null, decisions: ctx.memory.deliver({ projectId: project.id }, "ticket")[1] });
    expect(told()).toContain("No decisions are on record yet");
    expect(told()).toContain("Proposed, and not agreed on by the user yet: 0001 “Routing by file” [“routing”].");
    ctx.memory.witness(() => ({ outside: true }));
    expect(await record({ title: "Deploy anywhere", userSaid: "ok" })).toMatchObject({ recorded: false, waits: true });
    expect(told()).not.toContain("Deploy anywhere");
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
