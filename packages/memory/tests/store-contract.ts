import { it } from "vitest";
import { STORE_CHECKS, sampleEntry, type Opened } from "../src/store-contract.js";

export const entry = sampleEntry;

/** What `memory` counts on from any store. */
export function storeContract(open: () => Promise<Opened>): void {
  for (const check of STORE_CHECKS) it(check.name, () => check.run(open));
}
