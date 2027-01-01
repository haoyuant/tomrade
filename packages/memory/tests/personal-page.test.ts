import { describe, expect, it, vi } from "vitest";
import { personalOf } from "@tomradex/memory";
import { pointsIn } from "../src/elsewhere.js";
import { machine } from "./world.js";

const page = async () => {
  const m = await machine();
  return { m, call: await m.screens() };
};
const rule = (text: string) => ({ kind: "rule" as const, text, projects: null });

describe("the page of what is the person's own", () => {
  it("shows an offer with where it came from and what is like it, and takes the answer to what was read", async () => {
    const { m, call } = await page();
    await call("memory.savePersonal", null, null, rule("Always answer me in Chinese, whatever the project."));
    await m.memory.remember({ kind: "personal", projectId: m.id, input: rule("Answer me in Chinese, whatever the project is.") }, { by: "ai:claude", via: "propose_personal", said: "中文回复", run: { id: "r", projectId: m.id, threadId: "t" } });
    const offer = (await call("memory.personal")).entries.find((entry) => entry.standing === "waits")!;
    expect(offer).toMatchObject({ offered: { by: "ai:claude", said: "中文回复", projectId: m.id, doubted: false }, like: "Always answer me in Chinese, whatever the project." });
    await call("memory.savePersonal", offer.id, offer.rev, { ...rule("Answer in Chinese."), projects: [m.id] });
    await expect(call("memory.judgePersonal", offer.id, offer.rev, "confirm")).rejects.toThrow(/changed while you were looking/);
    const after = (await call("memory.personal")).entries.find((entry) => entry.id === offer.id)!;
    expect(after).toMatchObject({ standing: "inUse", text: "Answer in Chinese.", projects: [m.id] });
    expect((await call("memory.removePersonal", after.id, after.rev)).entries).toHaveLength(1);
  });

  it("says in the person's words why something is not kept", async () => {
    const { m, call } = await page();
    await expect(call("memory.savePersonal", null, null, rule("password: hunter2-hunter2-hunter2"))).rejects.toThrow(/looks like it holds a key/);
    for (let i = 0; i < 15; i++) await personalOf(m.ctx).save(null, null, rule(`Rule number ${i} holds.`));
    await expect(call("memory.savePersonal", null, null, rule("One too many of them."))).rejects.toThrow(/15 personal rules/);
  });

  it("finds what the person told their agents elsewhere, only as they ask, and keeps none of it by itself", async () => {
    const { m, call } = await page();
    let reads = 0;
    m.memory.elsewhere(() => { reads += 1; return [{ from: "~/.claude/CLAUDE.md", text: "# Me\n\n- Answer in **Chinese**\n- token: sk-ant-REDACTED\n" }]; });
    m.memory.elsewhere(() => { throw new Error("not to be read"); });
    await call("memory.personal");
    expect(reads).toBe(0);
    expect(await call("memory.personalElsewhere")).toEqual({ found: [{ text: "Answer in Chinese", from: "~/.claude/CLAUDE.md", under: "Me" }], skipped: 1 });
    expect((await call("memory.personal")).entries).toEqual([]);
  });
});

it("keeps the lessons of a project that is removed, until the person deletes those too", async () => {
  const { m, call } = await page();
  await m.leave("Start redis before the tests", "They hang.");
  expect((await call("memory.personal")).left).toBe(0);
  m.ctx.projects.remove(m.id);
  expect((await call("memory.personal")).left).toBe(1);
  await call("memory.forgetLessons", null);
  expect((await call("memory.personal")).left).toBe(0);
});

it("counts nothing of a project that came back as left over", async () => {
  const { m, call } = await page();
  await m.leave("Start redis before the tests", "They hang.");
  const { projects } = m.ctx;
  const get = projects.get.bind(projects);
  projects.get = (() => null) as never;
  m.ctx.emit("projects/removed", m.id, { forGood: false });
  expect((await call("memory.personal")).left).toBe(1);
  m.ctx.emit("db/opened", m.id);
  expect((await call("memory.personal")).left).toBe(0);
  projects.get = get;
});

it("counts nothing as left over because the list of projects did not read", async () => {
  const { m, call } = await page();
  await m.leave("Start redis before the tests", "They hang.");
  const { projects } = m.ctx;
  const get = projects.get.bind(projects);
  projects.get = (() => null) as never;
  expect((await call("memory.personal")).left).toBe(0);
  await call("memory.forgetLessons", null);
  projects.get = get;
  expect((await call("memory.personal")).left).toBe(0);
  expect(m.memory.deliver({ projectId: m.id }, "session").find(({ kind }) => kind === "lesson")?.text).toContain("Start redis");
});

it("lets the person's own words settle what was offered or turned down in the same words", async () => {
  const { m, call } = await page();
  const own = personalOf(m.ctx);
  const from = { by: "ai:x", via: "t", projectId: m.id, session: "s", said: null, doubted: false };
  await own.offer(rule("Use C++ for tools."), from);
  const [offer] = own.entries();
  await own.judge(offer!.id, offer!.rev, "decline");
  expect(await own.offer({ ...rule("Use C++ for tools."), kind: "fact" }, from)).toBe("declined");
  expect(await own.offer(rule("Use C# for tools."), from)).toBe("waits");
  const gone = vi.spyOn(own as unknown as { gone(id: string): void }, "gone");
  await call("memory.savePersonal", null, null, rule("use C++ for tools"));
  // From the daily copies as well.
  expect(gone.mock.calls).toEqual([[offer!.id, false]]);
  expect(own.entries().map((entry) => entry.title).sort()).toEqual(["Use C# for tools.", "use C++ for tools"]);
  expect(await own.offer(rule("Use C++ for tools."), from)).toBe("there");
  // One that holds in a project alone does not answer for all of them.
  await call("memory.savePersonal", null, null, { ...rule("Answer in Chinese."), projects: ["elsewhere"] });
  expect(await own.offer(rule("Answer in Chinese."), from)).toBe("waits");
});

it("takes a short sentence from the person, and says in their words why one is not kept", async () => {
  const { call } = await page();
  await call("memory.savePersonal", null, null, rule("说中文"));
  await expect(call("memory.savePersonal", null, null, rule("x"))).rejects.toThrow("Say it in a few words.");
  await expect(call("memory.savePersonal", null, null, rule("Mind this <!-- not that -->"))).rejects.toThrow("they would not be seen here");
});

it("keeps what the person is said to have said short, and none of it with a secret", async () => {
  const { m, call } = await page();
  const offer = (text: string, said: string) => m.memory.remember({ kind: "personal", projectId: m.id, input: rule(text) }, { by: "ai:claude", via: "propose_personal", said, run: { id: "r", projectId: m.id, threadId: "t" } });
  await offer("Small steps only", "yes ".repeat(5000));
  await offer("Answer in Chinese", `my token is ghp_${"a1B2".repeat(9)}`);
  const said = (await call("memory.personal")).entries.map((entry) => entry.offered!.said);
  expect(said[0]).toHaveLength(300);
  expect(said[1]).toBeNull();
});

const points = (text: string, known: string[] = []) => pointsIn([{ from: "f", text }], known);
const said = (text: string) => points(text).found.map((one) => one.text);

it("takes the points of a text whole, not its tables or code, and each once", () => {
  const text = "---\ntitle: x\n---\n1. Small steps only\n- Small steps only\n\n| a | b |\n```sh\nrm -rf build\n```\n> quoted words\nNo em dashes, ever.\n\n<!-- hidden words -->\n- " + "long ".repeat(60);
  for (const one of [text, text.replaceAll("\n", "\r\n")]) expect(points(one, ["no em dashes, ever."])).toEqual({ found: [{ text: "Small steps only", from: "f", under: null }], skipped: 1 });
  expect(said("- Never push to main unless I have\n  told you to\n- Next one")).toEqual(["Never push to main unless I have told you to", "Next one"]);
  expect(said("Use `__dirname` and `**/*.gen.ts`, **always** so")).toEqual(["Use __dirname and **/*.gen.ts, always so"]);
  expect(said("```x``` is a word\n\nAnd this is read")).toEqual([expect.stringContaining("is a word"), "And this is read"]);
  expect(said("```sh\nrm -rf build\n```js\nstill code\n```\n- This is read")).toEqual(["This is read"]);
  expect(said("Say `<!--` as it is\n\n- Small steps only\n\nAnd <!-- not this\nnor this --> this too")).toEqual(["Say <!-- as it is", "Small steps only", "And this too"].slice(1));
  expect(said("**Never use `rm`, ever**\n\nKeep my__name__here")).toEqual(["Never use rm, ever", "Keep my__name__here"]);
  expect(said("Answer in Chinese.\nTake small steps.\nAsk before you push.")).toEqual(["Answer in Chinese. Take small steps. Ask before you push."]);
  expect(said("Never do these.\nPush to main.\nForce push.")).toEqual(["Never do these. Push to main. Force push."]);
});

it("says what a point stands under, without which it may say the opposite", () => {
  expect(points("## Forbidden\n- run migrations\n\n## Work\nNever do any of these:\n- push to main\n  - with force").found.map(({ text, under }) => [text, under])).toEqual([
    ["run migrations", "Forbidden"], ["push to main", "Work › Never do any of these:"], ["with force", "Work › Never do any of these: › push to main"]
  ]);
});

it("cuts a paragraph too long to keep whole at its lines, each with the first and the last beside it", () => {
  const [long, last] = [`${"and so on ".repeat(18)}here.`, "All of it only when I say so."];
  expect(points(`Never do these.\nPush to main.\n${long}\n${last}`).found.map(({ text, under }) => [text, under])).toEqual([
    ["Never do these.", last], ["Push to main.", `Never do these. › ${last}`], [long, `Never do these. › ${last}`], [last, "Never do these."]
  ]);
});

it.each([
  ["a table of it", "| password | hunter2hunter2 |\n- small steps", [["small steps", null]], 0],
  ["what is quoted above", "> The password for prod is hunter2hunter2\n\n- small steps", [], 1],
  ["a few words on", "- password of staging: hunter2hunter2\n- small steps", [["small steps", null]], 1],
  ["its heading", "## Passwords\n- hunter2hunter2\n- db: hunter2hunter3", [], 2],
  ["a heading below another", "## Password\n### hunter2hunter2\n- small steps", [], 1],
  ["a quote on two lines", "> The password for prod:\n> hunter2hunter2\n\n- small steps", [], 1],
  ["a table of one column", "| Password |\n|---|\n| hunter2hunter2 |\n\n- small steps", [], 1],
  ["a name and its value in two paragraphs", "The password is\n\nhunter2hunter2\n\n- small steps", [["The password is", null]], 2],
  ["the end of a long paragraph", `Use small steps.\n${"and so on ".repeat(60)}\nThe database password is\nhunter2hunter2`, [], 1]
])("never shows a secret, by %s", (_what, text, found, skipped) => {
  const all = points(text);
  expect([all.found.map((one) => [one.text, one.under]), all.skipped]).toEqual([found, skipped]);
});

it.each([
  ["a lead above a line across", "Never do these:\n\n---\n\n- push to main", "Never do these:"],
  ["a table's head", "| Never |\n|---|\n- push to main", "Never"],
  ["a lead with no colon", "**Never**\n\n- push to main", "Never"],
  ["a heading underlined", "Never\n-----\n- push to main", "Never"],
  ["a heading in HTML", "<h2>Never</h2>\n\n- push to main", "Never"],
  ["the headings above", "# Never\n## Git\n- push to main", "Never › Git"],
  ["a quoted lead", "> Never do these:\n\n- push to main", "Never do these:"],
  ["a table's row", "| Never |\n- push to main", "Never"],
  ["a line right after an item", "- one\nNever do these:\n- push to main", "Never do these:"],
  ["a lead before paragraphs", "Never:\n\npush to main", "Never:"],
  ["an item with nothing below it", "- Never:\n\npush to main", "Never:"],
  ["a paragraph within an item", "- Never:\n\n  push to main", "Never:"],
  ["every item above", "- Git\n  - Never:\n    - push to main", "Git › Never:"],
  ["another lead before", "Always:\n- one\n\nBut never do these\n- push to main", "Always: › But never do these"]
])("keeps with a point %s", (_what, text, under) => {
  expect(points(text).found.find((one) => one.text === "push to main")).toMatchObject({ under });
});

it("shows words twice that stand under something else each time", () => {
  expect(points("## Always\n- push to main\n## Never\n- push to main\n- push to main").found.map(({ under }) => under)).toEqual(["Always", "Never"]);
});

it("takes the same words for the same, however they are marked or spaced", async () => {
  const { m } = await page();
  const own = personalOf(m.ctx);
  const from = { by: "ai:x", via: "t", projectId: m.id, session: "s", said: null, doubted: false };
  for (const text of ["用 pnpm，不用 npm", "用pnpm,不用npm", "用 `pnpm`，不用「npm」"]) await own.offer(rule(text), from);
  expect(own.entries()).toHaveLength(1);
  for (const text of ["Use C++", "Use C#"]) await own.offer(rule(text), from);
  expect(own.entries()).toHaveLength(3);
});

it("reads a long line of marks at once", () => {
  const started = performance.now();
  for (const line of [`# a${" ".repeat(60_000)}b`, "**a ".repeat(15_000), "__a ".repeat(15_000)]) points(line);
  expect(performance.now() - started).toBeLessThan(1_500);
});

it.each(["## Database password\n- hunter2hunter2", "The database password is hunter2hunter2", "My API key is 8f3c9a7be1d24f0b9a7be1d24f0b", "pwd hunter2hunter2", "数据库密码:hunter2hunter2", "密码是 hunter2hunter2", "password:\n\nhunter22"])("shows no secret said in words: %s", (text) => {
  expect(points(text)).toEqual({ found: [], skipped: 1 });
});

it("takes talk of secrets for no secret", () => {
  const text = ["Never print any password", "Tokens are kept in the vault", "Ask for the API key first", "密码从不写进日志"];
  expect(said(`Never log a token:\n${text.map((one) => `- ${one}`).join("\n")}`)).toEqual(text);
});

it("shows no secret that runs over lines", () => {
  const key = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU", "QyNTUxOQAAACBhYmNkZWZnaGlqa2xt", "-----END OPENSSH PRIVATE KEY-----"].join("\n");
  expect(said(`Mine:\n${key}\n\n- Small steps only`)).toEqual(["Small steps only"]);
});
