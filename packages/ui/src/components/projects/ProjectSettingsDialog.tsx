import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ClosedWindow, Project } from "@tomradex/domain";
import { Icon, type IconId } from "~/components/icons";
import { Dialog, DialogBody, DialogFoot, DialogHead } from "~/components/ui/dialog";
import { Eyebrow, Num, SectionHead, Tag } from "~/components/ui/atoms";
import { agoLabel, isTicket, provenanceOf } from "~/lib/domain";
import { confirmationMatches } from "~/lib/confirmation";
import { useI18n, type MessageKey } from "~/lib/i18n";
import { closedWindowOf, wholeOrNull, withClosedWindow } from "~/lib/closedWindow";
import { useAllItems, useBoards, useLabels, useRemoveProject, useSaveSettings, useSettings, useStorageInfo, useUpdateProject, useViews } from "~/lib/queries";
import { AutosaveInput } from "~/components/ui/AutosaveInput";
import { PlacesBlock, PlacesSummary } from "./PlacesBlock";
import { SetupFace } from "./SetupFace";
import { useForgetLessons, useLessons, useMemoryWaiting } from "~/lib/memory";
import { LessonsBlock } from "./LessonsBlock";
import { waitsFor } from "./MemoryReview";
import { RulesBlock } from "./RulesBlock";
import { RolesBlock } from "./RolesBlock";
import { PickupBlock } from "./PickupBlock";
import { ReviewBlock } from "./ReviewBlock";
import { BriefBlock } from "./BriefBlock";
import { errorSpec, useToast } from "~/lib/toast";
import { keyLabel } from "~/lib/keybindings";
import { isCommitKey } from "~/lib/keys";
import { countNeeds, type PlaceKind } from "~/lib/places";
import { usePlaces } from "~/lib/usePlaces";
import { logQuietly } from "~/lib/api";
import { useReportOpen } from "~/lib/analytics";

type T = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** What the project holds, counted off its own rows so the sheet can never
 *  claim a number the workspace disagrees with. */
interface Facts {
  workstreams: number;
  views: number;
  issues: number;
  open: number;
  epics: number;
  aiWrites: number;
  locked: number;
  labels: number;
  lastWrite: number | null;
}

/** The same query keys the workspace uses, so opening this sheet over a project
 *  already on screen costs nothing. */
function useFacts(projectId: string): Facts {
  const boards = useBoards(projectId);
  const views = useViews(projectId);
  const items = useAllItems(projectId);
  const labels = useLabels(projectId);
  return useMemo(() => {
    const all = items.data ?? [];
    const tickets = all.filter(isTicket);
    return {
      workstreams: (boards.data ?? []).length,
      views: (views.data ?? []).length,
      issues: tickets.length,
      open: tickets.filter((i) => i.status !== "done" && i.status !== "cancelled").length,
      epics: all.length - tickets.length,
      aiWrites: tickets.filter((i) => provenanceOf(i) === "ai").length,
      locked: tickets.filter((i) => provenanceOf(i) === "locked").length,
      labels: (labels.data ?? []).length,
      lastWrite: all.length ? Math.max(...all.map((i) => i.updatedAt)) : null
    };
  }, [boards.data, views.data, items.data, labels.data]);
}

const countPhrase = (t: T, n: number, oneKey: MessageKey, manyKey: MessageKey) => t(n === 1 ? oneKey : manyKey, { n });

/**
 * A project is the container, not the work: human-managed, outside the oplog,
 * and the one entity undo does not reach. So this sheet edits the fields a human
 * owns, states what the container holds, and keeps the delete behind a second
 * face that asks for the name in writing.
 *
 * One Dialog, two faces — one focus trap, one scrim, and Escape on the
 * confirmation lands back on the settings rather than out of the sheet.
 */
export function ProjectSettingsDialog({
  project,
  projects,
  onOpenChange,
  onDeleted,
  section
}: {
  /** The project to configure; `null` closes the sheet. Look it up live — the
   *  delete unmounts the sheet by taking its subject away. */
  project: Project | null;
  /** Every project on this machine: the last one going says so. */
  projects: Project[];
  onOpenChange: (open: boolean) => void;
  /** Ran after the delete lands: leave the project, or render a dead route. */
  onDeleted?: (project: Project) => void;
  /** Opens on one of the project's places — the assistant sends you to its repositories when a workstream has no checkout here. */
  section?: ProjectSettingsSection;
}) {
  useReportOpen("project.settings", project !== null);
  const { t } = useI18n();
  const [face, setFace] = useState<"settings" | "setup" | "delete">("settings");
  const confirming = face === "delete";
  const [active, setActive] = useState<ProjectSettingsPane>("overview");
  /** The row of Storage & sync that is unfolded. */
  const [place, setPlace] = useState<PlaceKind | null>(null);
  /** Its remote's form is open from the start: setting up led here to name one. */
  const [choosing, setChoosing] = useState(false);
  const openPlace = (kind: PlaceKind | null, choose = false) => {
    setChoosing(choose);
    setActive("storage");
    setPlace(kind);
  };

  // Each opening starts anew: on the overview, or on the place it was opened for.
  const id = project?.id ?? null;
  useEffect(() => {
    if (!id) return;
    setFace("settings");
    if (section) openPlace(section === "files" ? "files" : "code");
    else {
      setActive("overview");
      setPlace(null);
    }
  }, [id, section]);

  // `open`, not a `null` return: the shared Dialog hands focus back to whatever
  // opened it on the open -> false transition, and a sheet that closes by
  // unmounting never gives it one.
  return (
    <Dialog
      open={!!project}
      // On a second face, Escape and the close button step back rather
      // than out: nothing destructive is one keystroke away, and nothing is lost
      // by asking again.
      onOpenChange={(open) => {
        if (!open && face !== "settings") return setFace("settings");
        onOpenChange(open);
      }}
      label={
        project
          ? confirming
            ? t("projectSettingsDialog.dialogLabelDelete", { name: project.name })
            : t("projectSettingsDialog.dialogLabelSettings", { name: project.name })
          : t("projectSettingsDialog.dialogLabelFallback")
      }
      className="sheet-project-settings"
    >
      {project &&
        (confirming ? (
          <DeleteFace
            key={project.id}
            project={project}
            last={projects.length <= 1}
            onCancel={() => setFace("settings")}
            onDeleted={() => {
              setFace("settings");
              onOpenChange(false);
              onDeleted?.(project);
            }}
          />
        ) : face === "setup" ? (
          <SetupFace
            key={project.id}
            project={project}
            onLeave={() => setFace("settings")}
            onOwn={(kind) => {
              setFace("settings");
              openPlace(kind, true);
            }}
          />
        ) : (
          <SettingsFace
            key={project.id}
            project={project}
            active={active}
            onActive={(pane) => {
              setActive(pane);
              setPlace(null);
            }}
            place={place}
            choosing={choosing}
            onPlace={(kind) => openPlace(kind)}
            onClose={() => onOpenChange(false)}
            onSetUp={() => setFace("setup")}
            onRequestDelete={() => setFace("delete")}
          />
        ))}
    </Dialog>
  );
}

type ProjectSettingsPane = "overview" | "storage" | "brief" | "rules" | "lessons" | "roles" | "pickup" | "review" | "closed" | "lifecycle";
export type ProjectSettingsSection = "repositories" | "files";

/** What the closed-days switch turns on with. */
const DEFAULT_CLOSED_DAYS = 30;

interface ProjectPane {
  id: ProjectSettingsPane;
  label: string;
  /** What waits for the person there. */
  badge?: number;
  icon: IconId;
  render: () => ReactNode;
}

function SettingsFace({ project, active, onActive, place, choosing, onPlace, onClose, onSetUp, onRequestDelete }: {
  project: Project;
  active: ProjectSettingsPane;
  onActive: (pane: ProjectSettingsPane) => void;
  place: PlaceKind | null;
  choosing: boolean;
  onPlace: (kind: PlaceKind | null) => void;
  onClose: () => void;
  onSetUp: () => void;
  onRequestDelete: () => void;
}) {
  const { t, tx } = useI18n();
  const update = useUpdateProject();
  const toast = useToast();
  const facts = useFacts(project.id);
  const needs = countNeeds(usePlaces(project.id));
  const waiting = useMemoryWaiting(project.id).data ?? [];
  const lessonsDue = useLessons(project.id).data?.lessons.filter((lesson) => lesson.due).length ?? 0;
  const settings = useSettings();
  const saveSettings = useSaveSettings({ reportErrors: false });
  const closed = closedWindowOf(settings.data, project.id);
  const archived = project.archived;

  // Nothing here waits for a Save: each field is written as it is left, and only a refusal is worth a word.
  // Said from the promise, so also when the sheet closed over the save.
  const refused = (err: unknown): never => {
    toast(errorSpec(err));
    throw err;
  };
  const save = (patch: { name?: string; description?: string | null; archived?: boolean }) => update.mutateAsync({ id: project.id, patch }).catch(refused);
  /** What was sent and not yet answered: the next change builds on it, not on what it is about to replace. */
  const closedSent = useRef<ClosedWindow | null>(null);
  const saveClosed = (change: (now: ClosedWindow) => Partial<ClosedWindow>) => {
    if (!settings.data) return Promise.resolve();
    const now = closedSent.current ?? closed;
    const next = { ...now, ...change(now) };
    closedSent.current = next;
    return saveSettings
      .mutateAsync(withClosedWindow(settings.data, project.id, next) as typeof settings.data)
      .catch(refused)
      .finally(() => {
        if (closedSent.current === next) closedSent.current = null;
      });
  };

  const groups: { id: string; label?: string; panes: ProjectPane[] }[] = [
    {
      id: "project",
      label: t("projectSettingsDialog.groupProject"),
      panes: [
        {
          id: "overview",
          label: t("projectSettingsDialog.overviewLabel"),
          icon: "i-panel",
          render: () => (
            <>
              <SectionHead title={t("projectSettingsDialog.overviewLabel")}>{t("projectSettingsDialog.overviewLede")}</SectionHead>
              <div className="project-settings-fields">
                <div className="field">
                  <label htmlFor="psName">{t("projectSettingsDialog.projectNameLabel")}</label>
                  <AutosaveInput id="psName" value={project.name} onSave={(name) => save({ name })} />
                </div>
                <div className="field">
                  <label htmlFor="psDesc">{t("projectSettingsDialog.descriptionLabel")}</label>
                  <AutosaveInput id="psDesc" allowEmpty placeholder={t("projectSettingsDialog.descriptionPlaceholder")} value={project.description ?? ""} onSave={(next) => save({ description: next || null })} />
                </div>
              </div>
              <div className="project-settings-section stack-2">
                <Eyebrow>{t("places.label")}</Eyebrow>
                <PlacesSummary projectId={project.id} onOpen={onPlace} />
              </div>
              <dl className="project-settings-section project-facts">
                <dt>{t("projectSettingsDialog.issueKeyPrefixLabel")}</dt>
                <dd>
                  <span className="num" id="psPrefix">{project.keyPrefix}</span> <span className="meta-txt">{t("projectSettingsDialog.keyPrefixFixed")}</span>
                </dd>
                <dt>{t("projectSettingsDialog.projectIdLabel")}</dt>
                <dd>
                  <span className="num" id="psId">{project.id}</span>
                  <button type="button" className="btn btn-icon" title={t("projectSettingsDialog.copyId")} aria-label={t("projectSettingsDialog.copyId")}
                    onClick={() => void navigator.clipboard?.writeText(project.id).then(() => toast({ body: t("projectSettingsDialog.copiedId") })).catch(logQuietly("clipboard"))}>
                    <Icon name="i-copy" size={13} />
                  </button>
                </dd>
                <dt>{t("projectSettingsDialog.whatProjectHolds")}</dt>
                <dd>
                  {tx("projectSettingsDialog.holdsSummary", {
                    workstreams: <Num>{facts.workstreams}</Num>, views: <Num>{facts.views}</Num>, issues: <Num>{facts.issues}</Num>, open: <Num>{facts.open}</Num>,
                    epicsClause: facts.epics > 0 ? tx("projectSettingsDialog.epicsClause", { n: <Num>{facts.epics}</Num> }) : "",
                    labels: <Num>{facts.labels}</Num>, lastWriteClause: facts.lastWrite ? tx("projectSettingsDialog.lastWriteClause", { when: <Num>{agoLabel(facts.lastWrite)}</Num> }) : ""
                  })}
                </dd>
              </dl>
            </>
          )
        },
        {
          id: "storage",
          label: t("places.label"),
          icon: "i-sync",
          badge: needs,
          render: () => <><SectionHead title={t("places.label")}>{t("places.lede")}</SectionHead><PlacesBlock project={project} open={place} choosing={choosing} onOpen={onPlace} onSetUp={onSetUp} /></>
        }
      ]
    },
    {
      id: "agents",
      label: t("projectSettingsDialog.groupAgents"),
      panes: [
        {
          id: "brief",
          label: t("projectBrief.label"),
          icon: "i-file",
          badge: waiting.filter(waitsFor("brief")).length,
          render: () => <><SectionHead title={t("projectBrief.label")}>{t("projectBrief.lede")}</SectionHead><BriefBlock projectId={project.id} /></>
        },
        {
          id: "rules",
          label: t("projectRules.label"),
          icon: "i-pen",
          badge: waiting.filter(waitsFor("rules")).length,
          render: () => <><SectionHead title={t("projectRules.label")}>{t("projectRules.lede")}</SectionHead><RulesBlock projectId={project.id} /></>
        },
        {
          id: "lessons",
          label: t("lessons.label"),
          icon: "i-file",
          badge: waiting.filter(waitsFor("lessons")).length + lessonsDue,
          render: () => <><SectionHead title={t("lessons.label")}>{t("lessons.lede")}</SectionHead><LessonsBlock projectId={project.id} /></>
        },
        {
          id: "roles",
          label: t("roles.label"),
          icon: "i-tag",
          render: () => <><SectionHead title={t("roles.label")}>{t("roles.lede")}</SectionHead><RolesBlock projectId={project.id} /></>
        },
        {
          id: "pickup",
          label: t("pickup.label"),
          icon: "i-inbox",
          render: () => <><SectionHead title={t("pickup.label")}>{t("pickup.lede")}</SectionHead><PickupBlock projectId={project.id} onLeave={onClose} /></>
        },
        {
          id: "review",
          label: t("codeLink.projectReviewLabel"),
          icon: "i-eye",
          render: () => <><SectionHead title={t("codeLink.projectReviewLabel")}>{t("codeLink.projectReviewLede")}</SectionHead><ReviewBlock projectId={project.id} /></>
        }
      ]
    },
    {
      id: "board",
      label: t("projectSettingsDialog.groupBoard"),
      panes: [
        {
          id: "closed",
          label: t("projectSettingsDialog.closedLabel"),
          icon: "i-board",
          render: () => (
            <>
              <SectionHead title={t("projectSettingsDialog.closedLabel")}>{t("projectSettingsDialog.closedLede")}</SectionHead>
              <div className="project-settings-fields">
                <div className="field">
                  <label htmlFor="psClosedLimit">{t("projectSettingsDialog.closedLimitLabel")}</label>
                  <AutosaveInput
                    id="psClosedLimit"
                    allowEmpty
                    className="input num"
                    type="number"
                    min={1}
                    placeholder={t("projectSettingsDialog.closedLimitPlaceholder")}
                    value={closed.limit === null ? "" : String(closed.limit)}
                    onSave={(next) => saveClosed(() => ({ limit: wholeOrNull(next) }))}
                  />
                  <span className="meta-txt">{t("projectSettingsDialog.closedLimitNote")}</span>
                </div>
                <div className="field">
                  <div className="cfg-row">
                    <span className="cfg-name">{t("projectSettingsDialog.closedDaysLabel")}</span>
                    <button
                      type="button"
                      className="switch"
                      role="switch"
                      aria-checked={closed.days !== null}
                      aria-label={t("projectSettingsDialog.closedDaysAria")}
                      onClick={() => void saveClosed((now) => ({ days: now.days === null ? DEFAULT_CLOSED_DAYS : null })).catch(() => {})}
                    />
                  </div>
                  {closed.days !== null && (
                    <AutosaveInput
                      id="psClosedDays"
                      className="input num"
                      type="number"
                      min={1}
                      aria-label={t("projectSettingsDialog.closedDaysInput")}
                      value={String(closed.days)}
                      onSave={(next) => saveClosed(() => ({ days: wholeOrNull(next) ?? 1 }))}
                    />
                  )}
                  <span className="meta-txt">{t("projectSettingsDialog.closedDaysNote")}</span>
                </div>
              </div>
              <p className="meta-txt dense project-settings-section">{t("projectSettingsDialog.closedReach")}</p>
            </>
          )
        }
      ]
    },
    {
      id: "end",
      panes: [
        {
          id: "lifecycle",
          label: t("projectSettingsDialog.lifecycleLabel"),
          icon: "i-archive",
          render: () => (
            <>
              <SectionHead title={t("projectSettingsDialog.lifecycleLabel")}>{t("projectSettingsDialog.lifecycleLede")}</SectionHead>
              <div className="project-settings-section project-settings-copy">
                <Eyebrow>{t("projectSettingsDialog.archiveLabel")}</Eyebrow>
                <div className="cfg-row">
                  <Icon name={archived ? "i-archive" : "i-stack"} size={15} style={{ color: archived ? "var(--meta)" : "var(--accent)" }} />
                  <span className="cfg-name">{archived ? t("projectSettingsDialog.archived") : t("projectSettingsDialog.active")}</span>
                  <button type="button" className="switch" role="switch" aria-checked={archived} aria-label={t("projectSettingsDialog.archiveAria")} disabled={update.isPending} onClick={() => void save({ archived: !archived }).catch(() => {})} />
                </div>
                <p className="meta-txt dense">{t("projectSettingsDialog.archiveNote")}</p>
              </div>
              <div className="project-settings-section project-settings-copy">
                <Eyebrow style={{ color: "var(--danger)" }}>{t("projectSettingsDialog.deleteThisProject")}</Eyebrow>
                <p className="meta-txt dense">{tx("projectSettingsDialog.deleteWarning", { cmdz: <Num>{keyLabel("undo")}</Num> })}</p>
                <button type="button" className="btn btn-danger del-proj" aria-haspopup="dialog" onClick={onRequestDelete}><Icon name="i-trash" size={13} />{t("projectSettingsDialog.deleteButton")}</button>
              </div>
            </>
          )
        }
      ]
    }
  ];
  const panes = groups.flatMap((group) => group.panes);
  const current = panes.find((pane) => pane.id === active) ?? panes[0]!;

  return (
    <>
      <DialogHead title={t("projectSettingsDialog.headTitle")} aside={<Tag tone="neutral">{project.name}</Tag>} />
      <div className="dlg-split project-settings-split">
        <nav className="dlg-nav project-settings-nav" aria-label={t("projectSettingsDialog.navAriaLabel")}>
          {groups.map((group) => (
            <div key={group.id} className="side-group" data-group={group.id}>
              {group.label && <Eyebrow className="side-label">{group.label}</Eyebrow>}
              {group.panes.map((pane) => (
                <button key={pane.id} type="button" className="side-row" data-pane={pane.id} aria-current={pane.id === current.id} onClick={() => onActive(pane.id)}>
                  <Icon className="ico" name={pane.icon} size={14} />
                  <span className="side-name">{pane.label}</span>
                  {!!pane.badge && <span className="side-badge num" aria-label={t("places.needs", { n: pane.badge })}>{pane.badge}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>
        {/* Keyed by pane, so a field left by changing pane is written before it goes. */}
        <DialogBody key={current.id} className="project-settings-body">{current.render()}</DialogBody>
      </div>
    </>
  );
}

/** The plain-English list of what goes with the project. */
function consequences(project: Project, facts: Facts, last: boolean, published: boolean, deleteFolder: boolean, t: T): string[] {
  const out = [
    t("projectSettingsDialog.consequenceWorkstreamsViews", {
      boards: countPhrase(t, facts.workstreams, "projectSettingsDialog.boardOne", "projectSettingsDialog.boardMany"),
      views: countPhrase(t, facts.views, "projectSettingsDialog.viewOne", "projectSettingsDialog.viewMany")
    }),
    t("projectSettingsDialog.consequenceIssues", {
      issues: countPhrase(t, facts.issues, "projectSettingsDialog.issueOne", "projectSettingsDialog.issueMany"),
      epicsClause: facts.epics
        ? t("projectSettingsDialog.consequenceIssuesEpicsClause", { epics: countPhrase(t, facts.epics, "projectSettingsDialog.epicOne", "projectSettingsDialog.epicMany") })
        : "",
      openClause: facts.open ? t("projectSettingsDialog.consequenceIssuesOpenClause", { n: facts.open }) : ""
    }),
    t("projectSettingsDialog.consequenceOplog"),
    t("projectSettingsDialog.consequenceLabels", { labels: countPhrase(t, facts.labels, "projectSettingsDialog.labelOne", "projectSettingsDialog.labelMany") })
  ];
  const provenance = [
    facts.aiWrites && t("projectSettingsDialog.consequenceAiWrites", { issues: countPhrase(t, facts.aiWrites, "projectSettingsDialog.issueOne", "projectSettingsDialog.issueMany") }),
    facts.locked && t("projectSettingsDialog.consequenceLocked", { n: facts.locked })
  ].filter(Boolean);
  if (provenance.length) out.push(t("projectSettingsDialog.consequenceProvenanceJoin", { list: provenance.join(", ") }));
  out.push(t("projectSettingsDialog.consequenceKeyPrefix", { prefix: project.keyPrefix }));
  out.push(t(deleteFolder ? "projectSettingsDialog.consequenceFolderDeleted" : "projectSettingsDialog.consequenceFolderKept"));
  if (published) out.push(t("projectSettingsDialog.consequencePublished"));
  if (last) out.push(t("projectSettingsDialog.consequenceLastProject", { brand: "Tomrade" }));
  return out;
}

/**
 * The second irreversible write in the app, and the larger one — so it asks for
 * the name in writing rather than for a single click.
 *
 * A project is not in the oplog at all: unlike a purged issue there is no
 * snapshot, no tombstone, and nothing for `⌘Z` to walk back to. Cancel holds the
 * focus, and the button that destroys stays disabled until the name matches.
 */
function DeleteFace({
  project,
  last,
  onCancel,
  onDeleted
}: {
  project: Project;
  last: boolean;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const { t, tx } = useI18n();
  const remove = useRemoveProject();
  const toast = useToast();
  const facts = useFacts(project.id);
  const [typed, setTyped] = useState("");
  /** Off by default: forgetting a project on this machine is reversible; deleting its folder is not. */
  const [folderTicked, setFolderTicked] = useState(false);
  /** Off by default as well: they stay on this computer and come back with the project. */
  const [lessonsTicked, setLessonsTicked] = useState(false);
  const lessons = useLessons(project.id).data?.lessons.length ?? 0;
  const forget = useForgetLessons();
  const matches = confirmationMatches(typed, project.name);
  const info = useStorageInfo(project.id);
  const published = !!info.data?.remote;
  const deleteFolder = folderTicked && !info.data?.alsoIn.length;
  const lost = consequences(project, facts, last, published, deleteFolder, t);

  const destroy = () => {
    if (!matches || remove.isPending) return;
    remove.mutate({ id: project.id, deleteFolder }, {
      // No `onUndo` here, ever. A toast that offers an undo the write path
      // cannot honour is worse than no toast at all.
      onSuccess: () => {
        if (lessonsTicked) void forget.mutateAsync(project.id).catch((err) => toast(errorSpec(err)));
        onDeleted();
        toast({ body: <>{tx("projectSettingsDialog.deletedToast", { name: <span className="num">{project.name}</span> })}</> });
      },
      onError: (err) => toast(errorSpec(err))
    });
  };

  return (
    <>
      <DialogHead title={t("projectSettingsDialog.deleteHeadTitle")} aside={<Tag tone="neutral">{project.keyPrefix}</Tag>} />
      <DialogBody className="stack-4">
        <p className="dlg-sub">{project.name}</p>

        <div className="dangerbar">
          <Icon className="b-mark" name="i-warn" size={15} />
          <p style={{ fontSize: 14, lineHeight: "var(--leading-dense)", color: "var(--fg-2)" }}>
            {tx("projectSettingsDialog.notUndoable", {
              strong: <strong>{t("projectSettingsDialog.notUndoableStrong")}</strong>,
              cmdz: <span className="num">{keyLabel("undo")}</span>
            })}
          </p>
        </div>

        <div>
          <p className="meta-txt dense">{tx("projectSettingsDialog.takesLabel", { name: <Num>{project.name}</Num> })}</p>
          <ul className="del-list">
            {lost.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>

        {!!info.data?.alsoIn.length && <p className="meta-txt dense">{t("projectSettingsDialog.folderShared", { names: info.data.alsoIn.filter(Boolean).join(", ") || t("projectSettingsDialog.folderSharedUnnamed") })}</p>}
        {info.data?.dir && !info.data.alsoIn.length && (
          <label className="cfg-row del-folder" style={{ cursor: "pointer" }}>
            <input type="checkbox" checked={folderTicked} onChange={(e) => setFolderTicked(e.target.checked)} />
            <span className="cfg-name">{t("projectSettingsDialog.alsoDeleteFolder")}</span>
            <span className="meta-txt num" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 260 }} title={info.data.dir}>
              {info.data.dir}
            </span>
          </label>
        )}

        {lessons > 0 && (
          <label className="cfg-row" style={{ cursor: "pointer" }}>
            <input type="checkbox" data-testid="also-lessons" checked={lessonsTicked} onChange={(e) => setLessonsTicked(e.target.checked)} />
            <span className="cfg-name">{t("personal.alsoLessons", { n: lessons })}</span>
          </label>
        )}

        <div className="field">
          <label htmlFor="dpName">{tx("projectSettingsDialog.typeToConfirmLabel", { name: <span className="num">{project.name}</span> })}</label>
          <input
            id="dpName"
            autoFocus
            className="input"
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (isCommitKey(e)) destroy();
            }}
          />
          <span className="meta-txt">
            {deleteFolder ? t("projectSettingsDialog.folderDeletedNote") : published ? t("projectSettingsDialog.publishedNote") : t("projectSettingsDialog.notPublishedNote")}
          </span>
        </div>
      </DialogBody>
      <DialogFoot>
        {/* Focus opens on the confirmation field, never on the button that
            destroys — and Enter there does nothing until the name matches. */}
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          {t("projectSettingsDialog.cancel")}
        </button>
        <button type="button" className="btn btn-danger" disabled={!matches || remove.isPending} onClick={destroy}>
          <Icon name="i-trash" size={13} />
          {remove.isPending ? t("projectSettingsDialog.deleting") : t("projectSettingsDialog.deleteForever")}
        </button>
      </DialogFoot>
    </>
  );
}
