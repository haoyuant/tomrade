import { describe, expect, it } from "vitest";
import { frameBatch } from "../src/code-sessions/frames";
import { heldFrames } from "../src/code-sessions/held";
import { sameCellProps } from "../src/code-sessions/sameProps";

describe("a cell redraws only on what it shows", () => {
  const onFocus = () => undefined;
  const base = { number: 1, session: { id: "s", state: "running", title: "A" }, places: [{ cwd: "/a" }], look: { theme: "", dark: false, tokens: {}, locale: "en" }, onFocus, menu: null };

  it("takes rows made afresh with the same content as the same, and anything else that differs as a change", () => {
    expect(sameCellProps(base, { ...base, session: { ...base.session }, places: [{ cwd: "/a" }], look: { ...base.look } })).toBe(true);
    expect(sameCellProps(base, { ...base, session: { ...base.session, state: "waiting" } })).toBe(false);
    expect(sameCellProps(base, { ...base, number: 2 })).toBe(false);
    // A handler is compared as itself: the window hands each cell the same ones.
    expect(sameCellProps(base, { ...base, onFocus: () => undefined })).toBe(false);
  });
});

describe("fitting once a frame", () => {
  it("runs each job once in the next frame however often it was asked, and none that was cancelled", () => {
    const frames: (() => void)[] = [];
    const batch = frameBatch((run) => frames.push(run));
    const ran: string[] = [];
    const a = () => ran.push("a");
    const b = () => ran.push("b");
    for (let i = 0; i < 5; i++) batch.soon(a);
    batch.soon(b);
    batch.cancel(b);
    expect(frames).toHaveLength(1);
    frames.shift()!();
    expect(ran).toEqual(["a"]);
    batch.soon(b);
    expect(frames).toHaveLength(1);
    frames.shift()!();
    expect(ran).toEqual(["a", "b"]);
  });
});

describe("frames held while a cell cannot be seen", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const text = (held: { bytes: Uint8Array } | null) => (held ? new TextDecoder().decode(held.bytes) : null);

  it("keeps every byte since the last full frame, in order, and gives them once", () => {
    const held = heldFrames(100);
    held.hold({ seq: 1, full: false, bytes: bytes("a") });
    held.hold({ seq: 2, full: true, bytes: bytes("FULL") });
    held.hold({ seq: 3, full: false, bytes: bytes("b") });
    held.hold({ seq: 4, full: false, bytes: bytes("c") });
    const taken = held.take();
    expect(text(taken)).toBe("FULLbc");
    expect(taken?.seq).toBe(4);
    expect(held.take()).toBeNull();
  });

  it("keeps nothing past its cap, until a full frame puts the screen right again", () => {
    const held = heldFrames(4);
    held.hold({ seq: 1, full: false, bytes: bytes("abc") });
    held.hold({ seq: 2, full: false, bytes: bytes("de") });
    expect(held.stale).toBe(true);
    held.hold({ seq: 3, full: false, bytes: bytes("f") });
    expect(held.take()).toBeNull();
    held.hold({ seq: 4, full: true, bytes: bytes("ALL") });
    expect(held.stale).toBe(false);
    expect(text(held.take())).toBe("ALL");
  });
});
