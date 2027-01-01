import { useState } from "react";
import type { LessonStanding, LessonView, Verdict } from "@tomradex/memory";
import { Spacer, Tag } from "~/components/ui/atoms";
import { reportAction } from "~/lib/analytics";
import { timeAgo } from "~/lib/domain";
import { useI18n, type MessageKey } from "~/lib/i18n";
import { useJudgeLesson, useLessons } from "~/lib/memory";
import { errorSpec, useToast } from "~/lib/toast";
import { MemoryBroken } from "./MemoryBroken";
import { MemoryWaiting } from "./MemoryReview";

/** What the person has not looked at first, what is out of use last. */
const ORDER: readonly LessonStanding[] = ["unconfirmed", "confirmed", "withdrawn"];

/** The lessons agents left in this project: the person reads one, then confirms or withdraws it. */
export function LessonsBlock({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const lessons = useLessons(projectId);
  const judge = useJudgeLesson(projectId);
  const [open, setOpen] = useState<string | null>(null);
  const view = lessons.data;
  if (lessons.error) return <p className="meta-txt" role="alert">{errorSpec(lessons.error).body}</p>;
  if (!view) return null;
  const rows = ORDER.flatMap((standing) => view.lessons.filter((lesson) => lesson.standing === standing));
  const decide = ({ id, rev }: LessonView, verdict: Verdict) =>
    judge.mutate({ id, rev, verdict }, {
      onSuccess: () => {
        reportAction("project.settings", `lesson_${verdict}`);
        toast({ body: t(`lessons.${verdict}Toast`) });
      },
      onError: (err) => toast(errorSpec(err))
    });
  const button = (lesson: LessonView, verdict: Verdict, label: MessageKey, look = "btn-ghost") => (
    <button type="button" className={`btn ${look}`} data-testid={`lesson-${verdict}`} disabled={judge.isPending} onClick={() => decide(lesson, verdict)}>{t(label)}</button>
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
            <button type="button" className="role-list__head" data-testid="lesson-row" data-standing={lesson.standing} aria-expanded={open === lesson.id} onClick={() => setOpen(open === lesson.id ? null : lesson.id)}>
              <span className="role-list__title">{lesson.title}</span>
              <Tag tone="faint">{t(`lessons.${lesson.standing}` as MessageKey)}</Tag>
            </button>
            {open === lesson.id && (
              <div className="role-editor stack-3" data-testid="lesson-detail">
                {lesson.standing === "unconfirmed" && <p className="meta-txt dense">{t("lessons.unconfirmedHint")}</p>}
                {lesson.when && <p className="meta-txt">{t("lessons.when", { when: lesson.when })}</p>}
                <pre className="memory-text">{lesson.body}</pre>
                <div className="row memory-actions">
                  <span className="meta-txt">
                    {[t(lesson.from === "person" ? "lessons.fromPerson" : "lessons.fromAgent"), lesson.ticket && t("lessons.onTicket", { key: lesson.ticket }), timeAgo(lesson.at), lesson.reads > 0 && (lesson.reads === 1 ? t("lessons.readsOne") : t("lessons.reads", { n: lesson.reads }))].filter(Boolean).join(" · ")}
                  </span>
                  <Spacer />
                  {lesson.standing !== "withdrawn" && button(lesson, "withdraw", "lessons.withdraw")}
                  {lesson.standing !== "confirmed" && button(lesson, "confirm", lesson.standing === "withdrawn" ? "lessons.restore" : "lessons.confirm", "btn-primary")}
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
