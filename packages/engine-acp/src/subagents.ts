type Json = Record<string, any>;

const TEAM = "codebuddy.ai/teamUpdate";
const SUBAGENT = "codebuddy.ai/isSubagent";
const BACKGROUND = "codebuddy.ai/isBackground";
const PARENT = "codebuddy.ai/parentToolCallId";

const brief = (text: unknown): string => {
  const line = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

interface Subagent { id: string; kind: "agent"; title: string; doing: string | null; startedAt: number }

/**
 * The subagents at work, read from a session's updates. ACP has no word for them, so only what an agent says plainly
 * counts: a call that names a `subagent_type` (OpenCode), or one CodeBuddy marks as a subagent's. No other is guessed.
 */
export class Subagents {
  private working = new Map<string, Subagent>();
  /** Calls that only started one: they end at once, and its team says when it is done. */
  private background = new Set<string>();
  private joined = new Set<string>();
  private ended = new Set<string>();

  list(): Subagent[] {
    return [...this.working.values()].map((one) => ({ ...one }));
  }

  /** Whether the update changed the list. */
  read(update: Json): boolean {
    const team = update._meta?.[TEAM];
    if (Array.isArray(team?.members)) return this.team(team.members);
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false;
    const id = update.toolCallId;
    if (typeof id !== "string") return false;
    const step = this.step(update);
    if (update._meta?.[BACKGROUND] === true) this.background.add(id);
    if (update.status === "completed" || update.status === "failed") {
      if (update.status === "completed" && this.background.has(id)) return step;
      this.ended.add(id);
      return this.working.delete(id) || step;
    }
    const type = update.rawInput?.subagent_type;
    const known = this.working.get(id);
    if (!known && (this.ended.has(id) || (update._meta?.[SUBAGENT] !== true && !(typeof type === "string" && type)))) return step;
    const title = brief(update.rawInput?.description) || known?.title || brief(update.title) || brief(type);
    if (known?.title === title) return step;
    this.working.set(id, known ? { ...known, title } : { id, kind: "agent", title, doing: null, startedAt: Date.now() });
    return true;
  }

  /** None outlives the turn: the agent answers its prompt once they are done. */
  clear(): boolean {
    const had = this.working.size > 0;
    this.working.clear(); this.background.clear(); this.joined.clear(); this.ended.clear();
    return had;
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
    const running = new Set(members.filter((member) => member.status === "running").map((member) => member.parentToolCallId));
    let changed = false;
    for (const id of this.background) {
      // its team is announced before it has joined
      if (running.has(id)) this.joined.add(id);
      else if (this.joined.has(id)) changed = this.working.delete(id) || changed;
    }
    return changed;
  }
}
