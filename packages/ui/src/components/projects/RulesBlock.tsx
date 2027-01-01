import { useI18n } from "~/lib/i18n";
import { useRules, useSaveRules } from "~/lib/memory";
import { errorSpec, useToast } from "~/lib/toast";
import { reportAction } from "~/lib/analytics";
import { MemoryBroken } from "./MemoryBroken";
import { MemoryRecorded, MemoryWaiting } from "./MemoryReview";
import { MemoryText } from "./MemoryText";

/** The project's rules, edited in place, with what of its memory waits for the person; it saves on its own, apart from the sheet's Save. */
export function RulesBlock({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const rules = useRules(projectId);
  const save = useSaveRules(projectId);
  const max = rules.data?.max ?? 0;
  return (
    <div className="project-settings-section stack-3">
      <MemoryWaiting projectId={projectId} of="rules" />
      <MemoryText
        name="rules"
        rows={10}
        saved={rules.data?.body ?? ""}
        max={max}
        saving={save.isPending}
        words={{ label: t("projectRules.label"), placeholder: t("projectRules.placeholder"), count: (n) => t("projectRules.count", { n, max }), revert: t("projectRules.revert"), save: t("projectRules.save") }}
        onSave={(body, seen, done) =>
          save.mutate({ body, seen }, {
            onSuccess: (now) => {
              done(now.body);
              reportAction("project.settings", "rules_save");
              toast({ body: t("projectRules.saved") });
            },
            onError: (err) => toast(errorSpec(err))
          })
        }
      />
      {rules.error && <p className="meta-txt dense" role="alert" data-testid="rules-unread">{errorSpec(rules.error).body}</p>}
      {rules.data?.unread && <p className="meta-txt dense" role="alert">{t("memory.unread")}</p>}
      {rules.data && <MemoryBroken projectId={projectId} of="rules" n={rules.data.broken} seen={rules.data.brokenSeen} />}
      {!!rules.data?.unknown && <p className="meta-txt dense" role="status">{t("memory.unknown", { n: rules.data.unknown })}</p>}
      {!!rules.data?.secrets.length && <p className="meta-txt dense" role="alert">{t("memory.secrets", { titles: rules.data.secrets.join("; ") })}</p>}
      {rules.data?.file && <p className="meta-txt dense">{t("projectRules.where", { file: rules.data.file })}</p>}
      <p className="meta-txt dense">{t("projectRules.proposeNote")}</p>
      <MemoryRecorded projectId={projectId} />
    </div>
  );
}
