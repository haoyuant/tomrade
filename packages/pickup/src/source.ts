import type { Item } from "@tomradex/domain";
import type { PickupEvent, Stream } from "./rules.js";
import type { PickupRecord } from "./store.js";

export interface LiveScope {
  projectId: string;
  /** When the source's oldest rule was turned on. */
  since: number;
  /** Events of this source that were still going on at the last look. */
  open: (Stream & { eventId: string })[];
}

export interface LiveEvents {
  events: PickupEvent[];
  /** Open events that ended without anything else to say about them. */
  recovered?: { eventId: string; at: number; note: string }[];
}

/** Where events come from. Reading one must change nothing anywhere. */
export interface PickupSource {
  id: string;
  title(): string;
  /** Whether a rule may say what must hold in the text; without one, the event itself is the whole question. */
  conditional: boolean;
  /** Null when it can be read in this project; otherwise why not, in the person's language. */
  unavailable(projectId: string): Promise<string | null>;
  live(scope: LiveScope): Promise<LiveEvents>;
  /** What already happened since `from`, newest first, to try a rule on. */
  past(projectId: string, from: number): Promise<PickupEvent[]>;
  /** A person asked for a ticket of it. */
  take(projectId: string, record: PickupRecord): Promise<Item>;
}
