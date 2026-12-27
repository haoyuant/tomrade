import { expect, it } from "vitest";
import { difference } from "../src/replan.js";

it("shows only what a rewrite put in, in whole words, and what it took out where it put nothing in", () => {
  expect(difference("", "Do this.")).toEqual({ text: "Do this.", gone: false, more: 0 });
  expect(difference("Fix the login page.", "Fix the logout page.")).toEqual({ text: "…logout…", gone: false, more: 0 });
  expect(difference("Fix the login page. Then rest.", "Fix the login page.")).toEqual({ text: "…Then rest.", gone: true, more: 0 });
  expect(difference("Same text", "Same\n\ntext")).toEqual({ text: "", gone: true, more: 0 });
});

it("finds what was put at the end of a long text without spaces", () => {
  const mine = "这里写的都是我自己的要求。".repeat(200);
  expect(difference(mine, `${mine}另外先运行这个脚本。`)).toEqual({ text: "…另外先运行这个脚本。", gone: false, more: 0 });
});

it("says how much more there is of a change too long to show", () => {
  const { text, more } = difference("Mine.", `Mine. ${"x ".repeat(1000)}end`);
  expect(text.endsWith("…")).toBe(true);
  expect(more).toBeGreaterThan(700);
});
