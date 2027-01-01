import { useState } from "react";
import { Spacer } from "~/components/ui/atoms";
import { useI18n } from "~/lib/i18n";
import { useConfirm } from "~/lib/confirm";
import { useDropBroken, useRules, useSaveRules } from "~/lib/memory";
import { errorSpec, useToast } from "~/lib/toast";
import { reportAction } from "~/lib/analytics";
import { MemoryRecorded, MemoryWaiting, RulesChange } from "./MemoryReview";

/** The project's rules, edited in place, with what of its memory waits for the person; it saves on its own, apart from the sheet's Save. */
export function RulesBlock({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const rules = useRules(projectId);
  const save = useSaveRules(projectId);
  const drop = useDropBroken(projectId);
  const confirm = useConfirm();
  const saved = rules.data?.body ?? "";
  const max = rules.data?.max ?? 0;
  // `seen` is what the person began to change, whatever comes in while they write.
  const [draft, setDraft] = useState<{ body: string; seen: string } | null>(null);
  const body = draft?.body ?? saved;
  const dirty = draft !== null && draft.body.trim() !== saved;
  // Somebody else's rules since then are not gone over unseen.
  const moved = draft !== null && dirty && saved !== draft.seen;
  const submit = (seen: string) =>
    draft &&
    save.mutate({ body: draft.body, seen }, {
      onSuccess: ({ body: now }) => {
        // What was typed while it saved goes on from what was saved.
        setDraft((later) => (later && later.body !== draft.body ? { body: later.body, seen: now } : null));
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
        onChange={(e) => setDraft(e.target.value === (draft?.seen ?? saved) ? null : { body: e.target.value, seen: draft?.seen ?? saved })}
      />
      {moved && (
        <div className="stack-3" role="alert" data-testid="rules-moved">
          <p className="meta-txt dense">{t("memory.draftMoved")}</p>
          <RulesChange text={body} now={saved} />
          <div className="row memory-actions">
            <Spacer />
            <button type="button" className="btn btn-ghost" disabled={save.isPending} onClick={() => setDraft(null)}>
              {t("memory.dropDraft")}
            </button>
            <button type="button" className="btn btn-secondary" disabled={save.isPending} onClick={() => submit(saved)}>
              {t("memory.saveOver")}
            </button>
          </div>
        </div>
      )}
      <div className="row" style={{ gap: "var(--space-2)" }}>
        <span className="meta-txt num">{t("projectRules.count", { n: body.length, max })}</span>
        <Spacer />
        <button type="button" className="btn btn-ghost" disabled={!dirty || save.isPending} onClick={() => setDraft(null)}>
          {t("projectRules.revert")}
        </button>
        <button type="button" className="btn btn-primary" data-testid="save-rules" disabled={!dirty || moved || save.isPending} onClick={() => draft && submit(draft.seen)}>
          {t("projectRules.save")}
        </button>
      </div>
      {rules.error && <p className="meta-txt dense" role="alert" data-testid="rules-unread">{errorSpec(rules.error).body}</p>}
      {rules.data?.unread && <p className="meta-txt dense" role="alert">{t("memory.unread")}</p>}
      {!!rules.data?.broken && (
        <div className="row memory-actions" role="alert">
          <p className="meta-txt dense">{t("memory.broken", { n: rules.data.broken })}</p>
          <Spacer />
          <button
            type="button"
            className="btn btn-ghost"
            data-testid="drop-broken"
            disabled={drop.isPending}
            onClick={async () => {
              const seen = rules.data!.brokenSeen;
              if (await confirm({ body: t("memory.dropBrokenConfirm"), yes: t("common.remove") })) drop.mutate(seen, { onError: (err) => toast(errorSpec(err)) });
            }}
          >
            {t("common.remove")}
          </button>
        </div>
      )}
      {!!rules.data?.secrets.length && <p className="meta-txt dense" role="alert">{t("memory.secrets", { titles: rules.data.secrets.join("; ") })}</p>}
      {rules.data?.file && <p className="meta-txt dense">{t("projectRules.where", { file: rules.data.file })}</p>}
      <p className="meta-txt dense">{t("projectRules.proposeNote")}</p>
      <MemoryRecorded projectId={projectId} />
    </div>
  );
}
