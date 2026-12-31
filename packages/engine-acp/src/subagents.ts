type Json = Record<string, any>;

const TEAM = "codebuddy.ai/teamUpdate";
const SUBAGENT = "codebuddy.ai/isSubagent";
const BACKGROUND = "codebuddy.ai/isBackground";
const PARENT = "codebuddy.ai/parentToolCallId";
/** Antigravity's call that starts one, and what its subagents' own calls begin their ids with. */
const INVOKE = "invoke_subagent";
const FROM = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):/;

/** Gemini CLI's tool for one, which it names in the call's id alone, and Hermes's, named in the title. */
const GEMINI = "invoke_agent";
const HERMES = /^delegate_task(?::\s*(.*))?$/s;

const brief = (text: unknown): string => {
  const line = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

interface Subagent { id: string; kind: "agent"; title: string; doing: string | null; startedAt: number }
/** One of Antigravity's, known by its own calls. `one`: which it is; null while several could be, "counted" once those are all gone. */
interface Child { one: Subagent | null | "counted"; reported: boolean }

/**
 * The subagents at work, read from a session's updates. ACP has no word for them, so only what an agent says plainly
 * counts: a call that names a `subagent_type` (OpenCode), one CodeBuddy marks as a subagent's, or the tool Antigravity,
 * Cursor, Gemini CLI or Hermes has for it. No other is guessed.
 */
export class Subagents {
  private working = new Map<string, Subagent>();
  /** Calls that only started one: they end at once, and its team says when it is done. */
  private background = new Set<string>();
  private joined = new Set<string>();
  private ended = new Set<string>();
  private children = new Map<string, Child>();

  /** `session`: the conversation's own, which Antigravity's subagents report to. `callName`: the tool a call's id names. */
  constructor(private session?: string, private callName?: (id: string) => string | undefined) {}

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
    const from = FROM.exec(id)?.[1];
    if (from) return this.child(from, update);
    const step = this.step(update);
    if (update._meta?.[BACKGROUND] === true || update.name === INVOKE) this.background.add(id);
    if (update.status === "completed" || update.status === "failed") {
      if (update.status === "completed" && this.background.has(id)) return step;
      this.ended.add(id);
      return this.working.delete(id) || step;
    }
    const type = update.rawInput?.subagent_type;
    const known = this.working.get(id);
    const hermes = HERMES.exec(update.title ?? "");
    const starts = () => update._meta?.[SUBAGENT] === true || update.name === INVOKE || !!hermes || (typeof type === "string" && !!type)
      || update.rawInput?._toolName === "task" || (update.name ?? this.callName?.(id)) === GEMINI;
    if (!known && (this.ended.has(id) || !starts())) return step;
    const title = brief(update.rawInput?.description) || (update.name === INVOKE && brief(update.rawInput?.Role)) || brief(hermes?.[1]) || known?.title || brief(update.title) || brief(type);
    if (known?.title === title) return step;
    this.working.set(id, known ? { ...known, title } : { id, kind: "agent", title, doing: null, startedAt: Date.now() });
    return true;
  }

  /** None outlives the turn: the agent answers its prompt once they are done. */
  clear(): boolean {
    const had = this.working.size > 0;
    this.working.clear(); this.background.clear(); this.joined.clear(); this.ended.clear(); this.children.clear();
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

  /** A call an Antigravity subagent makes: nothing says which start it came from, so with several open none is named. */
  private child(from: string, update: Json): boolean {
    const sure = () => [...this.children.values()].map((child) => child.one);
    const open = () => [...this.working.values()].filter((one) => this.background.has(one.id) && !sure().includes(one));
    let child = this.children.get(from);
    if (!child) {
      const could = open();
      this.children.set(from, (child = { one: could.length === 1 ? could[0]! : could.length ? null : "counted", reported: false }));
    }
    const { one } = child;
    if (update.name === "send_message") {
      if (update.status !== "completed" || !this.session || update.rawInput?.Recipient !== this.session || child.reported) return false;
      child.reported = true;
      if (one === "counted") return false;
      if (one) return this.working.delete(one.id);
      const unsure = [...this.children.values()].filter((other) => other.one === null);
      const left = open();
      if (unsure.filter((other) => other.reported).length < left.length) return false;
      for (const other of unsure) other.one = "counted";
      for (const gone of left) this.working.delete(gone.id);
      return true;
    }
    // it told something on its way, and goes on
    const back = child.reported && !!one && one !== "counted";
    child.reported = false;
    if (!one || one === "counted") return false;
    if (back) this.working.set(one.id, one);
    const doing = brief(update.rawInput?.toolSummary) || brief(update.title);
    if (!doing || one.doing === doing) return back;
    one.doing = doing;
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
