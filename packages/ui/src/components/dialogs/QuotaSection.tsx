import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ModelsSettings, QuotaProblem, QuotaView, QuotaWindow } from "@tomradex/llm";
import { SectionHead } from "~/components/ui/atoms";
import { useEngines } from "~/lib/agent";
import { invoke } from "~/lib/api";
import { clockLabel, intlTag } from "~/lib/domain";
import { useI18n, type MessageKey } from "~/lib/i18n";
import { keys, useSettings } from "~/lib/queries";
import { balanceLevel, keyLevel, money, quotaEngines, quotaLevel, shownPercent, windowSpan, worthAskingAgain } from "~/lib/quota";
import { openExternal } from "~/lib/shell";

/** A reading holds this long; one that another try could mend is asked again the next time the page opens. */
const FRESH_MS = 5 * 60_000;

const PROBLEMS: Record<QuotaProblem, MessageKey> = {
  unsupported: "usage.quotaUnsupported",
  "no-plan": "usage.quotaNoPlan",
  "sign-in": "usage.quotaSignIn",
  withheld: "usage.quotaWithheld",
  key: "usage.quotaKey",
  address: "usage.quotaAddress",
  failed: "usage.quotaFailed"
};

function WindowRow({ window: w }: { window: QuotaWindow }) {
  const { t } = useI18n();
  const span = windowSpan(w.minutes);
  const length = !span ? t("usage.quotaWindow") : span.unit === "week" ? t("usage.quotaWeek") : t(span.unit === "days" ? "usage.quotaDays" : "usage.quotaHours", { n: span.n });
  const name = w.scope ? `${length} · ${w.scope}` : length;
  const percent = shownPercent(w.usedPercent);
  return (
    <div className="quota-window" data-level={quotaLevel(w.usedPercent)}>
      <span className="quota-window-name" title={name}>{name}</span>
      <span className="quota-track" role="meter" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <span className="quota-fill" style={{ width: `${percent}%` }} />
      </span>
      <span className="quota-value">{t("usage.quotaUsed", { percent })}</span>
      <span className="quota-reset">{w.resetsAt !== null && t("usage.quotaResets", { time: clockLabel(w.resetsAt) })}</span>
    </div>
  );
}

function Said({ view }: { view: QuotaView }) {
  const { t, locale: language } = useI18n();
  const locale = intlTag(language);
  const { reading } = view;
  if (!reading.ok) return <p className="meta-txt" data-why={reading.why} title={reading.detail}>{t(PROBLEMS[reading.why])}</p>;
  const { windows, balances, key } = reading;
  return (
    <>
      {windows.map((w, i) => <WindowRow key={i} window={w} />)}
      {balances.map((b) => (
        <p key={b.currency} data-level={balanceLevel(balances)}>
          <span className="quota-value">{b.currency === "credits" ? t("usage.quotaCredits", { amount: b.amount.toLocaleString(locale) }) : t("usage.quotaBalance", { amount: money(b.amount, b.currency, locale) })}</span>
        </p>
      ))}
      {key && (
        <p data-level={keyLevel(key)}>
          <span className="quota-value">
            {key.limit !== null && key.remaining !== null
              ? t("usage.quotaKeyLeft", { remaining: money(key.remaining, key.currency, locale), limit: money(key.limit, key.currency, locale) })
              : t("usage.quotaKeyNoCap")}
          </span>
          <span className="usage-cell-sub">{t("usage.quotaKeyUsed", { used: money(key.used, key.currency, locale) })}</span>
        </p>
      )}
    </>
  );
}

/** One service, asked on its own so that a slow or broken one holds up no other. */
function QuotaRow({ id, name, queryKey, ask }: { id: string; name: string; queryKey: readonly unknown[]; ask: () => Promise<QuotaView> }) {
  const { t } = useI18n();
  const quota = useQuery({ queryKey, queryFn: ask, staleTime: (query) => (query.state.data && !worthAskingAgain(query.state.data.reading) ? FRESH_MS : 0), gcTime: FRESH_MS, retry: false });
  const page = quota.data?.page;
  return (
    <div className="quota-row" data-quota={id} aria-busy={quota.isFetching}>
      <div className="quota-service">
        <span className="quota-name" title={name}>{name}</span>
        {page && <button type="button" className="link-btn" aria-label={t("usage.quotaPageAria", { name })} onClick={() => openExternal(page)}>{t("usage.quotaPage")}</button>}
      </div>
      <div className="quota-said">
        {quota.data ? <Said view={quota.data} /> : <p className="meta-txt">{t(quota.isError ? "usage.quotaFailed" : "usage.quotaAsking")}</p>}
      </div>
    </div>
  );
}

/** What is left on every connected agent's plan and behind every model profile's key. */
export function QuotaSection() {
  const { t } = useI18n();
  const client = useQueryClient();
  const engines = useEngines();
  const settings = useSettings();
  const agents = quotaEngines(engines.data);
  const profiles = (settings.data?.models as ModelsSettings | undefined)?.profiles ?? [];
  const known = !!engines.data && !!settings.data;
  return (
    <>
      <SectionHead
        title={t("usage.quotaTitle")}
        aside={
          // Never held by a slow service: the rows still asking go on, the rest ask again.
          <button type="button" className="btn btn-ghost" data-testid="quota-refresh" onClick={() => void client.refetchQueries({ queryKey: keys.quota.all, type: "active" }, { cancelRefetch: false })}>
            {t("usage.quotaRefresh")}
          </button>
        }
      >
        {t("usage.quotaLede")}
      </SectionHead>
      <div className="panel quota-rows" data-testid="quota">
        {known && !agents.length && !profiles.length && <p className="meta-txt">{t("usage.quotaNone")}</p>}
        {agents.map((e) => (
          <QuotaRow key={e.id} id={e.id} name={e.title} queryKey={keys.quota.engine(e.id, e.cli?.path ?? "", e.ok)} ask={() => invoke("agent.quota", e.id)} />
        ))}
        {profiles.map((p) => (
          <QuotaRow key={p.id} id={p.id} name={p.title || p.model} queryKey={keys.quota.profile(p.id, p.provider, p.baseURL ?? "", p.apiKey.slice(-4))} ask={() => invoke("llm.quota", p.id)} />
        ))}
      </div>
    </>
  );
}
