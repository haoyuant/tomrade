import type { EngineView } from "@tomradex/agent";
import { goneValues, pickFallbackName, pickTitleOf } from "~/lib/engines";
import { useI18n } from "~/lib/i18n";
import { PickSelect } from "./pick-select";

/**
 * What a role or a work rule has an agent run with: one select per knob, of what the agent offers now and nothing typed
 * by hand, so that a saved value missing from the list is one it stopped offering.
 */
export function EngineOptions({ id, engine, value, onChange, disabled }: { id: string; engine: EngineView | undefined; value: Record<string, unknown> | undefined; onChange: (next: Record<string, unknown> | undefined) => void; disabled?: boolean }) {
  const { t } = useI18n();
  // Machine-wide knobs stay in Settings.
  const picks = (engine?.picks ?? []).filter((pick) => !pick.global);
  if (!engine || !picks.length) return null;
  const gone = goneValues(picks, value);
  const set = (key: string, chosen: string) => {
    const { [key]: _old, ...rest } = value ?? {};
    const next = chosen ? { ...rest, [key]: chosen } : rest;
    onChange(Object.keys(next).length ? next : undefined);
  };
  return (
    <>
      {picks.map((pick) => {
        const stands = pickFallbackName(t, pick);
        const chosen = value?.[pick.key];
        return (
          <div className="field" key={`${engine.id}-${pick.key}`}>
            <label htmlFor={`${id}-${pick.key}`}>{pickTitleOf(t, pick)}</label>
            <PickSelect id={`${id}-${pick.key}`} pick={{ ...pick, freeText: false }} value={typeof chosen === "string" ? chosen : ""} onChange={(next) => set(pick.key, next)} defaultLabel={stands ? t("agentPanel.pickDefaultKnown", { value: stands }) : t("codeLink.defaultOption")} disabled={disabled} />
          </div>
        );
      })}
      {gone.length > 0 && <p className="meta-txt dense" role="note" data-testid="engine-options-gone">{t("roles.optionsGone", { agent: engine.title, values: gone.join(", ") })}</p>}
    </>
  );
}
