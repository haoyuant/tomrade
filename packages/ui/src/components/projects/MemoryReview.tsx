import type { ReactNode } from "react";
import { commonRun } from "@tomradex/domain";
import type { WaitingView } from "@tomradex/memory";
import { Spacer } from "~/components/ui/atoms";
import { reportAction } from "~/lib/analytics";
import { authorLabel, timeAgo } from "~/lib/domain";
import { useI18n, type MessageKey } from "~/lib/i18n";
import { useMemoryRecorded, useMemoryWaiting, useSettleMemory, useTakeBackMemory } from "~/lib/memory";
import { errorSpec, useToast } from "~/lib/toast";

/** The two ways on differ by why it waits; what came by a stranger, or takes something out, is answered like any other proposal. */
const answers = (why: WaitingView["why"]) => (why === "held" || why === "removes" ? "ask" : why);

/** A note as a person reads it: its header is for programs, and its title stands above it already. One made by another way may say anything there. */
function readable(item: WaitingView, text: string) {
  if (item.kind !== "decision" || item.why === "outside" || item.why === "contested") return text.trim();
  const body = text.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  return body.startsWith(`# ${item.title}\n`) ? body.slice(item.title.length + 3).trim() : body;
}

/** Past this many pairs of lines nobody reads the difference, and working it out would hold the window up. */
const COMPARED_MAX = 1_000_000;

/** A list of rules against the one that holds: what comes in, what goes, each at its place, and the rest as it is. */
export function RulesChange({ text, now }: { text: string; now: string }) {
  const { t } = useI18n();
  const [next, held] = [text.trim().split("\n"), now.trim().split("\n")];
  if (next.length * held.length > COMPARED_MAX) {
    return (
      <>
        <p className="meta-txt dense">{t("memory.notCompared")}</p>
        <pre className="memory-text">{text}</pre>
        <details open>
          <summary className="meta-txt">{t("memory.now")}</summary>
          <pre className="memory-text">{now}</pre>
        </details>
      </>
    );
  }
  const lines: ReactNode[] = [];
  let at = 0;
  const gone = (to: number) => {
    for (; at < to; at++) if (held[at]) lines.push(<del key={`-${at}`} aria-label={t("memory.lineGone", { line: held[at]! })}>{held[at]}</del>);
  };
  const kept = new Map(commonRun(held, next).map(([i, j]) => [j, i]));
  next.forEach((line, j) => {
    const i = kept.get(j);
    if (i === undefined) return lines.push(line ? <ins key={j} aria-label={t("memory.lineNew", { line })}>{line}</ins> : <span key={j} />);
    gone(i);
    at = i + 1;
    lines.push(<span key={j}>{line}</span>);
  });
  gone(held.length);
  return <div className="memory-text">{lines}</div>;
}

export type WaitsOn = "rules" | "brief" | "lessons";

/** Lessons and the brief are looked at on pages of their own, and all else beside the rules. */
export const waitsFor = (of: WaitsOn) => (item: WaitingView) => (item.kind === "lesson" ? "lessons" : item.kind === "fact" ? "brief" : "rules") === of;

/** Of a whole text, what would change in it says more than the text. */
const compared = (item: WaitingView) => item.text !== null && item.now !== null && (item.kind === "rule" || item.kind === "fact");

/** What of the project's memory is not in force before the person says so. Nothing is shown when nothing waits. */
export function MemoryWaiting({ projectId, of }: { projectId: string; of: WaitsOn }) {
  const { t } = useI18n();
  const toast = useToast();
  const waiting = useMemoryWaiting(projectId);
  const settle = useSettleMemory(projectId);
  const items = waiting.data?.filter(waitsFor(of)) ?? [];
  if (!items.length) return null;
  const answer = ({ id, rev }: WaitingView, yes: boolean) =>
    settle.mutate({ id, yes, rev }, { onSuccess: () => reportAction("project.settings", yes ? "memory_accept" : "memory_discard"), onError: (err) => toast(errorSpec(err)) });
  return (
    <section className="stack-3" data-testid="memory-waiting">
      <h4 className="memory-title">{t("memory.waitingTitle")}</h4>
      <ul className="memory-list">
        {items.map((item) => (
          <li key={item.id} className="memory-item" data-why={item.why}>
            <p className="meta-txt dense">{t(`memory.why_${item.why}` as MessageKey, { file: item.file ?? "" })}</p>
            {item.kind !== "rule" && (
              <p className="dense">
                {item.title}
                {item.areas.length > 0 && <span className="meta-txt"> {item.areas.join(", ")}</span>}
              </p>
            )}
            {item.supersedes && <p className="meta-txt dense">{t("memory.replaces", { decision: [item.supersedes.id, item.supersedes.title].filter(Boolean).join(" ") })}</p>}
            {item.text === null ? (
              <p className="dense">{t("memory.fileGone")}</p>
            ) : compared(item) ? (
              <RulesChange text={item.text} now={item.now!} />
            ) : (
              <pre className="memory-text">{readable(item, item.text)}</pre>
            )}
            {item.until && <p className="meta-txt dense">{t("lessons.until", { key: item.until })}</p>}
            {item.said && <p className="meta-txt dense">{t("memory.said", { said: item.said })}</p>}
            {item.now && item.now !== item.text && !compared(item) && (
              <details>
                <summary className="meta-txt">{t("memory.now")}</summary>
                <pre className="memory-text">{readable(item, item.now)}</pre>
              </details>
            )}
            <div className="row memory-actions">
              <span className="meta-txt">{[item.by && authorLabel(item.by), timeAgo(item.at)].filter(Boolean).join(" · ")}</span>
              <Spacer />
              <button type="button" className="btn btn-ghost" disabled={settle.isPending} onClick={() => answer(item, false)}>
                {t(`memory.no_${answers(item.why)}` as MessageKey)}
              </button>
              <button type="button" className="btn btn-secondary" disabled={settle.isPending} onClick={() => answer(item, true)}>
                {t(`memory.yes_${answers(item.why)}` as MessageKey)}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What agents recorded, by conversation, each taken back at once: in a terminal their word is all there is of the person's. */
export function MemoryRecorded({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const recorded = useMemoryRecorded(projectId);
  const takeBack = useTakeBackMemory(projectId);
  if (!recorded.data?.length) return null;
  const undo = (session: string) =>
    takeBack.mutate(session, {
      onSuccess: ({ kept }) => {
        reportAction("project.settings", "memory_take_back");
        toast({ body: kept.length ? t("memory.keptSome", { labels: kept.map((k) => k.label).join(", ") }) : t("memory.tookBack") });
      },
      onError: (err) => toast(errorSpec(err))
    });
  return (
    <section className="stack-3" data-testid="memory-recorded">
      <h4 className="memory-title">{t("memory.recordedTitle")}</h4>
      <ul className="memory-list">
        {recorded.data.map((session) => (
          <li key={session.session} className="memory-item">
            <ul className="memory-entries">
              {session.entries.map((entry, at) => (
                <li key={at}>
                  {entry.label}
                  {entry.said && <span className="meta-txt"> {t("memory.said", { said: entry.said })}</span>}
                </li>
              ))}
            </ul>
            <div className="row memory-actions">
              <span className="meta-txt">{[authorLabel(session.by), timeAgo(session.at)].join(" · ")}</span>
              <Spacer />
              <button type="button" className="btn btn-ghost" disabled={takeBack.isPending} onClick={() => undo(session.session)}>
                {t("memory.takeBack")}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
