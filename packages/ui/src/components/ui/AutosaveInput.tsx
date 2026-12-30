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
  /** Refused as it stands: leaving the field does not send it again, Enter does. */
  const refused = useRef<string | null>(null);
  const commit = (again = false) => {
    const now = latest.current;
    const { draft } = now;
    if (draft === null || draft === sent.current || (!again && draft === refused.current)) return;
    const next = draft.trim();
    if (!next && !now.allowEmpty) return setDraft(null);
    // With a save on its way, `value` is about to change: going back to it is a change as well.
    if (sent.current === null && next === now.value) return setDraft(null);
    sent.current = draft;
    refused.current = null;
    void now
      .onSave(next)
      // Typed on meanwhile, the field keeps the newer text.
      .then(() => setDraft((typed) => (typed === draft ? null : typed)))
      .catch(() => void (refused.current = draft))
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
      onChange={(e) => {
        refused.current = null;
        setDraft(e.target.value);
      }}
      onBlur={() => commit()}
      onKeyDown={(e) => {
        if (isCommitKey(e)) commit(true);
      }}
    />
  );
}
