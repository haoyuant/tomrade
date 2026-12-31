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

  constructor(private session: string) {}

  list(): Subagent[] {
    return [...this.working].map((id) => ({ ...this.known.get(id)! }));
  }

  /** Whether the message changed the list. */
  read(method: string, params: Json): boolean {
    if (method === "thread/started") {
      const thread = params.thread ?? {};
      return this.ours(thread.parentThreadId) ? this.began(thread.id, brief(thread.agentNickname) || brief(thread.agentRole)) : false;
    }
    const id = params.threadId;
    if (!this.ours(id)) return false;
    const item = method === "item/started" || method === "item/completed" ? params.item : undefined;
    if (item?.type === "collabAgentToolCall") return this.called(item);
    if (item?.type === "subAgentActivity") {
      if (item.kind === "started" || item.kind === "interacted") return this.began(item.agentThreadId, brief(String(item.agentPath ?? "").split("/").at(-1)));
      return this.ended(item.agentThreadId);
    }
    if (id === this.session) return false;
    if (method === "turn/started") return this.began(id);
    if (method === "turn/completed" || method === "thread/closed") return this.ended(id);
    if (method === "thread/status/changed") return params.status?.type === "active" ? this.began(id) : this.ended(id);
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
    this.working.clear();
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
      if (WORKING.has(status)) changed = this.began(id, title) || changed;
      else if (status) changed = this.ended(id) || changed;
    }
    return changed;
  }

  private began(id: unknown, title = ""): boolean {
    if (typeof id !== "string" || !id || id === this.session) return false;
    const one = this.known.get(id);
    const named = !!title && !one?.title;
    if (!one) this.known.set(id, { id, kind: "agent", title, doing: null, startedAt: Date.now() });
    else if (named) one.title = title;
    if (this.working.has(id)) return named;
    if (one) { one.startedAt = Date.now(); one.doing = null; }
    this.working.add(id);
    return true;
  }

  private ended(id: unknown): boolean {
    return typeof id === "string" && this.working.delete(id);
  }
}
