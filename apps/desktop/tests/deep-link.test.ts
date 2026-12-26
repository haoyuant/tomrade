import { expect, it, vi } from "vitest";
import type { Context } from "cordis";

const electron = vi.hoisted(() => ({ openExternal: vi.fn() }));
vi.mock("electron", () => ({ app: {}, BrowserWindow: {}, dialog: {}, shell: electron }));
import { deepLinks, parseDeepLink } from "../src/deep-link.js";
import { shell } from "../src/shell.js";

it("reads the links IM replies carry, and nothing else", () => {
  expect(parseDeepLink("tomrade://item/p%201/TOM-12")).toEqual({ kind: "item", projectId: "p 1", ref: "TOM-12" });
  expect(parseDeepLink("tomrade://thread/p1/t-9")).toEqual({ kind: "thread", projectId: "p1", ref: "t-9" });
  expect(parseDeepLink("tomrade://file/p1/f%2Fx")).toEqual({ kind: "file", projectId: "p1", ref: "f/x" });
  for (const bad of ["https://item/p1/TOM-1", "tomrade://view/p1/x", "tomrade://item/p1", "tomrade://item/p1/a/b", "tomrade://item/p1/%E0%A4%A", "not a url"]) {
    expect(parseDeepLink(bad)).toBeNull();
  }
});

it("follows a ticket link clicked in the app, sends the web to the browser, and refuses other schemes", async () => {
  const channels = new Map<string, (url: string) => void>();
  const send = vi.fn();
  const ctx = {
    ipc: { handle: (name: string, fn: (url: string) => void) => channels.set(name, fn), send },
    projects: { get: (id: string) => (id === "p1" ? { id } : undefined) },
    items: { getByKey: (_: string, key: string) => (key === "TOM-12" ? { id: "i-12" } : undefined), get: () => undefined },
    on: () => {},
    effect: (run: () => unknown) => run()
  } as unknown as Context;
  shell.apply(ctx);
  deepLinks.apply(ctx);
  const open = channels.get("shell.openExternal")!;

  open("tomrade://item/p1/TOM-12");
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith("app.open", { projectId: "p1", itemId: "i-12" }));
  expect(electron.openExternal).not.toHaveBeenCalled();

  open("https://example.com/");
  for (const refused of ["file:///etc/passwd", "mailto:a@example.com", "javascript:alert(1)", "vscode://file/x", "tomrade://view/p1/x"]) open(refused);
  await new Promise((done) => setTimeout(done));
  expect(electron.openExternal.mock.calls).toEqual([["https://example.com/"]]);
  expect(send).toHaveBeenCalledTimes(1);

  open(" TOMRADE://item/p1/TOM-12");
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
});
