import { Spacer } from "~/components/ui/atoms";
import { agoLabel } from "~/lib/domain";
import { useI18n } from "~/lib/i18n";
import { useBrief, useConfirmFact, useRestoreBrief, useSaveBrief, useShortenBrief } from "~/lib/memory";
import { errorSpec, useToast } from "~/lib/toast";
import { reportAction } from "~/lib/analytics";
import { MemoryWaiting } from "./MemoryReview";
import { MemoryText } from "./MemoryText";

/** The project brief, shown as every run reads it and edited in place, with what of it nobody has checked; it saves on its own, apart from the sheet's Save. */
export function BriefBlock({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const brief = useBrief(projectId);
  const save = useSaveBrief(projectId);
  const restore = useRestoreBrief(projectId);
  const shorten = useShortenBrief(projectId);
  const confirm = useConfirmFact(projectId);
  const max = brief.data?.max ?? 6000;
  const busy = save.isPending || restore.isPending || shorten.isPending || confirm.isPending;
  const onError = (err: unknown) => toast(errorSpec(err));
  const unchecked = brief.data?.facts.filter((fact) => fact.standing !== "confirmed") ?? [];
  return (
    <div className="project-settings-section stack-3">
      <MemoryWaiting projectId={projectId} of="brief" />
      <MemoryText
        name="brief"
        rows={12}
        saved={brief.data?.body ?? ""}
        max={max}
        saving={save.isPending}
        words={{ label: t("projectBrief.label"), placeholder: t("projectBrief.placeholder"), count: (n) => t("projectBrief.count", { n, max }), revert: t("projectBrief.revert"), save: t("projectBrief.save") }}
        onSave={(body, seen, done) =>
          save.mutate({ body, seen }, {
            onSuccess: (now) => {
              // With more in it than was sent, somebody else's part came in: the person is to see it before they save again.
              done(now.body === body.trim() ? now.body : body);
              reportAction("project.settings", "brief_save");
              toast({ body: t("projectBrief.saved") });
            },
            onError
          })
        }
      >
        {(dirty) => (
          <>
            <div className="row" style={{ gap: "var(--space-2)" }}>
              <p className="meta-txt dense" data-testid="project-brief-updated" style={{ margin: 0 }}>{brief.data?.updatedAt ? t("projectBrief.updated", { when: agoLabel(brief.data.updatedAt) }) : t("projectBrief.never")}</p>
              <Spacer />
              <button type="button" className="btn btn-ghost" data-testid="restore-brief" disabled={busy || dirty || !brief.data?.previous} onClick={() => restore.mutate(undefined, { onSuccess: () => toast({ body: t("projectBrief.restored") }), onError })}>
                {t("projectBrief.restore")}
              </button>
              <button type="button" className="btn btn-ghost" data-testid="compact-brief" disabled={busy || dirty || !brief.data?.body} onClick={() => shorten.mutate(undefined, { onSuccess: (waits) => toast({ body: t(waits ? "projectBrief.compacted" : "projectBrief.notCompacted") }), onError })}>
                {shorten.isPending ? t("projectBrief.compacting") : t("projectBrief.compact")}
              </button>
            </div>
            {unchecked.length > 0 && (
              <section className="stack-3" data-testid="brief-unchecked">
                <h4 className="memory-title">{t("projectBrief.uncheckedTitle")}</h4>
                <p className="meta-txt dense">{t("projectBrief.uncheckedLede")}</p>
                <ul className="memory-list">
                  {unchecked.map((fact) => (
                    <li key={fact.id} className="memory-item" data-standing={fact.standing}>
                      <div className="row memory-actions">
                        <span className="dense">
                          {fact.title}
                          {fact.standing === "scan" && <span className="meta-txt"> {t("projectBrief.fromScan")}</span>}
                        </span>
                        <Spacer />
                        <button type="button" className="btn btn-ghost" aria-label={t("projectBrief.confirmOne", { title: fact.title })} disabled={busy || dirty} onClick={() => confirm.mutate({ id: fact.id, rev: fact.rev }, { onSuccess: () => reportAction("project.settings", "brief_confirm"), onError })}>
                          {t("projectBrief.confirm")}
                        </button>
                      </div>
                      {fact.text && (fact.heading || fact.text !== fact.title) && <pre className="memory-text">{fact.text}</pre>}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </MemoryText>
    </div>
  );
}
