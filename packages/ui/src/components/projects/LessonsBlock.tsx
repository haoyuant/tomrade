import { useState } from "react";
import type { Due, LessonStanding, LessonView, LookAnswer, Verdict } from "@tomradex/memory";
import { Spacer, Tag } from "~/components/ui/atoms";
import { reportAction } from "~/lib/analytics";
import { useConfirm } from "~/lib/confirm";
import { authorLabel, timeAgo } from "~/lib/domain";
import { useI18n, type MessageKey } from "~/lib/i18n";
import { useJudgeLesson, useLessons, useLookAgain } from "~/lib/memory";
import { errorSpec, useToast } from "~/lib/toast";
import { MemoryBroken } from "./MemoryBroken";
import { MemoryWaiting } from "./MemoryReview";

/** After those due for another look: what the person has not looked at first, what is out of use last. */
const ORDER: readonly LessonStanding[] = ["unconfirmed", "confirmed", "resting", "withdrawn"];
/** What may be answered to each reason, besides what may be done with any lesson; the likeliest last. */
const ANSWERS: Record<Due, readonly LookAnswer[]> = { doubted: ["keep", "amend"], closed: ["keep"], often: ["keep", "rule", "ticket"], again: ["keep"], old: ["keep"] };

/** The lessons agents left in this project: the person reads one, then confirms or withdraws it. */
export function LessonsBlock({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const ask = useConfirm();
  const lessons = useLessons(projectId);
  const judge = useJudgeLesson(projectId);
  const look = useLookAgain(projectId);
  const [open, setOpen] = useState<string | null>(null);
  const view = lessons.data;
  if (lessons.error) return <p className="meta-txt" role="alert">{errorSpec(lessons.error).body}</p>;
  if (!view) return null;
  const listed = view.lessons.filter((lesson) => ORDER.includes(lesson.standing));
  const rows = [...listed.filter((lesson) => lesson.due), ...ORDER.flatMap((standing) => listed.filter((lesson) => !lesson.due && lesson.standing === standing))];
  const busy = judge.isPending || look.isPending;
  const seen = ({ due, doubt }: LessonView) => ({ due, doubt: doubt?.id ?? null });
  const decide = (lesson: LessonView, verdict: Verdict) => {
    const { id, rev } = lesson;
    judge.mutate({ id, rev, verdict, seen: seen(lesson) }, {
      onSuccess: () => {
        reportAction("project.settings", `lesson_${verdict}`);
        toast({ body: t(`lessons.${verdict}Toast`) });
      },
      onError: (err) => toast(errorSpec(err))
    });
  };
  /** Where a lesson's words go further than the lesson did, the person is told so first, and what will be written. */
  const goesOut = (lesson: LessonView, said: LookAnswer): string | null => {
    const where = t(view.isPublic ? "lessons.toPublic" : "lessons.toProject");
    if (said === "rule") return `${t("lessons.ruleConfirm", { rule: lesson.rule })} ${where}`;
    if (said === "ticket") return `${t("lessons.ticketConfirm")} ${where}`;
    return null;
  };
  const answer = async (lesson: LessonView, said: LookAnswer) => {
    const body = goesOut(lesson, said);
    if (body && !(await ask({ body, yes: t(`lessons.look_${said}`), danger: false }))) return;
    look.mutate({ id: lesson.id, rev: lesson.rev, answer: said, seen: seen(lesson) }, {
      onSuccess: () => {
        reportAction("project.settings", `lesson_look_${said}`);
        toast({ body: t(`lessons.look_${said}Toast`) });
      },
      onError: (err) => toast(errorSpec(err))
    });
  };
  const button = (lesson: LessonView, verdict: Verdict, label: MessageKey, look = "btn-ghost") => (
    <button type="button" className={`btn ${look}`} data-testid={`lesson-${verdict}`} disabled={busy} onClick={() => decide(lesson, verdict)}>{t(label)}</button>
  );
  return (
    <div className="project-settings-section stack-3" data-testid="project-lessons">
      {!view.on && <p className="meta-txt dense" role="status">{t("lessons.off")}</p>}
      <MemoryWaiting projectId={projectId} of="lessons" />
      <MemoryBroken projectId={projectId} of="lessons" n={view.broken} seen={view.brokenSeen} />
      {view.unknown > 0 && <p className="meta-txt dense" role="status">{t("lessons.unknown", { n: view.unknown })}</p>}
      {view.used > view.max && <p className="meta-txt dense" role="status">{t("lessons.full", { n: view.used, max: view.max })}</p>}
      {view.lessons.length === 0 && <p className="meta-txt">{t("lessons.empty")}</p>}
      {rows.length > 0 && <ul className="role-list">
        {rows.map((lesson) => (
          <li key={lesson.id} className={`role-list__item${open === lesson.id ? " is-open" : ""}`}>
            <button type="button" className="role-list__head" data-testid="lesson-row" data-standing={lesson.standing} data-due={lesson.due ?? undefined} aria-expanded={open === lesson.id} onClick={() => setOpen(open === lesson.id ? null : lesson.id)}>
              <span className="role-list__title">{lesson.title}</span>
              {lesson.due && <Tag tone="strong">{t("lessons.lookAgain")}</Tag>}
              <Tag tone="faint">{t(lesson.idle ? "lessons.idle" : `lessons.${lesson.standing}` as MessageKey)}</Tag>
            </button>
            {open === lesson.id && (
              <div className="role-editor stack-3" data-testid="lesson-detail">
                {lesson.due && (
                  <div className="stack-2" role="group" aria-label={t("lessons.lookAgain")} data-testid="lesson-due">
                    <p className="meta-txt dense">{t(`lessons.due_${lesson.due}`, { n: lesson.hits, key: lesson.until ?? "" })}</p>
                    {lesson.due === "doubted" && lesson.doubt && (
                      <div className="stack-2" data-testid="lesson-doubt">
                        <span className="meta-txt">{t("lessons.doubtBy", { who: authorLabel(lesson.doubt.by), when: timeAgo(lesson.doubt.at) })}</span>
                        <strong>{lesson.doubt.title}</strong>
                        {lesson.doubt.when && <span className="meta-txt">{t("lessons.when", { when: lesson.doubt.when })}</span>}
                        <pre className="memory-text">{lesson.doubt.body}</pre>
                      </div>
                    )}
                    <div className="row memory-actions">
                      <Spacer />
                      {ANSWERS[lesson.due].map((said) => (
                        <button key={said} type="button" className="btn btn-ghost" data-testid={`lesson-look-${said}`} disabled={busy} onClick={() => void answer(lesson, said)}>{t(said === "keep" && lesson.due === "again" ? "lessons.look_leave" : `lessons.look_${said}`)}</button>
                      ))}
                    </div>
                    <hr className="rule" />
                  </div>
                )}
                {lesson.standing === "unconfirmed" && <p className="meta-txt dense">{t(lesson.idle ? "lessons.idleHint" : "lessons.unconfirmedHint")}</p>}
                {lesson.standing === "resting" && <p className="meta-txt dense">{t("lessons.restingHint")}</p>}
                {lesson.when && <p className="meta-txt">{t("lessons.when", { when: lesson.when })}</p>}
                <pre className="memory-text">{lesson.body}</pre>
                <div className="row memory-actions">
                  <span className="meta-txt">
                    {[t(lesson.from === "person" ? "lessons.fromPerson" : "lessons.fromAgent"), lesson.ticket && t("lessons.onTicket", { key: lesson.ticket }), timeAgo(lesson.at), lesson.reads > 0 && (lesson.reads === 1 ? t("lessons.readsOne") : t("lessons.reads", { n: lesson.reads })), lesson.hits > 1 && t("lessons.hits", { n: lesson.hits }), lesson.until && t("lessons.until", { key: lesson.until })].filter(Boolean).join(" · ")}
                  </span>
                  <Spacer />
                  {lesson.standing !== "withdrawn" && button(lesson, "withdraw", "lessons.withdraw")}
                  {(lesson.standing === "confirmed" || lesson.standing === "unconfirmed") && button(lesson, "rest", "lessons.rest")}
                  {lesson.standing !== "confirmed" && button(lesson, "confirm", lesson.standing === "withdrawn" || lesson.standing === "resting" ? "lessons.restore" : "lessons.confirm", "btn-primary")}
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>}
      <p className="meta-txt dense">{t("lessons.here")}</p>
    </div>
  );
}
