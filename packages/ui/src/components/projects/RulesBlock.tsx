import { useState } from "react";
import { Spacer } from "~/components/ui/atoms";
import { useI18n } from "~/lib/i18n";
import { useRules, useSaveRules } from "~/lib/memory";
import { errorSpec, useToast } from "~/lib/toast";
import { reportAction } from "~/lib/analytics";
import { MemoryRecorded, MemoryWaiting } from "./MemoryReview";

/** The project's rules, edited in place, with what of its memory waits for the person; it saves on its own, apart from the sheet's Save. */
export function RulesBlock({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const rules = useRules(projectId);
  const save = useSaveRules(projectId);
  const saved = rules.data?.body ?? "";
  const max = rules.data?.max ?? 0;
  // `seen` is what the person began to change, whatever comes in while they write.
  const [draft, setDraft] = useState<{ body: string; seen: string } | null>(null);
  const body = draft?.body ?? saved;
  const dirty = draft !== null && draft.body.trim() !== saved;
  const submit = () =>
    draft &&
    save.mutate(draft, {
      onSuccess: () => {
        setDraft(null);
        reportAction("project.settings", "rules_save");
        toast({ body: t("projectRules.saved") });
      },
      onError: (err) => toast(errorSpec(err))
    });
  return (
    <div className="project-settings-section stack-3">
      <MemoryWaiting projectId={projectId} />
      <textarea
        className="textarea rules-input"
        data-testid="project-rules"
        aria-label={t("projectRules.label")}
        rows={10}
        maxLength={max || undefined}
        placeholder={t("projectRules.placeholder")}
        value={body}
        onChange={(e) => setDraft({ body: e.target.value, seen: draft?.seen ?? saved })}
      />
      <div className="row" style={{ gap: "var(--space-2)" }}>
        <span className="meta-txt num">{t("projectRules.count", { n: body.length, max })}</span>
        <Spacer />
        <button type="button" className="btn btn-ghost" disabled={!dirty || save.isPending} onClick={() => setDraft(null)}>
          {t("projectRules.revert")}
        </button>
        <button type="button" className="btn btn-primary" data-testid="save-rules" disabled={!dirty || save.isPending} onClick={submit}>
          {t("projectRules.save")}
        </button>
      </div>
      {rules.error && <p className="meta-txt dense" role="alert" data-testid="rules-unread">{errorSpec(rules.error).body}</p>}
      {rules.data?.unread && <p className="meta-txt dense" role="alert">{t("memory.unread")}</p>}
      {!!rules.data?.secrets.length && <p className="meta-txt dense" role="alert">{t("memory.secrets", { titles: rules.data.secrets.join("; ") })}</p>}
      {rules.data?.file && <p className="meta-txt dense">{t("projectRules.where", { file: rules.data.file })}</p>}
      <p className="meta-txt dense">{t("projectRules.proposeNote")}</p>
      <MemoryRecorded projectId={projectId} />
    </div>
  );
}
