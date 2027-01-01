import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryStore } from "@tomradex/memory";
import { Stores } from "../src/stores.js";
import { RamStore } from "./ram-store.js";

const place = { source: "ram", folder: null };
const offered = (open: () => MemoryStore | Promise<MemoryStore>) => {
  const stores = new Stores({ layer: "personal" }, () => ((key: string) => key) as never, () => {});
  stores.add({ id: "ram", title: "RAM", layers: ["personal"], open });
  return stores;
};

describe("a plugin's store", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("stays open until it is let go", async () => {
    const close = vi.fn();
    const store = await offered(() => Object.assign(new RamStore(), { close })).open(place);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(close).not.toHaveBeenCalled();
    store.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledOnce();
  });

  it("is closed where it opens after nobody waits any more, and is not asked again at once", async () => {
    const close = vi.fn();
    const open = vi.fn(() => new Promise<MemoryStore>((resolve) => setTimeout(() => resolve(Object.assign(new RamStore(), { close })), 15_000)));
    const stores = offered(open);
    const [first] = [expect(stores.open(place)).rejects.toThrow("placeSilent")];
    await vi.advanceTimersByTimeAsync(10_000);
    await first;
    await expect(stores.open(place)).rejects.toThrow("placeSilent");
    expect(open).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(close).toHaveBeenCalledOnce();
  });

  it("counts as one that leaves this computer where it does not say", async () => {
    const store = await offered(() => Object.assign(new RamStore(), { info: { id: "ram", title: "RAM", layers: ["personal"] } }) as never).open(place);
    expect(store.remote).toBe(true);
  });
});
