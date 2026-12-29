import type { Project } from "@tomradex/domain";
import { FilesBlock } from "~/components/files/FilesBlock";
import { Icon, type IconId } from "~/components/icons";
import { Collapse } from "~/components/ui/collapse";
import { useFilesInfo } from "~/lib/files";
import { useI18n, type MessageKey } from "~/lib/i18n";
import type { Place, PlaceKind } from "~/lib/places";
import { usePlaces } from "~/lib/usePlaces";
import { useRepoCheckouts, useRepos, useStorageConnection, useStorageInfo, useStorageProviders, useStorageStatus } from "~/lib/queries";
import { normalizeRemote } from "~/lib/remotes";
import { AccountSettingsLink } from "./destination";
import { PlaceStatus } from "./PlaceParts";
import { RepositoriesBlock } from "./RepositoriesBlock";
import { StorageBlock } from "./StorageBlock";

export const PLACE_WORDS: Record<PlaceKind, { icon: IconId; name: MessageKey }> = {
  data: { icon: "i-stack", name: "places.data" },
  code: { icon: "i-branch", name: "places.code" },
  files: { icon: "i-folder", name: "places.files" }
};

/** A remote as a person reads it, without its scheme or suffix. */
const shown = (remote: string) => normalizeRemote(remote).replace(/^https?:\/\//, "");

/**
 * Where the project's three things are: one row each, this computer beside the
 * remote, so what is missing is seen without opening anything. A row unfolds
 * into its own settings; one at a time.
 */
export function PlacesBlock({ project, open, choosing, onOpen, onSetUp }: { project: Project; open: PlaceKind | null; choosing: boolean; onOpen: (kind: PlaceKind | null) => void; onSetUp: () => void }) {
  const { t } = useI18n();
  const places = usePlaces(project.id);
  // This page is where the remote is asked; the badges elsewhere go by its answer.
  const status = useStorageStatus(project.id);
  const info = useStorageInfo(project.id);
  const files = useFilesInfo(project.id);
  const repos = useRepos(project.id).data ?? [];
  const checkouts = useRepoCheckouts().data ?? [];
  const github = useStorageProviders().data?.find((p) => p.id === "github" && p.connection);
  const account = useStorageConnection(github?.id).data;

  const unset = places.filter((p) => p.state === "unset" && p.kind !== "code");
  const folders = repos.flatMap((r) => checkouts.find((c) => c.remote === normalizeRemote(r.remote) && c.checkout)?.checkout ?? []);

  const sub = (kind: PlaceKind) =>
    kind === "code" ? t(repos.length === 0 ? "places.codeSubNone" : repos.length === 1 ? "places.codeSubOne" : "places.codeSubMany", { n: repos.length }) : t(kind === "data" ? "places.dataSub" : "places.filesSub");
  const here = (place: Place) => {
    if (place.kind !== "code") return (place.kind === "data" ? info.data?.dir : files.data?.dir) ?? (info.data ? t("places.noFolder") : "");
    return folders.length > 1 ? t("places.foldersMany", { n: folders.length }) : (folders[0] ?? "—");
  };
  const remote = (place: Place): string | null => {
    if (place.kind === "code") return repos.length === 1 && place.state !== "local" ? shown(repos[0]!.remote) : null;
    if (place.kind === "data") return info.data?.remote ? (status.data?.location ?? null) : null;
    return files.data?.remote ? files.data.status.location : null;
  };
  const note = (place: Place): string | null => (place.state === "unset" ? t("places.stateUnsetNote") : place.state === "carried" ? t("places.stateCarriedNote") : null);
  const syncedAt = (kind: PlaceKind) => (kind === "data" ? status.data?.lastSyncAt : kind === "files" ? files.data?.status.lastSyncAt : null);

  return (
    <>
      {unset.length > 0 && (
        <div className="place-note" data-testid="places-unset">
          <div className="place-note__text">
            <strong>{unset.length > 1 ? t("places.noteBoth") : t(unset[0]!.kind === "data" ? "places.noteData" : "places.noteFiles")}</strong>
            <span className="meta-txt">{t("places.noteWhy")}</span>
          </div>
          <button type="button" className="btn btn-primary places-set-up" onClick={onSetUp}>
            {t("places.setUp")}
          </button>
        </div>
      )}
      <div className="places">
        <div className="places__head" aria-hidden="true">
          <span>{t("places.columnWhat")}</span>
          <span>{t("places.columnHere")}</span>
          <span>{t("places.columnRemote")}</span>
        </div>
        {places.map((place) => {
          const { icon, name } = PLACE_WORDS[place.kind];
          const isOpen = open === place.kind;
          return (
            <div key={place.kind} className="places__item" data-place={place.kind} data-state={place.state}>
              <button type="button" className="places__row" aria-expanded={isOpen} onClick={() => onOpen(isOpen ? null : place.kind)}>
                <span className="places__what">
                  <Icon name={icon} size={15} />
                  <span>
                    <strong>{t(name)}</strong>
                    <span className="meta-txt">{sub(place.kind)}</span>
                  </span>
                </span>
                <span className="places__cell">
                  <span className="place-path num is-folder" title={here(place)}><bdi dir="ltr">{here(place)}</bdi></span>
                </span>
                <span className="places__cell">
                  {remote(place) && <span className="place-path num is-remote" title={remote(place)!}>{remote(place)}</span>}
                  <PlaceStatus place={place} when={syncedAt(place.kind)} />
                  {note(place) && <span className="meta-txt">{note(place)}</span>}
                </span>
                <Icon className="places__chev" name="i-chev" size={14} />
              </button>
              <Collapse open={isOpen} className="places__detail">
                <PlaceDetail kind={place.kind} projectId={project.id} choosing={isOpen && choosing} />
              </Collapse>
            </div>
          );
        })}
      </div>
      {github && account?.connected && account.label && (
        <div className="row place-account">
          <span className="meta-txt">{t("places.account", { account: account.label })}</span>
          <AccountSettingsLink />
        </div>
      )}
    </>
  );
}

function PlaceDetail({ kind, projectId, choosing }: { kind: PlaceKind; projectId: string; choosing: boolean }) {
  return kind === "data" ? <StorageBlock projectId={projectId} choosing={choosing} /> : kind === "code" ? <RepositoriesBlock projectId={projectId} /> : <FilesBlock projectId={projectId} choosing={choosing} />;
}

/** The three in short, on the overview: each leads to its row. */
export function PlacesSummary({ projectId, onOpen }: { projectId: string; onOpen: (kind: PlaceKind) => void }) {
  const { t } = useI18n();
  return (
    <div className="places places--short">
      {usePlaces(projectId).map((place) => (
        <button key={place.kind} type="button" className="places__line" data-place={place.kind} onClick={() => onOpen(place.kind)}>
          <Icon name={PLACE_WORDS[place.kind].icon} size={14} />
          <span className="places__name">{t(PLACE_WORDS[place.kind].name)}</span>
          <PlaceStatus place={place} />
          <Icon className="places__chev" name="i-chev" size={13} />
        </button>
      ))}
    </div>
  );
}
