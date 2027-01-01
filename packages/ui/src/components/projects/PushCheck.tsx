import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { invoke } from "~/lib/api";
import { useI18n } from "~/lib/i18n";
import { useToast } from "~/lib/toast";
import { message } from "./destination";

export interface PushCheck {
  /** Whether the person knows all a push of the project's data would take along, and agreed to what is not Tomrade's. */
  ready: boolean;
  heldPrivate: boolean;
  /** What claiming the repository lets travel again, as it was ticked before. */
  back: string[];
  /** Whether the branch asked about can take the files; null until answered or when none was. */
  branch: "free" | "taken" | "public" | "unknown" | null;
  /** Ask once more, right before pushing. Not `ready` when there is more to know than was on screen; it is by then, and said so. Throws when git cannot say. */
  again: () => Promise<{ ready: boolean; branch: PushCheck["branch"] }>;
  /** What to show above the button: the other things and the tick for them, or why it cannot be told. */
  notice: ReactNode;
}

/** Tomrade pushes the project's folder whole, its git history included, so what else is in there is asked of git first. */
export function usePushCheck(projectId: string, opts: { enabled: boolean; busy: boolean; data: boolean; branch?: string; exports: string[]; to?: string }): PushCheck {
  const { t } = useI18n();
  const toast = useToast();
  const checked = useQuery({
    queryKey: ["storage.setupCheck", projectId, opts.branch ?? null, opts.exports.join(" ")],
    queryFn: () => invoke("storage.setupCheck", projectId, opts.branch),
    enabled: opts.enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false
  });
  /** What was agreed to, and for where: a tick covers neither what turns up later nor another destination. */
  const [agreed, setAgreed] = useState<string | null>(null);
  const keyOf = (others: string[]) => JSON.stringify([opts.to ?? "", ...others]);
  const others = (opts.data && checked.data?.others) || [];
  const readyWith = (names: string[]) => !opts.data || !names.length || agreed === keyOf(names);
  const heldPrivate = opts.data && !!checked.data?.heldPrivate;
  const back = (opts.data && checked.data?.back) || [];
  const refused = opts.data ? (checked.data?.refused ?? null) : null;
  return {
    ready: !!checked.data && !refused && readyWith(others),
    heldPrivate,
    back,
    branch: checked.data?.branch ?? null,
    again: async () => {
      const { data } = await checked.refetch({ throwOnError: true });
      const ready = !!data && !(opts.data && data.refused) && readyWith(data.others) && (!opts.data || ((heldPrivate || !data.heldPrivate) && data.back.every((ns) => back.includes(ns))));
      if (!ready) toast({ body: t("places.checkChanged") });
      return { ready, branch: data?.branch ?? null };
    },
    notice: checked.error || refused ? (
      <div className="stack-2" role="alert">
        <p className="meta-txt dense" style={{ color: "var(--danger)" }}>{refused && !checked.error ? refused : t("places.checkFailed", { why: message(checked.error) })}</p>
        <button type="button" className="btn btn-ghost" style={{ alignSelf: "flex-start" }} disabled={checked.isFetching} onClick={() => void checked.refetch()}>
          {t("places.checkAgain")}
        </button>
      </div>
    ) : others.length > 0 ? (
      <div className="stack-2 setup-others">
        <p className="meta-txt dense cli-warn setup-others__names">{t("places.others", { names: others.join(", ") })}</p>
        <label className="cfg-row">
          <input type="checkbox" checked={agreed === keyOf(others)} disabled={opts.busy} onChange={(e) => setAgreed(e.target.checked ? keyOf(others) : null)} />
          <span className="cfg-name">{t("places.othersAgree")}</span>
        </label>
      </div>
    ) : null
  };
}
