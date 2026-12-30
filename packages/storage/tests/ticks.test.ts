import { describe, expect, it } from "vitest";
import type { ProjectManifest } from "@tomradex/storage";
import { agreed, decided, laterTicks, recordedIn } from "../src/ticks.js";

const manifest = (exports: unknown, ticks?: unknown) => ({ v: 2, schemaVersion: 1, project: { id: "p" }, exports, ticks }) as unknown as ProjectManifest;
const on = (at: number) => ({ on: true, at });
const off = (at: number) => ({ on: false, at });

describe("ticks", () => {
  it("go by the later word, whichever side it is on, and by the one that keeps data back at the same moment", () => {
    const [a, b] = [{ x: on(1), y: off(5), z: on(3) }, { x: off(2), y: on(4), z: off(3), w: on(1) }];
    expect(laterTicks(a, b)).toEqual({ w: on(1), x: off(2), y: off(5), z: off(3) });
    expect(laterTicks(b, a)).toEqual(laterTicks(a, b));
  });

  it("given now stand over a word from a clock that runs ahead", () => {
    expect(decided({ x: on(9_000) }, ["x", "y"], false, 100)).toEqual({ x: off(9_001), y: off(100) });
    const last = 8.64e15;
    expect(laterTicks({ x: on(last) }, decided({ x: on(last) }, ["x"], false, 100))).toEqual({ x: off(last) });
  });

  it("are read from a manifest only where they are ticks", () => {
    expect(recordedIn(manifest(["x"]))).toBeNull();
    expect(recordedIn(manifest(["x"], "no"))).toBeNull();
    const bad = { a: null, b: 1, c: { on: "yes", at: 1 }, d: { on: false, at: "1" }, e: off(0), f: off(1.5), g: off(9e15), unlisted: on(1) };
    expect(recordedIn(manifest(["x"], { ...bad, x: { ...on(3), more: 1 }, y: off(2) }))).toEqual({ x: on(3), y: off(2) });
    expect(agreed({}, manifest("x"), () => null)).toEqual({ ticks: {}, lists: [] });
    expect(agreed({}, manifest(["x", 7, "x"]), () => null)).toEqual({ ticks: { x: on(0) }, lists: ["x"] });
  });

  it("are taken back by a list without a record only where it dropped what was common, and nobody spoke since", () => {
    const base = () => manifest(["x", "y"], { x: on(5), y: on(5) });
    expect(agreed({ x: on(5), y: on(8), z: on(1) }, manifest([]), base).ticks).toEqual({ x: off(6), y: on(8), z: on(1) });
    expect(agreed({ x: on(5) }, manifest([]), () => null).ticks).toEqual({ x: on(5) });
  });
});
