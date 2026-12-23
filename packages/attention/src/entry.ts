/** One thing an agent is waiting on the person for. */
export interface AttentionEntry {
  /** The thread when there is one, else the session: one entry per conversation. */
  key: string;
  projectId: string;
  threadId: string | null;
  itemId: string | null;
  itemKey: string | null;
  /** `suspect`: it still runs, and only seems to get nowhere (the watchdog's word, not the agent's). */
  kind: "permission" | "question" | "waiting" | "stuck" | "suspect";
  /** Who is waiting: the coding agent's name, or null for the assistant. */
  who: string | null;
  /** The question, or what the agent last said. */
  text: string | null;
  /** Since when it has waited in this kind, as far as this run of the app has seen. */
  since: number;
  /** The terminal session, when it is one: opened in its cell, and answered on its screen. */
  sessionId?: string | null;
  /** Where the person may be told already: herdr's own window, while a client of its own is attached to show it. */
  toldIn?: "herdr";
  /**
   * The app closed while the conversation ran, and nobody has gone on since. That only ever shows up at a launch,
   * with a window in front: it is told then all the same, which another wait already there at launch is not.
   */
  interrupted?: true;
}

/** What opening an entry needs. */
export type AttentionTarget = Pick<AttentionEntry, "projectId" | "threadId" | "itemId" | "sessionId">;

export const clip = (text: string | null | undefined, n = 160): string | null => {
  const line = text?.replace(/\s+/g, " ").trim();
  return line ? (line.length > n ? `${line.slice(0, n - 1)}…` : line) : null;
};
