import { useState, type ReactNode } from "react";
import { Spacer } from "~/components/ui/atoms";
import { useI18n } from "~/lib/i18n";
import { RulesChange } from "./MemoryReview";

interface Words {
  label: string;
  placeholder: string;
  count: (n: number) => string;
  revert: string;
  save: string;
}

/** A text of the project's memory, edited in place. What somebody else changed since the person began is shown to them, never gone over unseen. */
export function MemoryText({ name, rows, saved, max, saving, words, onSave, children }: {
  name: "rules" | "brief";
  rows: number;
  saved: string;
  max: number;
  saving: boolean;
  words: Words;
  /** `seen` is the text the draft began from; `done` takes the one that what is typed by now goes on from. */
  onSave: (body: string, seen: string, done: (seen: string) => void) => void;
  /** What stands below the editor; `dirty` while there is a draft that was not saved. */
  children?: (dirty: boolean) => ReactNode;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<{ body: string; seen: string } | null>(null);
  const body = draft?.body ?? saved;
  const dirty = draft !== null && draft.body.trim() !== saved;
  const moved = draft !== null && dirty && saved !== draft.seen;
  const submit = (seen: string) =>
    draft &&
    // What was typed while it saved goes on from what was saved.
    onSave(draft.body, seen, (from) => setDraft((later) => (later && later.body !== draft.body ? { body: later.body, seen: from } : null)));
  return (
    <>
      <textarea
        className="textarea rules-input"
        data-testid={`project-${name}`}
        aria-label={words.label}
        rows={rows}
        maxLength={max || undefined}
        placeholder={words.placeholder}
        value={body}
        onChange={(e) => setDraft(e.target.value === (draft?.seen ?? saved) ? null : { body: e.target.value, seen: draft?.seen ?? saved })}
      />
      {moved && (
        <div className="stack-3" role="alert" data-testid={`${name}-moved`}>
          <p className="meta-txt dense">{t("memory.draftMoved")}</p>
          <RulesChange text={body} now={saved} />
          <div className="row memory-actions">
            <Spacer />
            <button type="button" className="btn btn-ghost" disabled={saving} onClick={() => setDraft(null)}>
              {t("memory.dropDraft")}
            </button>
            <button type="button" className="btn btn-secondary" disabled={saving} onClick={() => submit(saved)}>
              {t("memory.saveOver")}
            </button>
          </div>
        </div>
      )}
      <div className="row" style={{ gap: "var(--space-2)" }}>
        <span className="meta-txt num">{words.count(body.length)}</span>
        <Spacer />
        <button type="button" className="btn btn-ghost" disabled={!dirty || saving} onClick={() => setDraft(null)}>
          {words.revert}
        </button>
        <button type="button" className="btn btn-primary" data-testid={`save-${name}`} disabled={!dirty || moved || saving} onClick={() => draft && submit(draft.seen)}>
          {words.save}
        </button>
      </div>
      {children?.(dirty)}
    </>
  );
}
