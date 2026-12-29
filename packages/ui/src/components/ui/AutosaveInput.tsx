import { useEffect, useRef, useState, type InputHTMLAttributes } from "react";
import { isCommitKey } from "~/lib/keys";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "defaultValue" | "onChange" | "onBlur" | "onKeyDown"> & {
  value: string;
  /** An emptied field is saved as empty; without it, emptying goes back to what was there. */
  allowEmpty?: boolean;
  /** Rejects when it was refused, and says so itself: what was typed then stays, to be mended. */
  onSave: (next: string) => Promise<unknown>;
};

/** A settings field without a Save button: it is written on Enter, on leaving it, and when its sheet closes under it. */
export function AutosaveInput({ value, allowEmpty, onSave, className = "input", ...rest }: Props) {
  /** Null while the field shows what is saved. */
  const [draft, setDraft] = useState<string | null>(null);
  const latest = useRef({ draft, value, allowEmpty, onSave });
  latest.current = { draft, value, allowEmpty, onSave };
  const sent = useRef<string | null>(null);
  const commit = () => {
    const now = latest.current;
    if (now.draft === null || now.draft === sent.current) return;
    const { draft } = now;
    const next = draft.trim();
    if (next === now.value || !(next || now.allowEmpty)) return setDraft(null);
    sent.current = draft;
    void now
      .onSave(next)
      // Typed on meanwhile, the field keeps the newer text.
      .then(() => setDraft((typed) => (typed === draft ? null : typed)))
      .catch(() => {})
      .finally(() => {
        if (sent.current === draft) sent.current = null;
      });
  };
  const flush = useRef(commit);
  flush.current = commit;
  useEffect(() => () => flush.current(), []);
  return (
    <input
      {...rest}
      className={className}
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (isCommitKey(e)) commit();
      }}
    />
  );
}
