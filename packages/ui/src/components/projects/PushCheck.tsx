import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { invoke } from "~/lib/api";
import { useI18n } from "~/lib/i18n";
import { message } from "./destination";

/** So many of the names are shown before the rest is counted. */
const NAMES = 6;

export interface PushCheck {
  /** Whether the person knows all a push of the project's data would take along, and agreed to what is not Tomrade's. */
  ready: boolean;
  heldPrivate: boolean;
  /** Whether the branch asked about can take the files; null until answered or when none was. */
  branch: "free" | "taken" | "public" | "unknown" | null;
  /** Ask once more, right before pushing; `ready` as it is by then. Throws when git cannot say. */
  again: () => Promise<{ ready: boolean; branch: PushCheck["branch"] }>;
  /** What to show above the button: the other things and the tick for them, or why it cannot be told. */
  notice: ReactNode;
}

/** Tomrade pushes the project's folder whole, its git history included, so what else is in there is asked of git first. */
export function usePushCheck(projectId: string, opts: { enabled: boolean; busy: boolean; data: boolean; branch?: string }): PushCheck {
  const { t } = useI18n();
  const checked = useQuery({
    queryKey: ["storage.setupCheck", projectId, opts.branch ?? null],
    queryFn: () => invoke("storage.setupCheck", projectId, opts.branch),
    enabled: opts.enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false
  });
  /** The names agreed to: a tick does not cover what turns up later. */
  const [agreed, setAgreed] = useState<string | null>(null);
  const keyOf = (others: string[]) => others.join("\n");
  const others = (opts.data && checked.data?.others) || [];
  const readyWith = (names: string[]) => !opts.data || !names.length || agreed === keyOf(names);
  const shown = others.slice(0, NAMES).join(", ");
  return {
    ready: !!checked.data && readyWith(others),
    heldPrivate: opts.data && !!checked.data?.heldPrivate,
    branch: checked.data?.branch ?? null,
    again: async () => {
      const { data } = await checked.refetch({ throwOnError: true });
      return { ready: !!data && readyWith(data.others), branch: data?.branch ?? null };
    },
    notice: checked.error ? (
      <div className="stack-2" role="alert">
        <p className="meta-txt dense" style={{ color: "var(--danger)" }}>{t("places.checkFailed", { why: message(checked.error) })}</p>
        <button type="button" className="btn btn-ghost" style={{ alignSelf: "flex-start" }} disabled={checked.isFetching} onClick={() => void checked.refetch()}>
          {t("places.checkAgain")}
        </button>
      </div>
    ) : others.length > 0 ? (
      <div className="stack-2 setup-others">
        <p className="meta-txt dense cli-warn">{t("places.others", { names: others.length > NAMES ? t("places.othersMore", { names: shown, n: others.length - NAMES }) : shown })}</p>
        <label className="cfg-row">
          <input type="checkbox" checked={agreed === keyOf(others)} disabled={opts.busy} onChange={(e) => setAgreed(e.target.checked ? keyOf(others) : null)} />
          <span className="cfg-name">{t("places.othersAgree")}</span>
        </label>
      </div>
    ) : null
  };
}
