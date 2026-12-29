import { useEffect, useRef, useState, type InputHTMLAttributes } from "react";
import { isCommitKey } from "~/lib/keys";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "defaultValue" | "onChange" | "onBlur" | "onKeyDown"> & {
  value: string;
  /** An emptied field is saved as empty; without it, emptying goes back to what was there. */
  allowEmpty?: boolean;
  onSave: (next: string) => void;
};

/** A settings field without a Save button: it is written on Enter, on leaving it, and when its sheet closes under it. */
export function AutosaveInput({ value, allowEmpty, onSave, className = "input", ...rest }: Props) {
  /** Null while the field shows what is saved. */
  const [draft, setDraft] = useState<string | null>(null);
  const latest = useRef({ draft, value, allowEmpty, onSave });
  latest.current = { draft, value, allowEmpty, onSave };
  const commit = () => {
    const now = latest.current;
    if (now.draft === null) return;
    const next = now.draft.trim();
    latest.current = { ...now, draft: null };
    setDraft(null);
    if (next !== now.value && (next || now.allowEmpty)) now.onSave(next);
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
