import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Context } from "cordis";
import { fakeProgram, fresh, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";
import { Settings } from "@tomradex/settings";
import { Agent, type RunView } from "@tomradex/agent";
import { Mcp } from "@tomradex/mcp";
import engineClaudeCode, { claudeCodeEngineInfo, claudeSignedIn } from "@tomradex/engine-claude-code";

async function settled(ctx: Context, projectId: string, runId: string, timeout = 8000): Promise<RunView> {
  const t0 = Date.now();
  for (;;) {
    const run = ctx.agent.store.run(projectId, runId);
    if (run && run.status !== "running") return run;
    if (Date.now() - t0 > timeout) throw new Error("run did not settle");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("the Claude Code engine", () => {
  it("says how its permission prompt in a terminal is answered: Enter takes the Yes it opens on, Esc is the No it names itself", async () => {
    const { ctx } = await fresh({ plugins: [Tools, [Settings, { path: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "claude-approval-")), "settings.json") }], Agent, [Mcp, { port: 0 }], engineClaudeCode] });
    await settle();
    expect(ctx.agent.engineOf("claude-code")?.local?.approval).toEqual({ allow: ["enter"], deny: ["esc"] });
    await ctx.fiber.dispose();
  });

  it("ignores a saved cli transport, runs through the SDK with the picked model and effort, and opens coding threads unrestricted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-"));
    const log = path.join(dir, "requests.jsonl");
    let bin = path.join(dir, "claude");
    const fake = path.resolve("packages/engine-claude-code/tests/fake-claude.mjs");
    bin = fakeProgram(bin, `#!/bin/sh\nTOMRADE_TEST_LOG='${log}' exec '${process.execPath}' '${fake}' "$@"\n`);
    const settingsPath = path.join(dir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ agent: { defaultEngine: "claude-code", confirmWritesOver: 0, engines: { "claude-code": { transport: "cli", command: bin, model: "opus", effort: "high" } } } })
    );

    const { ctx, project } = await fresh({ plugins: [Tools, [Settings, { path: settingsPath }], Agent, [Mcp, { port: 0 }], engineClaudeCode] });
    await settle();
    const spawns = () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((r) => r.spawn);
    try {
      const thread = ctx.agent.newThread(project.id, "claude-code");
      const first = ctx.agent.send(project.id, thread.id, { kind: "text", text: "hello" });
      const run1 = await settled(ctx, project.id, first.runId);
      expect(run1.status, run1.error ?? undefined).toBe("done");
      expect(run1.costUsd).toBeCloseTo(0.02);
      expect(run1.usage).toEqual({ inputTokens: 34, outputTokens: 3 });
      const blocks = ctx.agent.store.messages(project.id, thread.id).map((m) => m.block);
      expect(blocks.some((b) => b.type === "text" && b.text === "hello")).toBe(true);

      const args1 = spawns()[0].args.join("\n");
      expect(args1).toContain("--input-format\nstream-json");
      expect(args1).toContain("mcp__tomrade__*");
      expect(args1).toContain("--strict-mcp-config");
      expect(args1).toContain("--model\nopus");
      expect(ctx.agent.engineOf("claude-code")?.nativeWebSearch).toBe(true);
      const opened = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((r) => r.request?.subtype === "initialize");
      expect(opened.request.appendSystemPrompt).toContain("with your own tools first");
      expect(args1).toContain("--effort\nhigh");
      expect(args1).not.toContain("--resume");

      const second = ctx.agent.send(project.id, thread.id, { kind: "text", text: "again" });
      expect((await settled(ctx, project.id, second.runId)).status).toBe("done");
      expect(spawns()).toHaveLength(1);

      const codeThread = ctx.agent.newThread(project.id, "claude-code", null, {
        itemId: "ticket-1",
        branch: "tom-1/code-task"
      });
      ctx.on("agent/prepare-turn", (input) => {
        input.env = { TOMRADE_ENV_TEST: "passed" };
      });
      const codeRun = ctx.agent.send(project.id, codeThread.id, { kind: "text", text: "implement it" });
      expect((await settled(ctx, project.id, codeRun.runId)).status).toBe("done");
      const code = spawns().at(-1);
      expect(code.envTest).toBe("passed");
      // The `tomrade` command in its shell calls as this run, like its MCP connection.
      expect(code.token).toBeTruthy();
      expect(code.args.join("\n")).toContain(code.token);
      const codeArgs = code.args.join("\n");
      expect(codeArgs).not.toContain("--strict-mcp-config");
      expect(codeArgs).toContain("--permission-mode\nbypassPermissions");
      expect(codeArgs).not.toContain("--max-turns");
    } finally {
      await ctx.fiber.dispose();
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });
});

describe("whether Claude Code is signed in", () => {
  it("says no only for a first-party account that `claude auth status` reports logged out", () => {
    expect(claudeSignedIn('{"loggedIn": true, "authMethod": "claude.ai", "apiProvider": "firstParty"}')).toBe(true);
    expect(claudeSignedIn('{"loggedIn": false, "apiProvider": "firstParty"}\n')).toBe(false);
    expect(claudeSignedIn('{"loggedIn": false}')).toBe(false);
    // Bedrock, Vertex and the like are signed in some other way; a version without the subcommand prints no JSON.
    expect(claudeSignedIn('{"loggedIn": false, "apiProvider": "bedrock"}')).toBeNull();
    expect(claudeSignedIn("error: unknown command 'auth'")).toBeNull();
  });
});

describe("how Claude Code signs in", () => {
  it("runs `claude auth login` itself, keeping `claude` in a terminal for a CLI without it", () => {
    const setup = claudeCodeEngineInfo({} as Context).local?.setup;
    expect(setup?.signInRun).toEqual({ args: ["auth", "login"] });
    expect(setup).toMatchObject({ signIn: "claude", signInRuns: true });
  });
});
