import { useState } from "react";
import type { PersonalInput, PersonalKind, PersonalPage, PersonalView } from "@tomradex/memory";
import { SectionHead, Spacer, Tag } from "~/components/ui/atoms";
import { reportAction } from "~/lib/analytics";
import { useConfirm } from "~/lib/confirm";
import { authorLabel, timeAgo } from "~/lib/domain";
import { useI18n } from "~/lib/i18n";
import { useChangePersonal, useChoosePlace, useForgetLessons, usePersonal, usePersonalElsewhere, type PersonalChange } from "~/lib/memory";
import { useProjects } from "~/lib/queries";
import { pickDirectory } from "~/lib/shell";
import { errorSpec, useToast } from "~/lib/toast";

/** No copy, as `memory` names it. */
const HERE = "here";

type Change = (it: PersonalChange, done?: () => void) => void;
const KINDS: readonly PersonalKind[] = ["rule", "fact"];

/** What every agent of the person's knows, whatever the project: they add to it, and answer what agents offer. */
export function PersonalMemory() {
  const { t } = useI18n();
  const toast = useToast();
  const page = usePersonal();
  const change = useChangePersonal();
  const view = page.data;
  if (page.error) return <p className="meta-txt" role="alert">{errorSpec(page.error).body}</p>;
  if (!view) return null;
  const apply: Change = (it, done) => change.mutate(it, {
    onSuccess: () => {
      reportAction("settings", `personal_${it.do === "judge" ? it.verdict : it.do}`);
      done?.();
    },
    onError: (err) => toast(errorSpec(err))
  });
  const having = (...standings: PersonalView["standing"][]) => view.entries.filter((entry) => standings.includes(entry.standing));
  const row = (entry: PersonalView) => <Row key={`${entry.id}:${entry.rev}`} entry={entry} page={view} busy={change.isPending} apply={apply} />;
  const [waiting, resting, declined] = [having("waits"), having("resting"), having("declined")];
  return (
    <>
      <SectionHead title={t("personal.title")}>{t("personal.lede")}</SectionHead>
      <div className="panel stack-4" data-testid="personal-memory">
        {!view.on && <p className="meta-txt dense" role="status">{t("personal.off")}</p>}
        {view.broken > 0 && <p className="meta-txt dense" role="alert">{t("personal.broken", { n: view.broken })}</p>}
        {waiting.length > 0 && (
          <section className="stack-3" data-testid="personal-waiting">
            <h4 className="field-label">{t("personal.waiting")}</h4>
            {waiting.map(row)}
          </section>
        )}
        {view.entries.length === 0 && <p className="meta-txt">{t("personal.empty")}</p>}
        {KINDS.map((kind) => {
          const entries = having("inUse", "changed").filter((entry) => entry.kind === kind).sort((a, b) => Number(!!b.due) - Number(!!a.due));
          return (
            <section key={kind} className="stack-3" data-testid={`personal-${kind}s`}>
              <div className="row">
                <h4 className="field-label">{t(kind === "rule" ? "personal.rules" : "personal.facts")}</h4>
                <Spacer />
                <span className="meta-txt num">{t("personal.count", { n: entries.length, max: view.max[kind] })}</span>
              </div>
              {entries.map(row)}
              <Editor kind={kind} page={view} busy={change.isPending} onSave={(input, done) => apply({ do: "save", id: null, rev: null, input }, done)} />
            </section>
          );
        })}
        <p className="meta-txt dense">{t("personal.neverPermits")}</p>
        {resting.length > 0 && (
          <details data-testid="personal-resting">
            <summary className="meta-txt">{t("personal.resting", { n: resting.length })}</summary>
            <div className="stack-3">{resting.map(row)}</div>
          </details>
        )}
        {declined.length > 0 && (
          <details>
            <summary className="meta-txt">{t("personal.declined", { n: declined.length })}</summary>
            <div className="stack-3">{declined.map(row)}</div>
          </details>
        )}
        <hr className="rule" />
        <Place page={view} busy={change.isPending} />
        <Elsewhere busy={change.isPending} apply={apply} />
        <Left n={view.left} />
      </div>
    </>
  );
}

function Row({ entry, page, busy, apply }: { entry: PersonalView; page: PersonalPage; busy: boolean; apply: Change }) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const projects = useProjects();
  const [editing, setEditing] = useState(false);
  const { id, rev, offered, standing } = entry;
  const nameOf = (projectId: string) => projects.data?.find((project) => project.id === projectId)?.name ?? t("personal.removedProject");
  const scopeOf = (ids: string[] | null) => (ids ? t("personal.onlyIn", { projects: ids.map(nameOf).join(", ") }) : t("personal.inAll"));
  if (editing) return <Editor kind={entry.kind} page={page} busy={busy} from={entry} onCancel={() => setEditing(false)} onSave={(input) => apply({ do: "save", id, rev, input })} />;
  const remove = async () => {
    const body = [t("personal.removeConfirm"), entry.missing && t("personal.removeMissing", { place: page.place.title }), page.place.remote && t("personal.removeRemote")].filter(Boolean).join(" ");
    if (await confirm({ body, yes: t("personal.remove") })) apply({ do: "remove", id, rev });
  };
  const about = [
    standing === "waits" && offered && !offered.place && t("personal.offeredBy", { who: authorLabel(offered.by) }),
    standing === "waits" && offered?.projectId && t("personal.inProject", { project: nameOf(offered.projectId) }),
    entry.projects ? scopeOf(entry.projects) : standing === "waits" && (offered?.place || entry.replaces) && scopeOf(null),
    timeAgo(entry.at)
  ].filter(Boolean).join(" · ");
  return (
    <div className="stack-2" data-testid="personal-entry" data-standing={standing}>
      <div className="row">
        <span>{entry.text}</span>
        <Spacer />
        {(standing === "waits" || standing === "declined" || standing === "resting") && <Tag tone="faint">{t(`personal.kind_${entry.kind}`)}</Tag>}
      </div>
      {entry.due && (
        <div className="row memory-actions" data-testid="personal-due">
          <span className="meta-txt">{t("personal.due_old")}</span>
          <Spacer />
          <button type="button" className="btn btn-ghost" data-testid="personal-keep" disabled={busy} onClick={() => apply({ do: "judge", id, rev, verdict: "keep" })}>{t("personal.keep")}</button>
        </div>
      )}
      {standing === "changed" && <p className="meta-txt dense" role="alert">{t("personal.changed")}</p>}
      {standing === "waits" && offered?.doubted && <p className="meta-txt dense" role="alert">{offered.place ? t("personal.fromPlace", { place: offered.place }) : t("personal.doubted")}</p>}
      {standing === "waits" && offered?.said && <p className="meta-txt dense">{t("personal.said", { said: offered.said.replace(/[“”]/g, "'") })}</p>}
      {entry.replaces && <p className="meta-txt dense">{t("personal.replaces", { text: entry.replaces.text, kind: t(`personal.kind_${entry.replaces.kind}`), scope: scopeOf(entry.replaces.projects) })}</p>}
      {entry.missing && (
        <div className="row memory-actions" role="alert">
          <span className="meta-txt">{t("personal.missing", { place: page.place.title })}</span>
          <button type="button" className="btn btn-ghost" data-testid="personal-put-back" disabled={busy} onClick={() => apply({ do: "putBack", id })}>{t("personal.putBack")}</button>
        </div>
      )}
      {entry.like && <p className="meta-txt dense">{t("personal.like", { text: entry.like })}</p>}
      <div className="row memory-actions">
        <span className="meta-txt">{about}</span>
        <Spacer />
        {standing === "waits" && <button type="button" className="btn btn-ghost" data-testid="personal-decline" disabled={busy} onClick={() => apply({ do: "judge", id, rev, verdict: "decline" })}>{t("personal.decline")}</button>}
        {standing !== "waits" && <button type="button" className="btn btn-ghost" data-testid="personal-remove" disabled={busy} onClick={() => void remove()}>{t("personal.remove")}</button>}
        {standing === "inUse" && <button type="button" className="btn btn-ghost" data-testid="personal-rest" disabled={busy} onClick={() => apply({ do: "judge", id, rev, verdict: "rest" })}>{t("personal.rest")}</button>}
        {standing !== "declined" && <button type="button" className="btn btn-ghost" data-testid="personal-edit" disabled={busy} onClick={() => setEditing(true)}>{t("personal.edit")}</button>}
        {standing !== "inUse" && <button type="button" className={`btn ${standing === "declined" || standing === "resting" ? "btn-ghost" : "btn-primary"}`} data-testid="personal-confirm" disabled={busy} onClick={() => apply({ do: "judge", id, rev, verdict: "confirm" })}>{t(standing === "declined" ? "personal.restore" : standing === "resting" ? "personal.useAgain" : "personal.confirm")}</button>}
      </div>
    </div>
  );
}

/** One sentence and where it holds: for all projects, or for those ticked. */
function Editor({ kind, page, busy, from, onSave, onCancel }: { kind: PersonalKind; page: PersonalPage; busy: boolean; from?: PersonalView; onSave: (input: PersonalInput, done: () => void) => void; onCancel?: () => void }) {
  const { t } = useI18n();
  const projects = useProjects();
  const [text, setText] = useState(from?.text ?? "");
  const [only, setOnly] = useState<string[] | null>(from?.projects ?? null);
  const said = text.trim();
  const open = !!from || !!said;
  const save = () => {
    if (!said || busy || only?.length === 0) return;
    onSave({ kind, text: said, projects: only }, () => {
      setText("");
      setOnly(null);
    });
  };
  const known = projects.data ?? [];
  // One it is for may be gone by now: it stays ticked until the person says otherwise.
  const choices = [...known.map(({ id, name }) => ({ id, name })), ...(from?.projects ?? []).filter((id) => !known.some((project) => project.id === id)).map((id) => ({ id, name: t("personal.removedProject") }))];
  return (
    <form className="stack-2" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <input className="input" data-testid={from ? "personal-text" : `personal-new-${kind}`} aria-label={t("personal.textLabel")} maxLength={page.textMax} value={text} placeholder={from ? undefined : t(kind === "rule" ? "personal.addRule" : "personal.addFact")} onChange={(e) => setText(e.target.value)} />
      {open && (
        <div className="row memory-actions">
          <select className="input" style={{ maxWidth: 220 }} aria-label={t("personal.where")} value={only === null ? "all" : "some"} onChange={(e) => setOnly(e.target.value === "all" ? null : (from?.projects ?? []))}>
            <option value="all">{t("personal.everywhere")}</option>
            <option value="some">{t("personal.onlyIn", { projects: "…" })}</option>
          </select>
          <Spacer />
          {onCancel && <button type="button" className="btn btn-ghost" onClick={onCancel}>{t("common.cancel")}</button>}
          <button type="submit" className="btn btn-primary" data-testid="personal-save" disabled={!said || busy || only?.length === 0}>{t(from ? "personal.save" : "personal.add")}</button>
        </div>
      )}
      {open && only && choices.map((project) => (
        <label key={project.id} className="cfg-row">
          <input type="checkbox" checked={only.includes(project.id)} onChange={(e) => setOnly(e.target.checked ? [...only, project.id] : only.filter((id) => id !== project.id))} />
          <span className="cfg-name">{project.name}</span>
        </label>
      ))}
    </form>
  );
}

/** A copy in a place of the person's: nothing goes anywhere before they picked it, and know if it may leave this computer. */
function Place({ page, busy }: { page: PersonalPage; busy: boolean }) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();
  const choose = useChoosePlace();
  const { place, places } = page;
  const none = place.source === HERE;
  if (none && !places.length) return null;
  const go = async (id: string, title: string, picks: boolean) => {
    const folder = picks ? await pickDirectory(t("personal.placePick"), t("personal.placePickButton")) : null;
    if (picks && folder === null) return;
    try {
      let came = await choose.mutateAsync({ id, folder, agreed: false });
      if (came.state === "asks") {
        if (!(await confirm({ body: t("personal.placeAsks"), yes: t("personal.placeGo") }))) return;
        came = await choose.mutateAsync({ id, folder, agreed: true });
      }
      if (came.state === "there") toast({ body: t("personal.placeThere") });
      if (came.state === "copied") toast({ body: t("personal.placeCopied", { n: came.n, place: title }) });
    } catch (err) {
      toast(errorSpec(err));
    }
  };
  return (
    <section className="stack-2" data-testid="personal-place" data-place={place.source}>
      <h4 className="field-label">{t("personal.place")}</h4>
      <span className="meta-txt" style={{ overflowWrap: "anywhere" }}>{none ? t("personal.placeNone") : [place.title, place.folder].filter(Boolean).join(" · ")}</span>
      <div className="row memory-actions" style={{ flexWrap: "wrap" }}>
        {!none && <button type="button" className="btn btn-ghost" data-testid="personal-place-here" disabled={busy || choose.isPending} onClick={() => void go(HERE, "", false)}>{t("personal.placeStop")}</button>}
        {places.filter((one) => one.folder || one.id !== place.source).map((one) => (
          <button key={one.id} type="button" className="btn btn-ghost" data-testid={`personal-place-${one.id}`} disabled={busy || choose.isPending} onClick={() => void go(one.id, one.title, one.folder)}>{one.title}{one.folder ? "…" : ""}</button>
        ))}
      </div>
      {place.asks ? (
        <div className="stack-2" role="alert">
          <p className="meta-txt dense">{t("personal.placeAsksNow")}</p>
          <div className="row memory-actions"><button type="button" className="btn btn-ghost" data-testid="personal-place-agree" disabled={busy || choose.isPending} onClick={() => choose.mutate({ id: place.source, folder: place.folder, agreed: true }, { onError: (err) => toast(errorSpec(err)) })}>{t("personal.placeGo")}</button></div>
        </div>
      ) : place.remote && <p className="meta-txt dense">{t("personal.placeMayLeave")}</p>}
      {place.away && <p className="meta-txt dense" role="alert">{t("personal.placeAway", { place: place.title, why: place.away, date: new Date(place.at).toLocaleDateString(locale) })}</p>}
      {place.odd > 0 && <p className="meta-txt dense" role="alert">{t("personal.placeOdd", { place: place.title, n: place.odd })}</p>}
      <p className="meta-txt dense">{t("personal.placeHint")}</p>
    </section>
  );
}

function Elsewhere({ busy, apply }: { busy: boolean; apply: Change }) {
  const { t } = useI18n();
  const toast = useToast();
  const look = usePersonalElsewhere();
  const [taken, setTaken] = useState<string[]>([]);
  const found = look.data?.found.filter(({ text }) => !taken.includes(text)) ?? [];
  const add = (kind: PersonalKind, text: string) => apply({ do: "save", id: null, rev: null, input: { kind, text, projects: null } }, () => {
    setTaken((before) => [...before, text]);
    toast({ body: t("personal.added") });
  });
  return (
    <section className="stack-3" data-testid="personal-elsewhere">
      <div className="row memory-actions">
        <span className="meta-txt">{t("personal.findHint")}</span>
        <Spacer />
        <button type="button" className="btn btn-ghost" data-testid="personal-find" disabled={look.isPending} onClick={() => look.mutate(undefined, { onSuccess: () => setTaken([]), onError: (err) => toast(errorSpec(err)) })}>{t("personal.find")}</button>
      </div>
      {look.data && <p className="meta-txt dense" role="status">{[found.length ? t("personal.found", { n: found.length }) : t("personal.foundNone"), look.data.skipped > 0 && t("personal.skipped", { n: look.data.skipped })].filter(Boolean).join(" ")}</p>}
      {found.map(({ text, from, under }) => (
        <div key={`${from}\0${under}\0${text}`} className="stack-2" data-testid="personal-found">
          <span>{text}</span>
          {under && <p className="meta-txt dense">{t("personal.foundUnder", { under })}</p>}
          <div className="row memory-actions">
            <span className="meta-txt num" title={from}>{from.split(/[\\/]/).slice(-2).join("/")}</span>
            <Spacer />
            {KINDS.map((kind) => <button key={kind} type="button" className="btn btn-ghost" data-testid={`personal-add-${kind}`} disabled={busy} onClick={() => add(kind, text)}>{t(kind === "rule" ? "personal.addAsRule" : "personal.addAsFact")}</button>)}
          </div>
        </div>
      ))}
    </section>
  );
}

/** Lessons of projects that are gone from the list: nowhere else would the person come upon them. */
function Left({ n }: { n: number }) {
  const { t } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();
  const forget = useForgetLessons();
  if (!n) return null;
  const remove = async () => {
    if (await confirm({ body: t("personal.leftConfirm"), yes: t("personal.remove") })) forget.mutate(null, { onError: (err) => toast(errorSpec(err)) });
  };
  return (
    <div className="row memory-actions" data-testid="personal-left">
      <span className="meta-txt">{t("personal.left", { n })}</span>
      <Spacer />
      <button type="button" className="btn btn-ghost" disabled={forget.isPending} onClick={() => void remove()}>{t("personal.leftRemove")}</button>
    </div>
  );
}
