import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { useCanGoBack, useRouter, useSearch } from "@tanstack/react-router";
import { isNotePath } from "@tomradex/notes/syntax";
import { Icon } from "~/components/icons";
import { useWorkspace } from "~/components/workspace/context";
import { Surface } from "~/lib/analytics";
import { nameOf, parentOf, useFileConflicts, useFilesStatus, useFileVersion } from "~/lib/files";
import { useI18n } from "~/lib/i18n";
import { hits } from "~/lib/keybindings";
import { lastSaves } from "~/lib/notes";
import { FileView } from "./FileView";
import { PinnedVersion } from "./FilesRegion";

/** A window that holds one file: its name, and the file. A link in it is followed in place. */
export function FileWindow({ path }: { path: string }) {
  const { t } = useI18n();
  const projectId = useWorkspace().project.id;
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const search = useSearch({ strict: false }) as { id?: string; v?: string };
  const pinned = search.id && search.v ? { fileId: search.id, versionId: search.v } : null;
  const version = useFileVersion(projectId, pinned);
  const status = useFilesStatus(projectId);
  const conflicts = useFileConflicts(projectId, (status.data?.conflicts ?? 0) > 0);
  const shown = pinned ? (version.data?.path ?? "") : path;
  const name = nameOf(shown);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (name) document.title = name;
  }, [name]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const lenientCtrl = !(document.activeElement as HTMLElement | null)?.isContentEditable;
      if (e.defaultPrevented || document.documentElement.classList.contains("overlay-open") || !hits(e, "closeTab", { lenientCtrl })) return;
      e.preventDefault();
      // The editor goes first, so a save that is refused still finds a page to keep its copy with.
      flushSync(() => setClosing(true));
      void lastSaves.landed().then(() => window.close());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const view = <FileView key={path} projectId={projectId} path={path} conflict={conflicts.data?.find((c) => c.path === path) ?? null} />;
  return (
    <div className="app file-window" data-testid="file-window" data-path={shown}>
      <header className="titlebar">
        {canGoBack && (
          <button type="button" className="btn btn-icon no-drag" aria-label={t("files.windowBack")} title={t("files.windowBack")} onClick={() => router.history.back()}>
            <Icon name="i-back" size={15} />
          </button>
        )}
        <span className="file-window-name" title={shown}>{name}</span>
        <span className="file-window-dir meta-txt">{parentOf(shown)}</span>
      </header>
      <section className="board-region files-region">
        <div className="files-body">
          {closing ? null : pinned ? <PinnedVersion projectId={projectId} ref={pinned} /> : isNotePath(path) ? <Surface feature="notes.editor">{view}</Surface> : view}
        </div>
      </section>
    </div>
  );
}
