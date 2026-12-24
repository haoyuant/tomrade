import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { PickupRecordView, PickupRule, PickupRuleInput, PickupView } from "@tomradex/pickup";
import { Eyebrow, Spacer, Tag } from "~/components/ui/atoms";
import { offerStart } from "~/lib/codeLink";
import { agoLabel } from "~/lib/domain";
import { useI18n, type MessageKey } from "~/lib/i18n";
import { usePickup, usePickupActions, usePickupRecords } from "~/lib/pickup";
import { openExternal } from "~/lib/shell";
import { errorSpec, readableError, useToast } from "~/lib/toast";

const CONDITION_MAX = 1000;

const draftOf = (rule: PickupRule): PickupRuleInput => ({ id: rule.id, name: rule.name, source: rule.source, condition: rule.condition, on: rule.on });
const same = (a: PickupRuleInput, b: PickupRuleInput) => a.name === b.name && a.source === b.source && a.condition === b.condition && a.on === b.on;

/**
 * What may be taken on without asking, and what each rule would have taken. A rule saves on its own, apart from the
 * sheet's Save. `onLeave` closes the sheet when a ticket opens behind it.
 */
export function PickupBlock({ projectId, onLeave }: { projectId: string; onLeave: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const pickup = usePickup(projectId);
  const { setOn, save, remove } = usePickupActions(projectId);
  const [open, setOpen] = useState<string | "new" | null>(null);
  const [draft, setDraft] = useState<PickupRuleInput | null>(null);
  const view = pickup.data;
  if (pickup.error) return <p className="meta-txt">{t("pickup.failedToLoad", { why: readableError(pickup.error) })}</p>;
  if (!view) return null;

  const failed = (err: unknown) => toast(errorSpec(err));
  const shown = view.rules.find((rule) => rule.id === open) ?? null;
  const sourceOf = (id: string) => view.sources.find((source) => source.id === id);
  const busy = save.isPending || remove.isPending;
  const dirty = !!draft && (!shown || !same(draft, draftOf(shown)));
  const set = (patch: Partial<PickupRuleInput>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const edit = (rule: PickupRule) => {
    setOpen(rule.id);
    setDraft(draftOf(rule));
  };
  const close = () => {
    setOpen(null);
    setDraft(null);
  };
  const submit = () => {
    if (!draft) return;
    save.mutate(draft, { onSuccess: (rule) => { toast({ body: t("pickup.saved") }); edit(rule); }, onError: failed });
  };

  const editor = draft && (
    <div className="role-editor stack-3" data-testid="pickup-editor">
      <div className="grid-2">
        <div className="field">
          <label htmlFor="pickupName">{t("pickup.nameLabel")}</label>
          <input id="pickupName" className="input" maxLength={60} value={draft.name} disabled={busy} onChange={(e) => set({ name: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="pickupSource">{t("pickup.sourceLabel")}</label>
          <select id="pickupSource" className="select" value={draft.source} disabled={busy} onChange={(e) => set({ source: e.target.value })}>
            {view.sources.map((source) => <option key={source.id} value={source.id}>{source.title}</option>)}
            {!sourceOf(draft.source) && <option value={draft.source}>{draft.source}</option>}
          </select>
        </div>
      </div>
      {sourceOf(draft.source)?.unavailable && <p className="meta-txt dense">{sourceOf(draft.source)!.unavailable}</p>}
      {sourceOf(draft.source)?.conditional === false ? (
        <p className="meta-txt dense">{t("pickup.ciHint")}</p>
      ) : (
        <div className="field">
          <label htmlFor="pickupCondition">{t("pickup.conditionLabel")}</label>
          <textarea id="pickupCondition" className="textarea" rows={3} maxLength={CONDITION_MAX} placeholder={t("pickup.conditionPlaceholder")} value={draft.condition} disabled={busy} onChange={(e) => set({ condition: e.target.value })} />
          <p className="meta-txt dense">{t("pickup.conditionHint")}</p>
        </div>
      )}
      <div className="cfg-row">
        <span className="cfg-name">{t("pickup.ruleOn")}</span>
        <button type="button" className="switch" role="switch" data-testid="pickup-rule-on" aria-checked={draft.on} aria-label={t("pickup.ruleOn")} disabled={busy} onClick={() => set({ on: !draft.on })} />
      </div>
      <div className="row" style={{ gap: "var(--space-2)" }}>
        {shown && (
          <button type="button" className="btn btn-ghost" data-testid="pickup-remove" disabled={busy} onClick={() => remove.mutate(shown.id, { onSuccess: () => { toast({ body: t("pickup.removed") }); close(); }, onError: failed })}>
            {t("pickup.remove")}
          </button>
        )}
        <Spacer />
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={close}>{t(dirty ? "pickup.revert" : "common.close")}</button>
        <button type="button" className="btn btn-primary" data-testid="pickup-save" disabled={busy || !dirty || !draft.name.trim()} onClick={submit}>{t("pickup.save")}</button>
      </div>
      {shown && <Results projectId={projectId} rule={shown} view={view} dirty={dirty} onLeave={onLeave} />}
    </div>
  );

  return (
    <div className="project-settings-section stack-3" data-testid="project-pickup">
      <div className="stack-1">
        <div className="cfg-row">
          <span className="cfg-name">{t("pickup.on")}</span>
          {view.on && <span className="meta-txt num">{t("pickup.spent", { n: view.spent, cap: view.cap })}</span>}
          <button type="button" className="switch" role="switch" data-testid="pickup-on" aria-checked={view.on} aria-label={t("pickup.on")} disabled={setOn.isPending} onClick={() => setOn.mutate(!view.on, { onError: failed })} />
        </div>
        <p className="meta-txt dense">{t("pickup.onHint")}</p>
      </div>
      {view.noModel && <p className="meta-txt dense" role="status">{t("pickup.noModel", { why: view.noModel })}</p>}
      {view.sources.map((source) => source.problem && <p key={source.id} className="meta-txt dense" role="status">{t("pickup.sourceProblem", { source: source.title, why: source.problem })}</p>)}
      {view.rules.length === 0 && open !== "new" && <p className="meta-txt">{t("pickup.empty")}</p>}
      <ul className="role-list pickup-rules">
        {view.rules.map((rule) => (
          <li key={rule.id} className={`role-list__item${open === rule.id ? " is-open" : ""}`}>
            <button type="button" className="role-list__head" data-testid="pickup-row" aria-expanded={open === rule.id} onClick={() => (open === rule.id ? close() : edit(rule))}>
              <span className="role-list__title">{rule.name}</span>
              <Tag tone="faint">{sourceOf(rule.source)?.title ?? rule.source}</Tag>
              {!rule.on && <Tag tone="faint">{t("pickup.off")}</Tag>}
              <span className="meta-txt role-list__brief">{rule.condition}</span>
            </button>
            {open === rule.id && editor}
          </li>
        ))}
        {open === "new" && <li className="role-list__item is-open">{editor}</li>}
      </ul>
      {open !== "new" && (
        <div className="row">
          <button type="button" className="btn btn-secondary" data-testid="pickup-add" disabled={busy || !view.sources.length} onClick={() => { setOpen("new"); setDraft({ name: t("pickup.newName"), source: view.sources[0]!.id, condition: "", on: true }); }}>
            {t("pickup.add")}
          </button>
        </div>
      )}
    </div>
  );
}

/** What the rule makes of the past, on request, and of what came since. */
function Results({ projectId, rule, view, dirty, onLeave }: { projectId: string; rule: PickupRule; view: PickupView; dirty: boolean; onLeave: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const records = usePickupRecords(projectId, rule.id);
  const { replay, stopReplay } = usePickupActions(projectId);
  const running = view.replay?.ruleId === rule.id ? view.replay : null;
  const tried = records.data?.replay ?? [];
  const current = tried.filter((record) => !record.stale);
  const live = records.data?.live ?? [];
  const failed = (err: unknown) => toast(errorSpec(err));
  return (
    <>
      <div className="stack-1" data-testid="pickup-trial">
        <div className="row" style={{ gap: "var(--space-2)" }}>
          <Eyebrow>{t("pickup.trialHead")}</Eyebrow>
          {current.length > 0 && !running && <span className="meta-txt num" data-testid="pickup-trial-summary">{t("pickup.trialSummary", { matched: records.data!.tally.matched, total: records.data!.tally.total })}</span>}
          <Spacer />
          {running ? (
            <>
              <span className="meta-txt num" role="status">{running.total ? t("pickup.trialRunning", { done: running.done, total: running.total }) : t("pickup.trialStarting")}</span>
              <button type="button" className="btn btn-ghost" onClick={() => stopReplay.mutate(undefined, { onError: failed })}>{t("pickup.trialStop")}</button>
            </>
          ) : (
            <button type="button" className="btn btn-secondary" data-testid="pickup-try" disabled={dirty || !!view.replay || replay.isPending} title={dirty ? t("pickup.trialSaveFirst") : undefined} onClick={() => replay.mutate(rule.id, { onError: failed })}>
              {t(tried.length ? "pickup.trialAgain" : "pickup.trialRun")}
            </button>
          )}
        </div>
        <p className="meta-txt dense">{t("pickup.trialHint")}</p>
        {view.replayError?.ruleId === rule.id && !running && <p className="meta-txt dense" role="status">{t("pickup.trialStopped", { why: view.replayError.why })}</p>}
        {view.replayCut?.ruleId === rule.id && !running && <p className="meta-txt dense" role="status">{t("pickup.trialCut", { when: agoLabel(view.replayCut.at) })}</p>}
        {!running && current.length > 0 && records.data!.tally.total > current.length && <p className="meta-txt dense">{t("pickup.trialShown", { n: current.length })}</p>}
        {!running && !current.length && <p className="meta-txt">{t(tried.length ? "pickup.trialStale" : "pickup.trialEmpty")}</p>}
      </div>
      <Records projectId={projectId} records={current} onLeave={onLeave} />
      <Eyebrow>{t("pickup.liveHead")}</Eyebrow>
      {live.length ? <Records projectId={projectId} records={live} onLeave={onLeave} /> : <p className="meta-txt">{t("pickup.liveEmpty")}</p>}
    </>
  );
}

function Records({ projectId, records, onLeave }: { projectId: string; records: PickupRecordView[]; onLeave: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();
  const { mark, take } = usePickupActions(projectId);
  if (!records.length) return null;
  const failed = (err: unknown) => toast(errorSpec(err));
  const show = (itemId: string) => {
    onLeave();
    void navigate({ to: "/p/$projectId/i/$itemId", params: { projectId, itemId } });
  };
  return (
    <ul className="pickup-records">
      {records.map((record) => {
        const key = { mode: record.mode, eventId: record.eventId, ruleId: record.ruleId };
        const who = record.who ? `${record.who} (${t(record.standing ? (`pickup.standing_${record.standing}` as MessageKey) : "pickup.standingUnknown")})` : "";
        return (
          <li key={record.eventId} className="pickup-record" data-testid="pickup-record" data-outcome={record.outcome}>
            <div className="pickup-record__head">
              <Tag tone={record.outcome === "matched" ? "strong" : "faint"}>{t(`pickup.outcome_${record.outcome}` as MessageKey)}</Tag>
              {record.url ? (
                <button type="button" className="pickup-record__title" title={t("pickup.open")} onClick={() => openExternal(record.url!)}>{record.title}</button>
              ) : (
                <span className="pickup-record__title">{record.title}</span>
              )}
            </div>
            <p className="meta-txt dense">{[who, agoLabel(record.at), record.outcome === "matched" && record.recoveredAt ? t("pickup.recoveredSince") : "", record.stale ? t("pickup.oldRule") : ""].filter(Boolean).join(" · ")}</p>
            {record.reason && <p className="dense">{record.reason}</p>}
            {record.quote && <blockquote className="pickup-record__quote dense">{record.quote}</blockquote>}
            {record.outcome === "matched" && (
              <div className="row" style={{ gap: "var(--space-2)" }}>
                {record.itemKey ? (
                  <button type="button" className="btn btn-ghost" onClick={() => show(record.itemId!)}>{t("pickup.openTicket", { key: record.itemKey })}</button>
                ) : (
                  <button type="button" className="btn btn-ghost" data-testid="pickup-take" title={t("pickup.takeHint")} disabled={take.isPending} onClick={() => take.mutate(key, { onSuccess: (item) => { offerStart(item.id); show(item.id); }, onError: failed })}>
                    {t("pickup.take")}
                  </button>
                )}
                {record.wrong ? (
                  <>
                    <span className="meta-txt">{t("pickup.wrongMarked")}</span>
                    <button type="button" className="btn btn-ghost" onClick={() => mark.mutate({ key, wrong: false }, { onError: failed })}>{t("pickup.wrongUndo")}</button>
                  </>
                ) : (
                  <button type="button" className="btn btn-ghost" data-testid="pickup-wrong" onClick={() => mark.mutate({ key, wrong: true }, { onError: failed })}>{t("pickup.wrong")}</button>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
