import { codexStep } from "./steps.js";

type Json = Record<string, any>;

const WORKING = new Set(["pendingInit", "running"]);

const brief = (text: unknown): string => {
  const line = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

interface Subagent { id: string; kind: "agent"; title: string; doing: string | null; startedAt: number }

/** The subagents at work, each a thread of its own whose messages come over the same connection as the conversation's. */
export class CodexSubagents {
  private known = new Map<string, Subagent>();
  private working = new Set<string>();
  /** Threads in a turn of their own, also those not known yet: which comes first, that or the word of who they are, is not said. */
  private active = new Set<string>();

  constructor(private session: string) {}

  list(): Subagent[] {
    return [...this.working].map((id) => ({ ...this.known.get(id)! }));
  }

  /** Whether the message changed the list. One it cannot read changes nothing: a throw here would end Codex's connection. */
  read(method: string, params: Json): boolean {
    try { return this.take(method, params); } catch { return false; }
  }

  private take(method: string, params: Json): boolean {
    if (method === "thread/started") {
      const thread = params.thread ?? {};
      return this.ours(thread.parentThreadId) ? this.began(thread.id, brief(thread.agentNickname) || brief(thread.agentRole)) : false;
    }
    const id = params.threadId;
    const active = method === "turn/started" ? true
      : method === "turn/completed" || method === "thread/closed" ? false
      : method === "thread/status/changed" ? params.status?.type === "active" : undefined;
    if (active !== undefined && typeof id === "string") this.active[active ? "add" : "delete"](id);
    if (!this.ours(id)) return false;
    const item = method === "item/started" || method === "item/completed" ? params.item : undefined;
    if (item?.type === "collabAgentToolCall") return this.called(item);
    if (item?.type === "subAgentActivity") {
      const title = brief(String(item.agentPath ?? "").split("/").at(-1));
      if (item.kind === "started") return this.began(item.agentThreadId, title);
      if (item.kind === "interacted") return this.heard(item.agentThreadId, title);
      return this.ended(item.agentThreadId);
    }
    if (id === this.session) return false;
    if (active !== undefined) return active ? this.began(id) : this.ended(id);
    const doing = method === "item/started" ? brief(codexStep(item ?? {})?.label) : "";
    if (!doing) return false;
    const back = this.began(id);
    const one = this.known.get(id)!;
    if (one.doing === doing) return back;
    one.doing = doing;
    return true;
  }

  /** The turn is over. One that goes on is listed again once a later turn hears of it, by the name it had. */
  clear(): boolean {
    const had = this.working.size > 0;
    this.working.clear(); this.active.clear();
    return had;
  }

  private ours(id: unknown): boolean {
    return id === this.session || (typeof id === "string" && this.known.has(id));
  }

  private called(item: Json): boolean {
    let changed = false;
    const states: Json = item.agentsStates ?? {};
    for (const id of new Set<string>([...(item.receiverThreadIds ?? []), ...Object.keys(states)])) {
      const status = states[id]?.status;
      const title = item.tool === "spawnAgent" ? brief(item.prompt) : "";
      // said of how it was before it was closed, or of one reopened with nothing to do yet
      if (item.tool === "closeAgent") changed = this.ended(id) || changed;
      else if (item.tool === "resumeAgent") changed = this.heard(id) || changed;
      else if (WORKING.has(status)) changed = this.began(id, title) || changed;
      else if (status) changed = this.ended(id) || changed;
    }
    return changed;
  }

  /** Named by a call that may give it nothing to do: at work only if it is in a turn. */
  private heard(id: unknown, title = ""): boolean {
    return this.active.has(id as string) ? this.began(id, title) : this.met(id, title);
  }

  /** Whether one in the list got its name. */
  private met(id: unknown, title = ""): boolean {
    if (typeof id !== "string" || !id || id === this.session) return false;
    const one = this.known.get(id);
    if (!one) this.known.set(id, { id, kind: "agent", title, doing: null, startedAt: Date.now() });
    else if (title && !one.title) { one.title = title; return this.working.has(id); }
    return false;
  }

  private began(id: unknown, title = ""): boolean {
    const named = this.met(id, title);
    const one = this.known.get(id as string);
    if (!one || this.working.has(one.id)) return named;
    one.startedAt = Date.now(); one.doing = null;
    this.working.add(one.id);
    return true;
  }

  private ended(id: unknown): boolean {
    if (typeof id !== "string") return false;
    this.active.delete(id);
    return this.working.delete(id);
  }
}
