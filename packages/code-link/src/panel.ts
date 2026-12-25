import type { Context } from "cordis";
import type { EngineApproval } from "@tomradex/agent";
import type { TerminalInput } from "@tomradex/contracts";
import { droppedText, dropsFolder, readableDrops } from "./drop.js";
import { arrowsTo, BOX_LINES, choiceOnScreen, inputBoxOnScreen, PROMPT_LINES, promptOnScreen, tailLines, trustOnScreen } from "./prompt.js";
import type { CodeLinkStore, SessionView } from "./store.js";

/** The most of a pane's screen one read of its tail takes. */
const TAIL_MAX = 200;
/** How soon a waiting session whose screen showed no prompt is looked at again. */
const GLANCE_RECHECK_MS = 2000;
/** A card's lines of a pane are read again at most this often, however fast its session moves… */
const TAIL_MIN_MS = 2000;
/** …and, while a list asks and nothing moved, once they are this old. */
const TAIL_STALE_MS = 10_000;
/** How many of a pane's rows a card's two lines are found in. */
const TAIL_ROWS = 12;
/** How often, and how many times, the screen is read for the cursor to land where the arrows sent it. */
const CURSOR_LOOK_MS = 100;
const CURSOR_LOOKS = 15;
/** How many lines a card shows, and how long each may be. */
const TAIL_SHOWN = 2;
const TAIL_LINE_MAX = 200;

/** The agent whose input box `inputBoxOnScreen` was read from; another's is never typed into unasked. */
const BOXED_AGENT = "claude-code";
/** What a terminal backend calls it in a pane. */
const BOXED_IN_PANE = "claude";

/** What the session lists show of a live terminal session without opening it: its pane's last lines, and whether its card can answer its prompt. */
export interface SessionGlance {
  /** Its agent declared the keys that answer its permission prompt. */
  approval: boolean;
  /**
   * What its screen asks that a card can answer now: a permission prompt its keys answer, with yes under the cursor or
   * with no, a folder's trust or the menu of the question its hook told of (arrows to the option, then Enter, whatever
   * the agent), or nothing.
   */
  prompt: "allow" | "deny" | "trust" | "choice" | null;
  /** The last lines its pane shows that say something; null without a pane here. */
  tail: string[] | null;
}

/** What answering a session's permission prompt came to: answered, nothing pressed for a screen that asks no such thing, or failed. */
export type AnswerResult = "answered" | "notPrompt" | "failed";


/** What the assistant panel can do with a terminal session besides read its conversation. */
export interface SessionPanelView {
  /** The pane it runs in; null outside Tomrade's terminals. */
  pane: string | null;
  /** Whether this machine's terminal backend types into that pane, or why not. */
  input: "ok" | "ended" | "noPane" | "noBackend" | "unsupported";
  /** Its agent said how its permission prompt is answered from the keyboard. */
  approval: boolean;
}

/**
 * Keys as an agent declares them, as the sends that press them in that order: characters are typed as text and
 * named keys pressed after it, so a character that follows a key starts a send of its own.
 */
export function inputsOf(keys: string[]): TerminalInput[] {
  const sends: TerminalInput[] = [];
  for (const key of keys) {
    const last = sends.at(-1);
    if ([...key].length === 1) {
      if (last && !last.keys?.length) last.text = (last.text ?? "") + key;
      else sends.push({ text: key });
    } else if (last) (last.keys ??= []).push(key);
    else sends.push({ keys: [key] });
  }
  return sends;
}

/**
 * The assistant panel's side of a terminal session: reading the pane's screen, typing into it and answering its
 * agent's permission prompt — all through the backend's pane surface, which takes the pane from nobody (a control
 * session would, TOM-412) and works before an agent is detected in it. Nothing here starts a process.
 */
export class SessionPanel {
  /**
   * Each session's last read of its pane. A prompt seen is kept until the session's next event, and one not seen is
   * looked for again at most every GLANCE_RECHECK_MS; the lines alone are read again on an event at most every
   * TAIL_MIN_MS, and without one once TAIL_STALE_MS old.
   */
  private readonly seen = new Map<string, { event: number | null; at: number; asks: boolean; prompt: SessionGlance["prompt"]; tail: string[] }>();

  constructor(
    private readonly ctx: Context,
    private readonly store: CodeLinkStore
  ) {}

  private terminals() {
    return this.ctx.get("terminals");
  }

  private approvalOf(agent: string): EngineApproval | null {
    return this.ctx.get("agent")?.engineOf(agent)?.local?.approval ?? null;
  }

  private live(projectId: string, sessionId: string): SessionView | null {
    const s = this.store.session(projectId, sessionId);
    return s && s.state !== "ended" && s.state !== "lost" ? s : null;
  }

  view(projectId: string, sessionId: string): SessionPanelView {
    const s = this.store.session(projectId, sessionId);
    const terminals = this.terminals();
    const live = !!this.live(projectId, sessionId);
    const input = !s || !live ? "ended" : !s.herdrPane ? "noPane" : !terminals ? "noBackend" : !terminals.sendInput ? "unsupported" : "ok";
    return { pane: s?.herdrPane ?? null, input, approval: !!s && !!this.approvalOf(s.agent) };
  }

  /** Text into the session's pane, with Enter, as typed at its keyboard. False when it could not go. */
  async say(projectId: string, sessionId: string, text: string): Promise<boolean> {
    const s = this.live(projectId, sessionId);
    const terminals = this.terminals();
    if (!s?.herdrPane || !terminals?.sendInput || !text) return false;
    return terminals.sendInput(s.herdrPane, { text, keys: ["enter"] });
  }

  /** Whether the session runs an agent whose input box can be read, in a pane that can be typed into. */
  hasInputBox(session: SessionView): boolean {
    const terminals = this.terminals();
    return !!session.herdrPane && session.agent === BOXED_AGENT && !!terminals?.sendInput && !!terminals.readStyled;
  }

  /** What is typed and not sent in the session's input box, "" when nothing is; null when its pane shows no such box, or runs another agent or conversation. */
  async inputBox(projectId: string, sessionId: string): Promise<string | null> {
    const s = this.live(projectId, sessionId);
    const terminals = this.terminals();
    if (!s?.herdrPane || !this.hasInputBox(s)) return null;
    const pane = (await terminals!.panes().catch(() => []))?.find((p) => p.paneId === s.herdrPane);
    if (pane?.agent !== BOXED_IN_PANE || (pane.agentSession && s.externalId && pane.agentSession !== s.externalId)) return null;
    const screen = await terminals!.readStyled!(s.herdrPane, BOX_LINES).catch(() => null);
    return screen ? inputBoxOnScreen(screen) : null;
  }

  /** Text pasted into the session's pane, without Enter. False when it is not known to have gone. */
  async paste(projectId: string, sessionId: string, text: string): Promise<boolean> {
    return this.input(projectId, sessionId, { text, paste: true });
  }

  /** Enter pressed in the session's pane. False when it is not known to have gone. */
  async enter(projectId: string, sessionId: string): Promise<boolean> {
    return this.input(projectId, sessionId, { keys: ["enter"] });
  }

  private async input(projectId: string, sessionId: string, input: TerminalInput): Promise<boolean> {
    const s = this.live(projectId, sessionId);
    const terminals = this.terminals();
    return s?.herdrPane && terminals?.sendInput ? terminals.sendInput(s.herdrPane, input).catch(() => false) : false;
  }

  /** Files dropped on the session, as on its cell: their paths pasted into the pane, without Enter. False when they could not go. */
  async drop(projectId: string, sessionId: string, paths: string[]): Promise<boolean> {
    const s = this.live(projectId, sessionId);
    const terminals = this.terminals();
    if (!s?.herdrPane || !terminals?.sendInput) return false;
    const text = droppedText(await readableDrops(paths, dropsFolder()));
    return text ? terminals.sendInput(s.herdrPane, { text, paste: true }) : false;
  }

  /** Esc pressed in the session's pane, as at its keyboard: what closes the agent's own menus and panels. False when it could not go. */
  async escape(projectId: string, sessionId: string): Promise<boolean> {
    const s = this.live(projectId, sessionId);
    const terminals = this.terminals();
    if (!s?.herdrPane || !terminals?.sendInput) return false;
    return terminals.sendInput(s.herdrPane, { keys: ["esc"] });
  }

  /**
   * The agent's declared keys for its permission prompt, pressed in the session's pane — only while its screen shows such
   * a prompt, and Allow only with yes under the cursor: the keys answer whatever is on the screen.
   */
  async answer(projectId: string, sessionId: string, which: "allow" | "deny"): Promise<AnswerResult> {
    const s = this.live(projectId, sessionId);
    const terminals = this.terminals();
    const keys = s ? this.approvalOf(s.agent)?.[which] : undefined;
    if (!s?.herdrPane || !terminals?.sendInput || !keys?.length) return "failed";
    const prompt = promptOnScreen((await terminals.readTail(s.herdrPane, PROMPT_LINES).catch(() => null)) ?? "");
    if (!prompt || (which === "allow" && !prompt.allows)) return "notPrompt";
    for (const input of inputsOf(keys)) if (!(await terminals.sendInput(s.herdrPane, input))) return "failed";
    return "answered";
  }

  /**
   * A folder's trust on the session's pane answered: the cursor moved to the option that trusts it (the narrowest the
   * agent offers) or the one that leaves, and Enter pressed only once the screen shows the cursor there — Enter alone
   * may well be "No, exit".
   */
  async trust(projectId: string, sessionId: string, which: "trust" | "exit"): Promise<AnswerResult> {
    return this.pick(projectId, sessionId, trustOnScreen, (prompt) => prompt[which]);
  }

  /**
   * A question's choice picked on the session's pane: only one its hook told of, on a menu the screen shows with those
   * choices; the cursor moved to it and Enter pressed once the screen shows it there.
   */
  async choose(projectId: string, sessionId: string, choice: string): Promise<AnswerResult> {
    const s = this.live(projectId, sessionId);
    const choices = s?.state === "waiting" && s.ask?.kind === "question" ? s.ask.options : undefined;
    if (!choices?.includes(choice)) return "notPrompt";
    return this.pick(projectId, sessionId, (screen) => choiceOnScreen(screen, choices), () => choices.indexOf(choice));
  }

  /** A menu on the session's pane read by `menu`: the cursor moved to the option `targetOf` names, then Enter — only once the screen shows it there. */
  private async pick<P extends { options: string[]; selected: number }>(projectId: string, sessionId: string, menu: (screen: string) => P | null, targetOf: (prompt: P) => number): Promise<AnswerResult> {
    const s = this.live(projectId, sessionId);
    const terminals = this.terminals();
    if (!s?.herdrPane || !terminals?.sendInput) return "failed";
    const pane = s.herdrPane;
    const read = async () => menu((await terminals.readTail(pane, PROMPT_LINES).catch(() => null)) ?? "");
    const prompt = await read();
    if (!prompt) return "notPrompt";
    const target = targetOf(prompt);
    const arrows = arrowsTo(prompt, target);
    if (arrows.length && !(await terminals.sendInput(pane, { keys: arrows }))) return "failed";
    for (let look = 0; ; look++) {
      const now = arrows.length ? await read() : prompt;
      if (now && now.selected === target && now.options[target] === prompt.options[target]) break;
      if (look >= CURSOR_LOOKS) return "failed";
      await new Promise((resolve) => setTimeout(resolve, CURSOR_LOOK_MS));
    }
    return (await terminals.sendInput(pane, { keys: ["enter"] })) ? "answered" : "failed";
  }

  /**
   * What the session lists show of these live sessions' panes, asked only while a list shows them: the last lines, and
   * for one waiting on a permission its agent declared the keys for, the prompt on its screen. One read of the pane
   * serves both; nothing attaches to it, and a session with no pane here is never read.
   */
  async glance(sessions: SessionView[], now = Date.now()): Promise<Map<string, SessionGlance>> {
    const terminals = this.terminals();
    const out = new Map<string, SessionGlance>();
    await Promise.all(
      sessions.map(async (s) => {
        const approval = !!this.approvalOf(s.agent);
        if (!terminals || !s.herdrPane || s.state === "ended" || s.state === "lost") {
          this.seen.delete(s.id);
          out.set(s.id, { approval, prompt: null, tail: null });
          return;
        }
        // a permission its agent declared keys for, or one only the screen told of, which a folder's trust is; a question with choices
        const choices = s.state === "waiting" && s.ask?.kind === "question" ? (s.ask.options ?? null) : null;
        const asks = (s.state === "waiting" && s.ask?.kind === "permission" && (approval || !s.ask.tool)) || !!choices;
        const known = this.seen.get(s.id);
        const sameEvent = known?.event === s.lastEventAt;
        const reuse = !!known && (asks ? known.asks && sameEvent && (!!known.prompt || now - known.at < GLANCE_RECHECK_MS) : now - known.at < (sameEvent ? TAIL_STALE_MS : TAIL_MIN_MS));
        if (known && reuse) return void out.set(s.id, { approval, prompt: asks ? known.prompt : null, tail: known.tail });
        const screen = (await terminals.readTail(s.herdrPane, asks ? PROMPT_LINES : TAIL_ROWS).catch(() => null)) ?? "";
        const seen = asks && approval && !choices ? promptOnScreen(screen) : null;
        const prompt = choices ? (choiceOnScreen(screen, choices) ? "choice" : null) : asks && trustOnScreen(screen) ? "trust" : seen ? (seen.allows ? "allow" : "deny") : null;
        const tail = tailLines(screen, TAIL_SHOWN).map((line) => line.slice(0, TAIL_LINE_MAX));
        this.seen.set(s.id, { event: s.lastEventAt, at: now, asks, prompt, tail });
        out.set(s.id, { approval, prompt, tail });
      })
    );
    return out;
  }

  /** The last lines on the session's pane; null without a pane, or when it is gone. */
  async tail(projectId: string, sessionId: string, lines: number): Promise<string | null> {
    const s = this.store.session(projectId, sessionId);
    const terminals = this.terminals();
    if (!s?.herdrPane || !terminals) return null;
    return terminals.readTail(s.herdrPane, Math.min(TAIL_MAX, Math.max(1, Math.round(lines) || 1)));
  }
}
