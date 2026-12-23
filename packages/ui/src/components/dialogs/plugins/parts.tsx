import type { ReactNode } from "react";
import { useParams } from "@tanstack/react-router";
import type { Finding } from "@tomradex/plugin-kit";
import { Tag } from "~/components/ui/atoms";
import { useI18n, type MessageKey } from "~/lib/i18n";

export type TierName = "official" | "community" | "local" | "dev";
export type RiskName = "low" | "elevated" | "high";

const TIER: Record<TierName, { label: MessageKey; why: MessageKey; tone: "faint" | "neutral" | "strong" }> = {
  official: { label: "plugins.tierOfficial", why: "plugins.tierOfficialWhy", tone: "strong" },
  community: { label: "plugins.tierCommunity", why: "plugins.tierCommunityWhy", tone: "neutral" },
  local: { label: "plugins.tierLocal", why: "plugins.tierLocalWhy", tone: "faint" },
  dev: { label: "plugins.tierDev", why: "plugins.tierDevWhy", tone: "faint" }
};

/** Where a plugin came from, and — when it is high — the risk label, which is never hidden behind a tooltip. */
export function TrustTags({ tier, risk }: { tier: TierName | null; risk?: RiskName | null }) {
  const { t } = useI18n();
  const spec = tier ? TIER[tier] : null;
  return (
    <>
      {spec && (
        <Tag tone={spec.tone} title={t(spec.why)}>
          {t(spec.label)}
        </Tag>
      )}
      {risk === "high" && (
        <span className="tag risk-high" data-risk="high">
          {t("plugins.riskHigh")}
        </span>
      )}
      {risk === "elevated" && <Tag tone="faint">{t("plugins.riskElevated")}</Tag>}
    </>
  );
}

// The reasons come from the catalog, which may know newer ones than this build: those are left out.
const REASON_KEY: Partial<Record<string, MessageKey>> = {
  full: "plugins.risk_full",
  rows: "plugins.risk_rows",
  exec: "plugins.risk_exec",
  "fs-any": "plugins.risk_fs-any",
  "network-any": "plugins.risk_network-any",
  network: "plugins.risk_network",
  "fs-project": "plugins.risk_fs-project",
  db: "plugins.risk_db",
  models: "plugins.risk_models",
  "raw-database": "plugins.risk_raw-database",
  "core-table-writes": "plugins.risk_core-table-writes",
  "dynamic-code": "plugins.risk_dynamic-code",
  env: "plugins.risk_env",
  fs: "plugins.risk_fs",
  window: "plugins.risk_window",
  renderer: "plugins.risk_renderer",
  "hold-tickets": "plugins.risk_hold-tickets"
};

/** What a plugin can reach, in plain words: the risk reasons first, then the services and hosts it names. */
export function Reach({ reasons, inject, hosts }: { reasons: string[]; inject: string[]; hosts?: string[] }) {
  const { t } = useI18n();
  // Named hosts say more than "talks to the internet"; the generic line is for when there are none.
  const words = reasons.flatMap((r) => {
    const key = Object.hasOwn(REASON_KEY, r) ? REASON_KEY[r] : undefined;
    return key && !(r === "network" && hosts?.length) ? [t(key)] : [];
  });
  return (
    <ul className="dash-list plug-reach">
      {words.map((w) => (
        <li key={w}>{w}</li>
      ))}
      {!!hosts?.length && <li>{t("plugins.hosts", { list: hosts.join(", ") })}</li>}
      {!!inject.length && <li className="meta-txt">{t("plugins.services", { list: inject.join(", ") })}</li>}
      {!words.length && !hosts?.length && !inject.length && <li className="meta-txt">{t("plugins.reachNothing")}</li>}
    </ul>
  );
}

export function Findings({ findings }: { findings: Finding[] }) {
  const { t } = useI18n();
  if (!findings.length) return <p className="meta-txt">{t("plugins.noFindings")}</p>;
  return (
    <ul className="dash-list plug-findings">
      {findings.map((f, i) => (
        <li key={`${f.rule}-${i}`} data-severity={f.severity}>
          <span className="mono">{f.severity}</span> {f.message} <span className="meta-txt mono">{f.file}:{f.line}</span>
        </li>
      ))}
    </ul>
  );
}

/** The project a screen shows, when there is one: undo and the agent need it. */
export function useCurrentProject(): string | undefined {
  const params = useParams({ strict: false }) as { projectId?: string };
  return params.projectId;
}

export const Field = ({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) => (
  <div className="field">
    <label htmlFor={htmlFor}>{label}</label>
    {children}
  </div>
);

