import { useState } from "react";
import type { FilesBackendView } from "@tomradex/files";
import { Icon } from "~/components/icons";
import { SchemaField, defaultsOf, fieldsOf, type JsonSchema } from "~/components/ui/schema-form";
import { ConnectionPanel, DestinationPicker, message, type RemoteApi } from "~/components/projects/destination";
import { useBindFiles, useBrowseFiles, useConnectFiles, useDisconnectFiles, useDraftFiles, useFilesBackends, useFilesConnection, useFilesInfo, useFilesStatus, useSignInFiles, useSyncFiles, useUnbindFiles } from "~/lib/files";
import { useI18n } from "~/lib/i18n";
import { filesPlace } from "~/lib/places";
import { useSetLocalOnly, useStorageInfo } from "~/lib/queries";
import { reveal, revealLabel } from "~/lib/shell";
import { useToast } from "~/lib/toast";
import { hintOf, stateOf } from "./state";
import { SyncActivity } from "~/components/ui/SyncActivity";
import { useSyncProgress } from "~/lib/syncProgress";
import { SyncPolicySettings, SyncScopeSummary } from "./SyncPolicy";
import { AgentPolicySettings } from "./AgentPolicy";
import { NoRemote, PlaceMore, PlaceSide, PlaceStatus } from "~/components/projects/PlaceParts";

const filesRemoteApi: RemoteApi = {
  useConnection: useFilesConnection,
  useConnect: useConnectFiles,
  useSignIn: useSignInFiles,
  useDisconnect: useDisconnectFiles,
  useBrowse: useBrowseFiles,
  useDraft: useDraftFiles
};

/**
 * Where a project's files live on this machine, where they are shared, and
 * how the two stand. The remote is a draft until saved: sharing a folder of
 * documents is not something to do by accident.
 */
export function FilesBlock({ projectId, choosing }: { projectId: string; choosing: boolean }) {
  const { t } = useI18n();
  const STATE = stateOf(t);
  const info = useFilesInfo(projectId);
  const storage = useStorageInfo(projectId);
  const status = useFilesStatus(projectId);
  const progress = useSyncProgress("files.progress", projectId, status.data?.progress);
  const sync = useSyncFiles(projectId);
  const toast = useToast();
  const state = STATE[status.data?.state ?? "local"];
  const dir = info.data?.dir ?? null;

  const syncNow = () =>
    sync.mutate(undefined, {
      onSuccess: (next) => toast({ body: t("files.syncedToast", { label: STATE[next.state].label.toLowerCase() }) }),
      onError: (error) => toast({ body: message(error) })
    });

  const bound = info.data?.remote ?? null;
  const place = filesPlace(info.data, storage.data, status.data);
  // Kept here with nothing wrong: there is no remote to be in step with.
  const calm = !bound && (status.data?.state === "local" || status.data?.state === "synced" || !status.data);
  const hint = status.data?.detail ? t("files.hintWithDetail", { hint: hintOf(t, state, status.data), detail: status.data.detail }) : hintOf(t, state, status.data);

  return (
    <div className="storage-block files-block place-detail">
      <PlaceSide side="here">
        <div className="cfg-row">
          <span className="cfg-name num place-path" title={dir ?? ""}>
            {dir ?? t("files.stateUnavailableHint")}
          </span>
          {dir && (
            <button type="button" className="btn btn-ghost" onClick={() => reveal(dir)}>
              {t(revealLabel())}
            </button>
          )}
        </div>
        <p className="meta-txt dense">{t("files.folderNote")}</p>
      </PlaceSide>

      {dir && (
        <PlaceSide side="remote">
          <RemoteSection projectId={projectId} startChoosing={choosing} bound={bound} local={!!storage.data?.localOnly.includes("files")} location={status.data?.location ?? null} disabled={sync.isPending} />
          {calm ? (
            status.data?.versionless && <p className="meta-txt dense files-status" data-state={status.data.state}>{hint}</p>
          ) : (
            <div>
              <div className="cfg-row files-status" data-state={status.data?.state ?? "local"}>
                <span className="cfg-name">
                  <PlaceStatus place={place} when={status.data?.lastSyncAt} />
                </span>
                <button type="button" className="btn btn-ghost files-sync" disabled={sync.isPending} onClick={syncNow}>
                  <Icon name="i-sync" size={13} />
                  {sync.isPending ? t("files.syncing") : t("files.syncNow")}
                </button>
              </div>
              {place.state !== "synced" && (
                <p className="meta-txt dense" style={{ marginTop: "var(--space-2)" }}>
                  {hint}
                </p>
              )}
              <SyncActivity id={`files:${projectId}`} progress={progress} trace={status.data?.trace} />
            </div>
          )}
          {!!status.data?.elsewhere?.length && (
            <p className="meta-txt dense files-elsewhere" style={{ color: "var(--danger)" }}>
              {t("files.elsewhere", { folders: status.data.elsewhere.join(", ") })}
            </p>
          )}
        </PlaceSide>
      )}

      {dir && (
        <PlaceMore kind="files">
          <SyncPolicySettings projectId={projectId} />
          <AgentPolicySettings projectId={projectId} />
        </PlaceMore>
      )}
    </div>
  );
}

function RemoteSection({ projectId, startChoosing, bound, local, location, disabled }: { projectId: string; startChoosing: boolean; bound: { backend: string; config: Record<string, unknown> } | null; local: boolean; location: string | null; disabled: boolean }) {
  const { t } = useI18n();
  const backends = useFilesBackends();
  const bind = useBindFiles(projectId);
  const unbind = useUnbindFiles(projectId);
  const toast = useToast();
  /** Null while the form follows the binding; once set, the draft is the user's. */
  const [edit, setEdit] = useState<{ backend: string; config: Record<string, unknown> } | null>(null);
  const [choosing, setChoosing] = useState(startChoosing);
  const keep = useSetLocalOnly(projectId);

  // The local backend is the absence of a remote; the picker offers the others.
  const remotes = (backends.data ?? []).filter((b) => b.id !== "local");
  const boundId = bound?.backend ?? "";
  const boundConfig = bound?.config ?? {};
  const selected = edit?.backend ?? boundId;
  const config = edit?.config ?? boundConfig;
  const backend: FilesBackendView | undefined = remotes.find((b) => b.id === selected);
  const busy = disabled || bind.isPending || unbind.isPending || keep.isPending;
  const dirty = !!edit && (edit.backend !== boundId || JSON.stringify(edit.config) !== JSON.stringify(boundConfig));
  const connection = useFilesConnection(backend?.connection ? backend.id : undefined);
  const ready = !backend?.connection || connection.data?.connected === true;

  const choose = (id: string) => {
    const next = remotes.find((b) => b.id === id);
    setEdit({ backend: id, config: id === boundId ? { ...boundConfig } : { ...defaultsOf((next?.schema ?? {}) as JsonSchema), ...(id === "github" ? { directory: "project-files" } : {}) } });
  };

  const save = () => {
    if (!edit || busy || !edit.backend) return;
    bind.mutate(
      { backendId: edit.backend, config: edit.config },
      {
        onSuccess: (next) => {
          setEdit(null);
          setChoosing(false);
          toast({ body: t("files.sharedToast", { location: next.location ?? edit.backend }) });
        },
        onError: (error) => toast({ body: message(error) })
      }
    );
  };

  const stop = () =>
    unbind.mutate(undefined, {
      onSuccess: () => {
        setEdit(null);
        toast({ body: t("files.stoppedToast") });
      },
      onError: (error) => toast({ body: message(error) })
    });

  return (
    <div>
      {!bound && !choosing ? (
        <NoRemote kind="files" local={local} disabled={busy} onChoose={() => setChoosing(true)} onKeep={() => keep.mutate({ what: "files", on: true }, { onError: (error) => toast({ body: message(error) }) })} />
      ) : bound && !edit ? (
        <>
          <div className="cfg-row files-remote">
            <span className="cfg-name num place-path">
              {location ?? remotes.find((b) => b.id === bound.backend)?.title ?? bound.backend}
            </span>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => choose(bound.backend)}>
              {t("files.changeRemote")}
            </button>
            <button type="button" className="btn btn-ghost files-unbind" disabled={busy} onClick={stop}>
              {unbind.isPending ? t("files.stopping") : t("files.stopSharing")}
            </button>
          </div>
          <p className="meta-txt dense" style={{ marginTop: "var(--space-2)" }}>
            {t("files.sharedNote")}
          </p>
        </>
      ) : (
        <>
          <div className="field">
            <label htmlFor="filesBackend">{t("files.whereShared")}</label>
            <select id="filesBackend" className="input" disabled={busy} value={selected} onChange={(e) => (e.target.value ? choose(e.target.value) : setEdit(null))}>
              <option value="">{t("files.noneOption")}</option>
              {remotes.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </select>
            <span className="meta-txt">{backend?.description ?? t("files.backendDescFallback")}</span>
          </div>

          {backend?.connection && <ConnectionPanel provider={backend} api={filesRemoteApi} />}

          {backend && ready && (
            <>
              {backend.browsable && <DestinationPicker provider={backend} api={filesRemoteApi} onPick={(picked) => setEdit({ backend: selected, config: { ...config, ...picked, ...(selected === boundId && selected === "github" ? { directory: config.directory ?? "" } : {}) } })} />}
              <div className="panel stack-3" style={{ marginTop: "var(--space-3)" }}>
                {bound && selected === boundId && (config.directory ?? "") !== (boundConfig.directory ?? "") && <p className="meta-txt dense" role="status">{t("files.syncScopeChange", { from: String(boundConfig.directory || t("files.remoteRoot")), to: String(config.directory || t("files.remoteRoot")) })}</p>}
                {(fieldsOf(backend.schema as JsonSchema) ?? []).map(([name, field]) => (
                  <SchemaField key={name} id="files" name={name} schema={field} disabled={busy} value={config[name]} onChange={(value) => setEdit({ backend: selected, config: { ...config, [name]: value } })} />
                ))}
                <p className="meta-txt dense">{t("files.travelNote")}</p>
              </div>
            </>
          )}

          <div className="row" style={{ gap: "var(--space-2)", marginTop: "var(--space-3)", flexWrap: "wrap" }}>
            {!bound && selected && <SyncScopeSummary projectId={projectId} binding />}
            <button type="button" className="btn btn-secondary files-bind" disabled={!dirty || busy || !ready || !selected} onClick={save}>
              {bind.isPending ? t("files.sharingBusy") : t("files.shareHere")}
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
                {t("files.cancel")}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
