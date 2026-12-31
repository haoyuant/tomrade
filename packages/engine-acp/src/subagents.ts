type Json = Record<string, any>;

const TEAM = "codebuddy.ai/teamUpdate";
const SUBAGENT = "codebuddy.ai/isSubagent";
const BACKGROUND = "codebuddy.ai/isBackground";
const PARENT = "codebuddy.ai/parentToolCallId";
/** Antigravity's tool for them, one call for several, named in the title alone; and Gemini CLI's, named in the call's id. */
const INVOKE = /^(Run invoke_subagent\?|Running invoke_subagent)$/;
const GEMINI = "invoke_agent";

const brief = (text: unknown): string => {
  const line = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

interface Subagent { id: string; kind: "agent"; title: string; doing: string | null; startedAt: number }

/**
 * The subagents at work, read from a session's updates. ACP has no word for them, so only what an agent says plainly
 * counts: a call that names a `subagent_type` (OpenCode), one CodeBuddy marks as a subagent's, or the tool Antigravity,
 * Cursor or Gemini CLI has for it. No other is guessed. Hermes is left out: its calls end once the work is handed out,
 * and nothing it sends says when that is done.
 */
export class Subagents {
  private working = new Map<string, Subagent>();
  /** Calls that only started one: they end at once, and its team says when it is done. */
  private background = new Set<string>();
  private joined = new Set<string>();
  private ended = new Set<string>();
  /** Those a call of Antigravity's asks to start: named only while it waits for permission. */
  private asked = new Map<string, Json[]>();

  /** `callName`: the tool a call's id names. */
  constructor(private callName?: (id: string) => string | undefined) {}

  list(): Subagent[] {
    return [...this.working.values()].map((one) => ({ ...one }));
  }

  /** Whether the update changed the list. One it cannot read changes nothing: a throw here would end the agent's connection. */
  read(update: Json): boolean {
    try { return this.take(update); } catch { return false; }
  }

  /** The turn is over, and the agent begins none by itself. */
  clear(): boolean {
    const had = this.working.size > 0;
    this.working.clear(); this.background.clear(); this.joined.clear(); this.ended.clear(); this.asked.clear();
    return had;
  }

  private take(update: Json): boolean {
    const team = update._meta?.[TEAM];
    if (Array.isArray(team?.members)) return this.team(team.members);
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false;
    const id = update.toolCallId;
    if (typeof id !== "string") return false;
    if (INVOKE.test(update.title)) {
      const given = update.rawInput?.Subagents;
      if (Array.isArray(given) && given.length) this.asked.set(id, given);
      // allowed for good, it asks no more, and says neither whom nor how many
      if (update.status === "in_progress") return this.several(id, this.asked.get(id) ?? [{}]);
      if (update.status === "pending") return false;
    }
    const step = this.step(update);
    if (update._meta?.[BACKGROUND] === true) this.background.add(id);
    if (update.status === "completed" || update.status === "failed") {
      if (update.status === "completed" && this.background.has(id)) return step;
      this.ended.add(id);
      const gone = [...this.working.keys()].filter((one) => one === id || (update.status === "failed" && one.startsWith(`${id}/`)));
      for (const one of gone) this.working.delete(one);
      return gone.length > 0 || step;
    }
    const type = update.rawInput?.subagent_type;
    const known = this.working.get(id);
    const starts = () => update._meta?.[SUBAGENT] === true || (typeof type === "string" && !!type)
      || update.rawInput?._toolName === "task" || (update.name ?? this.callName?.(id)) === GEMINI;
    if (!known && (this.ended.has(id) || !starts())) return step;
    const title = brief(update.rawInput?.description) || known?.title || brief(update.title) || brief(type);
    if (known?.title === title) return step;
    this.working.set(id, known ? { ...known, title } : { id, kind: "agent", title, doing: null, startedAt: Date.now() });
    return true;
  }

  /** Those one call of Antigravity's starts. It ends at once and nothing says when they are done, so they stay for the turn, which waits for them. */
  private several(call: string, given: Json[]): boolean {
    let changed = false;
    for (const [at, one] of given.entries()) {
      const id = `${call}/${at}`;
      if (this.working.has(id)) continue;
      this.working.set(id, { id, kind: "agent", title: brief(one?.Role) || "subagent", doing: null, startedAt: Date.now() });
      changed = true;
    }
    return changed;
  }

  /** What one does now: the call it makes itself, which names the call that started it. */
  private step(update: Json): boolean {
    const parent = this.working.get(update._meta?.[PARENT]);
    const doing = brief(update.rawInput?.description) || brief(update.title);
    if (!parent || !doing || parent.doing === doing) return false;
    parent.doing = doing;
    return true;
  }

  private team(members: Json[]): boolean {
    const running = new Set(members.filter((member) => member?.status === "running").map((member) => member.parentToolCallId));
    let changed = false;
    for (const id of this.background) {
      // its team is announced before it has joined
      if (running.has(id)) this.joined.add(id);
      else if (this.joined.has(id)) changed = this.working.delete(id) || changed;
    }
    return changed;
  }
}
