import { useEffect, useRef, useState } from "react";
import type { StorageInfo, StorageProviderView, SyncState } from "@tomradex/storage";
import { Icon } from "~/components/icons";
import { Eyebrow } from "~/components/ui/atoms";
import { SyncActivity } from "~/components/ui/SyncActivity";
import { SchemaField, defaultsOf, fieldsOf, type JsonSchema } from "~/components/ui/schema-form";
import { useI18n, type MessageKey } from "~/lib/i18n";
import {
  useBindStorage,
  useClaimRepository,
  useRebuildStorage,
  useSetAutoCommit,
  useSetExports,
  useSetFolder,
  useSetLocalOnly,
  useSettleHeld,
  useStorageConnection,
  useStorageInfo,
  useStorageProviders,
  useStorageStatus,
  useSyncStorage,
  useUnbindStorage
} from "~/lib/queries";
import { dataPlace } from "~/lib/places";
import { pickDirectory, reveal, revealLabel } from "~/lib/shell";
import { useToast } from "~/lib/toast";
import { useSyncProgress } from "~/lib/syncProgress";
import { ConnectionPanel, DestinationPicker, message } from "./destination";
import { NoRemote, PlaceMore, PlaceSide, PlaceStatus } from "./PlaceParts";
import { usePushCheck } from "./PushCheck";

/** The finer reading of a state, in the words of a hint; `PlaceStatus` carries the word and the shape. */
function stateOf(t: (key: MessageKey) => string): Record<SyncState, { label: string; hint: string; hintShown?: boolean }> {
  return {
    local: { label: t("storageBlock.stateLocalLabel"), hint: t("storageBlock.stateLocalHint") },
    synced: { label: t("storageBlock.stateSyncedLabel"), hint: t("storageBlock.stateSyncedHint") },
    ahead: { label: t("storageBlock.stateAheadLabel"), hint: t("storageBlock.stateAheadHint"), hintShown: true },
    behind: { label: t("storageBlock.stateBehindLabel"), hint: t("storageBlock.stateBehindHint"), hintShown: true },
    diverged: { label: t("storageBlock.stateDivergedLabel"), hint: t("storageBlock.stateDivergedHint"), hintShown: true },
    syncing: { label: t("storageBlock.stateSyncingLabel"), hint: t("storageBlock.stateSyncingHint"), hintShown: true },
    offline: { label: t("storageBlock.stateOfflineLabel"), hint: t("storageBlock.stateOfflineHint"), hintShown: true },
    error: { label: t("storageBlock.stateErrorLabel"), hint: t("storageBlock.stateErrorHint"), hintShown: true },
    unavailable: { label: t("storageBlock.stateUnavailableLabel"), hint: t("storageBlock.stateUnavailableHint"), hintShown: true }
  };
}

/** Plugin namespaces the user would recognise by another name. */
const NAMESPACE_LABEL: Partial<Record<string, MessageKey>> = { agent: "storageBlock.exportAgent", brief: "storageBlock.exportBrief", code_link: "storageBlock.exportCodeLink", files: "storageBlock.exportFiles", outside: "storageBlock.exportOutside", roles: "storageBlock.exportRoles" };
/** A namespace nobody named yet still reads as words, not an identifier. */
const humanize = (namespace: string) => namespace.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
export const useNamespaceLabel = () => {
  const { t } = useI18n();
  return (namespace: string) => {
    const key = NAMESPACE_LABEL[namespace];
    return key ? t(key) : humanize(namespace);
  };
};

/**
 * The project's folder is the truth; this block says where it is, who drives
 * git in it, where it is pushed, what travels in it, and whether the cache and
 * the folder agree. Actions are deliberate — a remote is a draft until saved.
 */
export function StorageBlock({ projectId, choosing }: { projectId: string; choosing: boolean }) {
  const { t, tx } = useI18n();
  const STATE = stateOf(t);
  const labelOf = useNamespaceLabel();
  const info = useStorageInfo(projectId);
  const status = useStorageStatus(projectId);
  const progress = useSyncProgress("storage.progress", projectId, status.data?.progress);
  const setFolder = useSetFolder(projectId);
  const setAutoCommit = useSetAutoCommit(projectId);
  const setExports = useSetExports(projectId);
  const sync = useSyncStorage(projectId);
  const rebuild = useRebuildStorage(projectId);
  const toast = useToast();
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const [picking, setPicking] = useState(false);

  const state = STATE[status.data?.state ?? "local"];
  const busy = setFolder.isPending || sync.isPending || rebuild.isPending || setExports.isPending || setAutoCommit.isPending;
  const git = info.data?.git ?? "none";
  const dir = info.data?.dir ?? null;

  const changeFolder = async () => {
    setPicking(true);
    const chosen = await pickDirectory(t("storageBlock.pickFolderTitle"), t("storageBlock.pickFolderButton"));
    setPicking(false);
    if (!chosen) return;
    setFolder.mutate(chosen, {
      onSuccess: (next) => toast({ body: <>{tx("storageBlock.movedToast", { dir: <span className="num">{next.dir ?? chosen}</span> })}</> }),
      onError: (error) => toast({ body: message(error) })
    });
  };

  const syncNow = () =>
    sync.mutate(undefined, {
      onSuccess: (next) =>
        toast({ body: <>{tx("storageBlock.syncedToast", { label: STATE[next.state].label, location: <span className="num">{next.location ?? ""}</span> })}</> }),
      onError: (error) => toast({ body: message(error) })
    });

  const rebuildNow = () => {
    setConfirmRebuild(false);
    rebuild.mutate(undefined, {
      onSuccess: ({ unkept }) =>
        toast({ body: unkept ? t("storageBlock.rebuiltUnkept", { what: [...(unkept.unread ? [t("storageBlock.unreadEdits")] : []), ...unkept.plugins.map(labelOf)].join(", "), at: unkept.at ?? "" }) : t("storageBlock.rebuiltToast") }),
      onError: (error) => toast({ body: message(error) })
    });
  };

  const toggleExport = (namespace: string, on: boolean) => {
    const current = info.data?.exports ?? [];
    const next = on ? [...new Set([...current, namespace])] : current.filter((n) => n !== namespace);
    setExports.mutate({ namespaces: next, shown: current }, { onError: (error) => toast({ body: message(error) }) });
  };
  const closed = info.data?.visibility === "public";
  const privates = (info.data?.exportable ?? []).filter((e) => e.private);
  const privateTicked = privates.filter((e) => info.data!.exports.includes(e.namespace));

  const shared = git === "shared";
  /** Of what waits, what starts by itself once the project has it; nothing private does in a person's checkout. */
  const joins = (info.data?.awaiting ?? []).filter((ns) => !shared && privates.some((e) => e.namespace === ns && !e.asks));
  const asked = (info.data?.awaiting ?? []).filter((ns) => !joins.includes(ns));
  const bound = git === "dedicated" ? (info.data?.remote ?? null) : null;
  const place = dataPlace(info.data, status.data?.state);
  // Without a remote there is nothing to be in step with but the folder, so that waits under More until it needs a look.
  const calm = !shared && !bound && (status.data?.state === "synced" || status.data?.state === "local" || !status.data);

  const stateLine = (
    <div>
      <div className="cfg-row stg-status" data-state={status.data?.state ?? "local"}>
        <span className="cfg-name">{calm ? t("storageBlock.folderSync") : <PlaceStatus place={place} when={status.data?.lastSyncAt} />}</span>
        <button type="button" className="btn btn-ghost stg-sync" disabled={busy || !dir} onClick={syncNow}>
          <Icon name="i-sync" size={13} />
          {sync.isPending || progress ? t("storageBlock.syncing") : t("storageBlock.syncNow")}
        </button>
      </div>
      {(calm || state.hintShown) && (
        <p className="meta-txt dense" style={{ marginTop: "var(--space-2)" }}>
          {status.data?.detail ? t("storageBlock.hintWithDetail", { hint: state.hint, detail: status.data.detail }) : state.hint}
        </p>
      )}
      <SyncActivity id={`storage:${projectId}`} progress={progress} trace={status.data?.trace} />
      {status.data?.state === "diverged" && (
        <div className="dangerbar" style={{ marginTop: "var(--space-3)" }}>
          <Icon className="b-mark" name="i-warn" size={15} />
          <p style={{ fontSize: 14, lineHeight: "var(--leading-dense)", color: "var(--fg-2)" }}>{t("storageBlock.divergedWarning")}</p>
        </div>
      )}
    </div>
  );

  return (
    <div className="storage-block place-detail">
      <PlaceSide side="here">
        <div className="cfg-row">
          <span className="cfg-name num stg-dir place-path" title={dir ?? ""}>
            {dir ?? t("storageBlock.noFolderYet")}
          </span>
          {dir && (
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => reveal(dir)}>
              {t(revealLabel())}
            </button>
          )}
          <button type="button" className="btn btn-ghost stg-change" disabled={busy || picking} onClick={() => void changeFolder()}>
            {picking ? t("storageBlock.choosing") : t("storageBlock.changeFolder")}
          </button>
        </div>
        <p className="meta-txt dense stg-origin">
          {git === "none" && t("storageBlock.originNone")}
          {git === "dedicated" && status.data?.state !== "error" && t("storageBlock.originDedicated")}
          {shared &&
            tx("storageBlock.originShared", {
              url: <span className="num">{info.data?.origin?.url ?? t("storageBlock.noRemote")}</span>,
              branch: <span className="num">{info.data?.origin?.branch ?? "—"}</span>
            })}
        </p>
        {info.data?.claimable && <ClaimRepository projectId={projectId} disabled={busy} exports={info.data.exports} />}
        {info.data && <HeldFiles projectId={projectId} held={info.data.heldBack} disabled={busy} />}
      </PlaceSide>

      {dir && (
        <PlaceSide side="remote">
          {shared ? (
            <p className="meta-txt dense">{t("storageBlock.sharedRemoteNote")}</p>
          ) : (
            <RemoteSection projectId={projectId} startChoosing={choosing} bound={bound} location={status.data?.location ?? null} failing={status.data?.state === "error"} disabled={busy} info={info.data ?? null} onToggle={toggleExport} />
          )}
          {!calm && stateLine}
        </PlaceSide>
      )}

      <PlaceMore kind="data">
        {(info.data?.exportable.length ?? 0) > 0 && (
          <div>
            <Eyebrow>{t("storageBlock.travelsLabel")}</Eyebrow>
            <div className="stack-2" style={{ marginTop: "var(--space-2)" }}>
              {info.data!.exportable.map((entry) => {
                const on = info.data!.exports.includes(entry.namespace);
                // A public remote never gets a private namespace, so it is not a choice there.
                const locked = busy || (entry.private && closed);
                return (
                  <label key={entry.namespace} className="cfg-row stg-export" style={{ cursor: locked ? "default" : "pointer" }} data-namespace={entry.namespace}>
                    <input type="checkbox" checked={on} disabled={locked} onChange={(e) => toggleExport(entry.namespace, e.target.checked)} />
                    <span className="cfg-name">{labelOf(entry.namespace)}</span>
                    <span className="meta-txt num">{entry.tables.length}</span>
                  </label>
                );
              })}
            </div>
            <p className="meta-txt dense" style={{ marginTop: "var(--space-2)" }}>
              {shared ? t("storageBlock.travelsNoteShared") : t("storageBlock.travelsNote")}
            </p>
            {!closed &&
              ([["storageBlock.travelsAwaitingNote", asked], ["storageBlock.travelsJoinsNote", joins]] as const).map(
                ([note, waiting]) =>
                  waiting.length > 0 && (
                    <p key={note} className="meta-txt dense stg-awaiting-note" style={{ marginTop: "var(--space-2)" }}>
                      {t(note, { what: waiting.map(labelOf).join(", ") })}
                    </p>
                  )
              )}
            {closed && privates.length > 0 ? (
              <p className="meta-txt dense stg-private-note" data-visibility="public" style={{ marginTop: "var(--space-2)" }}>
                {t("storageBlock.travelsPublicNote", { what: privates.map((e) => labelOf(e.namespace)).join(", ") })}
              </p>
            ) : (
              git !== "none" &&
              privateTicked.length > 0 && (
                <p className="meta-txt dense stg-private-note" style={{ marginTop: "var(--space-2)" }}>
                  {t("storageBlock.travelsPrivateNote", { what: privateTicked.map((e) => labelOf(e.namespace)).join(", ") })}
                </p>
              )
            )}
          </div>
        )}
        {shared && (
          <div className="cfg-row">
            <span className="cfg-name">{t("storageBlock.autoCommitLabel")}</span>
            <button
              type="button"
              className="switch stg-autocommit"
              role="switch"
              aria-checked={!!info.data?.autoCommit}
              aria-label={t("storageBlock.autoCommitAria")}
              disabled={busy}
              onClick={() => setAutoCommit.mutate(!info.data?.autoCommit, { onError: (error) => toast({ body: message(error) }) })}
            />
          </div>
        )}
        {calm && stateLine}
        <div className="row" style={{ gap: "var(--space-2)", flexWrap: "wrap" }}>
          {!confirmRebuild ? (
            <button type="button" className="btn btn-ghost stg-rebuild" disabled={busy || !dir} onClick={() => setConfirmRebuild(true)}>
              {rebuild.isPending ? t("storageBlock.rebuilding") : t("storageBlock.rebuildCache")}
            </button>
          ) : (
            <>
              <span className="meta-txt">{t("storageBlock.rebuildConfirm")}</span>
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={rebuildNow}>
                {t("storageBlock.rebuildYes")}
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => setConfirmRebuild(false)}>
                {t("storageBlock.cancel")}
              </button>
            </>
          )}
        </div>
      </PlaceMore>
    </div>
  );
}

/** False once the page is closed: closed while the folder was asked about, nothing goes out. */
function useStillHere() {
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  return here;
}

/** Nothing tells whose the folder's repository is, so the person does; it is spelled out first, for everything in it goes along. */
function ClaimRepository({ projectId, disabled, exports }: { projectId: string; disabled: boolean; exports: string[] }) {
  const { t } = useI18n();
  const toast = useToast();
  const labelOf = useNamespaceLabel();
  const claim = useClaimRepository(projectId);
  const [asking, setAsking] = useState(false);
  const [checking, setChecking] = useState(false);
  const busy = checking || claim.isPending;
  const check = usePushCheck(projectId, { enabled: asking, busy, data: true, exports });
  const here = useStillHere();
  const yes = async () => {
    setChecking(true);
    try {
      if (!(await check.again()).ready || !here.current) return;
    } catch (error) {
      return void toast({ body: message(error) });
    } finally {
      setChecking(false);
    }
    claim.mutate(undefined, { onSettled: () => setAsking(false), onError: (error) => toast({ body: message(error) }) });
  };
  if (!asking)
    return (
      <button type="button" className="btn btn-ghost stg-claim" style={{ marginTop: "var(--space-2)" }} disabled={disabled} onClick={() => setAsking(true)}>
        {t("storageBlock.claim")}
      </button>
    );
  return (
    <div className="stg-claiming" style={{ marginTop: "var(--space-2)" }}>
      <p className="meta-txt dense">{t("storageBlock.claimConfirm")}</p>
      {check.back.length > 0 && <p className="meta-txt dense cli-warn stg-claim-back">{t("storageBlock.claimBack", { what: check.back.map(labelOf).join(", ") })}</p>}
      {check.heldPrivate && <p className="meta-txt dense cli-warn">{t("places.conversationsEarlier")}</p>}
      {check.notice}
      <div className="row" style={{ gap: "var(--space-2)", marginTop: "var(--space-2)", flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn btn-secondary stg-claim-yes"
          disabled={disabled || busy || !check.ready}
          onClick={() => void yes()}
        >
          {claim.isPending ? t("storageBlock.claiming") : t("storageBlock.claimYes")}
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setAsking(false)}>
          {t("storageBlock.cancel")}
        </button>
      </div>
    </div>
  );
}

/** What someone else's change to a `.gitignore` would have put into the next commit. Nothing is ticked to begin with: a commit cannot be taken back from those who read it. */
function HeldFiles({ projectId, held: { asked, kept }, disabled }: { projectId: string; held: StorageInfo["heldBack"]; disabled: boolean }) {
  const { t } = useI18n();
  const toast = useToast();
  const settle = useSettleHeld(projectId);
  const [picked, setPicked] = useState<string[]>([]);
  const paths = asked.map((h) => h.path);
  const ticked = paths.filter((p) => picked.includes(p));
  const busy = disabled || settle.isPending;
  const say = (about: string[], to: "commit" | "keep" | "ask") =>
    settle.mutate({ paths: about, to }, { onSuccess: () => setPicked((now) => now.filter((p) => !about.includes(p))), onError: (error) => toast({ body: message(error) }) });
  return (
    <>
      {asked.length > 0 && (
        <div className="stack-2 stg-held" style={{ marginTop: "var(--space-3)" }}>
          <strong>{t("storageBlock.heldTitle")}</strong>
          <p className="meta-txt dense">{t("storageBlock.heldWhy")}</p>
          <div style={{ maxHeight: 220, overflowY: "auto" }}>
            {asked.map(({ path: p, count, some }) => (
              <label key={p} className="cfg-row stg-held-file" style={{ cursor: busy ? "default" : "pointer" }}>
                <input type="checkbox" checked={ticked.includes(p)} disabled={busy} onChange={(e) => setPicked(e.target.checked ? [...ticked, p] : ticked.filter((q) => q !== p))} />
                <span className="cfg-name num place-path" title={p}>
                  {p}
                </span>
                {some[0] !== p && <span className="meta-txt num place-path">{`${some.map((f) => f.slice(p.replace(/\/$/, "").length + 1)).join(", ")}${count > some.length ? ` … (${count})` : ""}`}</span>}
              </label>
            ))}
          </div>
          <div className="row" style={{ gap: "var(--space-2)", flexWrap: "wrap" }}>
            <button type="button" className="btn btn-secondary stg-held-keep" disabled={busy || ticked.length === asked.length} onClick={() => say(paths.filter((p) => !ticked.includes(p)), "keep")}>
              {t(ticked.length ? "storageBlock.heldKeepRest" : "storageBlock.heldKeepAll")}
            </button>
            <button type="button" className="btn btn-ghost stg-held-commit" disabled={busy || !ticked.length} onClick={() => say(ticked, "commit")}>
              {t("storageBlock.heldCommit")}
            </button>
          </div>
        </div>
      )}
      {kept.length > 0 && (
        <div className="cfg-row stg-kept">
          <span className="cfg-name meta-txt" title={kept.map((h) => h.path).join("\n")}>
            {t("storageBlock.heldKept", { files: kept.length > 3 ? `${kept.slice(0, 3).map((h) => h.path).join(", ")} … (${kept.length})` : kept.map((h) => h.path).join(", ") })}
          </span>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => say(kept.map((h) => h.path), "ask")}>
            {t("storageBlock.heldAsk")}
          </button>
        </div>
      )}
    </>
  );
}

/**
 * Where the project's own repository is pushed. A draft, not commit-on-keystroke:
 * a URL typed character by character would otherwise be seven remotes, and
 * publishing is not something to do by accident.
 */
function RemoteSection({
  projectId,
  startChoosing,
  bound,
  location,
  failing,
  disabled,
  info,
  onToggle
}: {
  projectId: string;
  startChoosing: boolean;
  bound: { provider: string; config: Record<string, unknown> } | null;
  location: string | null;
  failing: boolean;
  disabled: boolean;
  info: StorageInfo | null;
  onToggle: (namespace: string, on: boolean) => void;
}) {
  const { t, tx } = useI18n();
  const labelOf = useNamespaceLabel();
  const privates = (info?.exportable ?? []).filter((e) => e.private);
  const providers = useStorageProviders();
  const bind = useBindStorage(projectId);
  const unbind = useUnbindStorage(projectId);
  const toast = useToast();
  /** Null while the form follows the binding; once set, the draft is the user's. */
  const [edit, setEdit] = useState<{ provider: string; config: Record<string, unknown> } | null>(null);
  const [choosing, setChoosing] = useState(startChoosing);
  const keep = useSetLocalOnly(projectId);

  const boundId = bound?.provider ?? "";
  const boundConfig = bound?.config ?? {};
  const selected = edit?.provider ?? boundId;
  const config = edit?.config ?? boundConfig;
  const provider: StorageProviderView | undefined = providers.data?.find((p) => p.id === selected);
  const [checking, setChecking] = useState(false);
  const busy = disabled || checking || bind.isPending || unbind.isPending || keep.isPending;
  const dirty = !!edit && (edit.provider !== boundId || JSON.stringify(edit.config) !== JSON.stringify(boundConfig));
  /** A remote that needs an account is not configurable until it has one. */
  const connection = useStorageConnection(provider?.connection ? provider.id : undefined);
  const ready = !provider?.connection || connection.data?.connected === true;

  const choose = (id: string) => {
    const next = providers.data?.find((p) => p.id === id);
    setEdit({ provider: id, config: id === boundId ? { ...boundConfig } : defaultsOf((next?.schema ?? {}) as JsonSchema) });
  };

  const check = usePushCheck(projectId, { enabled: !!provider && ready && !!edit, busy, data: true, exports: info?.exports ?? [], to: JSON.stringify([selected, config]) });
  const here = useStillHere();

  const save = async () => {
    if (!edit || busy || !edit.provider) return;
    setChecking(true);
    try {
      if (!(await check.again()).ready || !here.current) return;
    } catch (error) {
      return void toast({ body: message(error) });
    } finally {
      setChecking(false);
    }
    bind.mutate(
      { providerId: edit.provider, config: edit.config },
      {
        onSuccess: (next) => {
          setEdit(null);
          setChoosing(false);
          toast({ body: <>{tx("storageBlock.publishedToast", { location: <span className="num">{next.location ?? edit.provider}</span> })}</> });
        },
        onError: (error) => toast({ body: message(error) })
      }
    );
  };

  const forget = () =>
    unbind.mutate(undefined, {
      onSuccess: () => {
        setEdit(null);
        toast({ body: t("storageBlock.forgotRemoteToast") });
      },
      onError: (error) => toast({ body: message(error) })
    });

  return (
    <div>
      {!bound && !choosing ? (
        <NoRemote kind="data" local={!!info?.localOnly.includes("data")} disabled={busy} onChoose={() => setChoosing(true)} onKeep={() => keep.mutate({ what: "data", on: true }, { onError: (error) => toast({ body: message(error) }) })} />
      ) : bound && !edit ? (
        <>
          <div className="cfg-row stg-remote">
            <span className="cfg-name num place-path">
              {location ?? providers.data?.find((p) => p.id === bound.provider)?.title ?? bound.provider}
            </span>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => choose(bound.provider)}>
              {t("storageBlock.changeRemote")}
            </button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={forget}>
              {unbind.isPending ? t("storageBlock.forgetting") : t("storageBlock.forgetRemote")}
            </button>
          </div>
          {!failing && (
            <p className="meta-txt dense" style={{ marginTop: "var(--space-2)" }}>
              {t("storageBlock.remoteBoundNote")}
            </p>
          )}
          {info?.visibility === "public" && privates.length > 0 && (
            <div className="dangerbar stg-public" style={{ marginTop: "var(--space-3)" }}>
              <Icon className="b-mark" name="i-warn" size={15} />
              <p style={{ fontSize: 14, lineHeight: "var(--leading-dense)", color: "var(--fg-2)" }}>
                {t("storageBlock.travelsPublicNote", { what: privates.map((e) => labelOf(e.namespace)).join(", ") })}
              </p>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="field">
            <label htmlFor="stgProvider">{t("storageBlock.remoteKindLabel")}</label>
            <select id="stgProvider" className="input" disabled={busy} value={selected} onChange={(e) => (e.target.value ? choose(e.target.value) : setEdit(null))}>
              <option value="">{t("storageBlock.noRemoteOption")}</option>
              {(providers.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
            <span className="meta-txt">{provider?.description ?? t("storageBlock.remoteDescFallback")}</span>
          </div>

          {provider?.connection && <ConnectionPanel provider={provider} />}

          {provider && ready && (
            <>
              {provider.browsable && <DestinationPicker provider={provider} onPick={(picked) => setEdit({ provider: selected, config: picked })} />}
              <div className="panel stack-3" style={{ marginTop: "var(--space-3)" }}>
                {(fieldsOf(provider.schema as JsonSchema) ?? []).map(([name, field]) => (
                  <SchemaField
                    key={name}
                    id="stg"
                    name={name}
                    schema={field}
                    disabled={busy}
                    value={config[name]}
                    onChange={(value) => setEdit({ provider: selected, config: { ...config, [name]: value } })}
                  />
                ))}
                {provider.connection && <p className="meta-txt dense">{t("storageBlock.travelWithProjectNote")}</p>}
                {/* Said before anything is pushed: conversations go only when ticked here. */}
                {privates.map((entry) => (
                  <div key={entry.namespace} className="stack-1 stg-include" data-namespace={entry.namespace}>
                    <label className="cfg-row" style={{ cursor: busy ? "default" : "pointer" }}>
                      <input type="checkbox" checked={info!.exports.includes(entry.namespace)} disabled={busy} onChange={(e) => onToggle(entry.namespace, e.target.checked)} />
                      <span className="cfg-name">{t("storageBlock.includePrivate", { what: labelOf(entry.namespace) })}</span>
                    </label>
                    <p className="meta-txt dense">{t("storageBlock.includePrivateNote")}</p>
                    {!entry.asks && info!.git === "dedicated" && info!.exports.includes(entry.namespace) && <p className="meta-txt dense">{t("storageBlock.includeEarlier")}</p>}
                  </div>
                ))}
                {check.heldPrivate && <p className="meta-txt dense cli-warn">{t("places.conversationsEarlier")}</p>}
                {check.notice}
              </div>
            </>
          )}

          <div className="row" style={{ gap: "var(--space-2)", marginTop: "var(--space-3)", flexWrap: "wrap" }}>
            <button type="button" className="btn btn-secondary stg-publish" disabled={!dirty || busy || !ready || !selected || !check.ready} onClick={() => void save()}>
              {bind.isPending ? t("storageBlock.publishing") : t("storageBlock.publishHere")}
            </button>
            {(edit || choosing) && (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => {
                  setEdit(null);
                  setChoosing(false);
                }}
              >
                {t("storageBlock.cancel")}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
