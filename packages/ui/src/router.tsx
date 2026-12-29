import type { ReactNode } from "react";
import { createHashHistory, createRootRoute, createRoute, createRouter, Outlet, redirect } from "@tanstack/react-router";
import { IconSprite } from "~/components/icons";
import { ProjectShell } from "~/components/chrome/ProjectShell";
import { FileWindow } from "~/components/files/FileWindow";
import { IssueScreen } from "~/components/issue/IssueScreen";
import { ProjectsScreen } from "~/components/projects/ProjectsScreen";
import { Workspace } from "~/components/workspace/Workspace";
import { WorkspaceProvider } from "~/components/workspace/context";
import { invoke } from "~/lib/api";
import { I18nProvider } from "~/lib/i18n";
import { ThemeProvider } from "~/lib/theme";
import { ToastProvider } from "~/lib/toast";
import { AccountGate } from "~/components/dialogs/AccountPanel";
import { PendingBuildWatcher } from "~/components/dialogs/plugins/ConfirmBuildDialog";
import { UpdateNotice } from "~/components/dialogs/UpdateNotice";
import { AnnouncementNotice } from "~/components/dialogs/AnnouncementNotice";
import { AcceptAsk } from "~/components/dialogs/AcceptAsk";
import { ShareAsks } from "~/components/dialogs/ShareAsks";
import { TermsPrompt } from "~/components/dialogs/TermsPrompt";
import { RouteError } from "~/components/chrome/RouteError";
import { AttentionOpener } from "~/lib/attention";
import { CapabilitiesHost } from "~/components/dialogs/CapabilitiesDialog";
import { DoneGuardProvider } from "~/lib/doneGuard";
import { useLeadWindow } from "~/lib/window-chrome";
import { Surface } from "~/lib/analytics";
import { ConfirmProvider } from "~/lib/confirm";

/** Notices that ask once for the whole app: the leading window shows them, the others stay quiet. */
function LeadOnly({ children }: { children: ReactNode }) {
  return useLeadWindow() ? <>{children}</> : null;
}

const rootRoute = createRootRoute({
  component: () => (
    <I18nProvider>
      <ThemeProvider>
        <ToastProvider>
          <ConfirmProvider>
            <IconSprite />
            <DoneGuardProvider>
              <AccountGate><Outlet /></AccountGate>
            </DoneGuardProvider>
            <TermsPrompt />
            <PendingBuildWatcher />
            <LeadOnly>
              <UpdateNotice />
              <AnnouncementNotice />
              <AcceptAsk />
              <ShareAsks />
            </LeadOnly>
            <AttentionOpener />
            <CapabilitiesHost />
          </ConfirmProvider>
        </ToastProvider>
      </ThemeProvider>
    </I18nProvider>
  )
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: () => (
    <Surface feature="project.list">
      <ProjectsScreen />
    </Surface>
  )
});

/** Everything inside a project shares one shell — the assistant panel mounts once, above the screens. */
const projectShellRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/p/$projectId",
  component: ProjectShell
});

/** Opening a project resolves to its first saved view. */
const projectIndexRoute = createRoute({
  getParentRoute: () => projectShellRoute,
  path: "/",
  loader: async ({ params }) => {
    const views = await invoke("views.list", params.projectId);
    const view = [...views].sort((a, b) => a.rank - b.rank)[0];
    if (!view) throw redirect({ to: "/" });
    throw redirect({ to: "/p/$projectId/v/$viewId", params: { projectId: params.projectId, viewId: view.id } });
  }
});

const viewRoute = createRoute({
  getParentRoute: () => projectShellRoute,
  path: "v/$viewId",
  component: function ViewRoute() {
    const { projectId, viewId } = viewRoute.useParams();
    return (
      <WorkspaceProvider projectId={projectId} viewId={viewId}>
        {() => <Workspace />}
      </WorkspaceProvider>
    );
  }
});

/** A workstream's page: an unsaved board pinned to it. Saving makes a view. */
const workstreamRoute = createRoute({
  getParentRoute: () => projectShellRoute,
  path: "w/$boardId",
  component: function WorkstreamRoute() {
    const { projectId, boardId } = workstreamRoute.useParams();
    return (
      <WorkspaceProvider projectId={projectId} boardId={boardId}>
        {() => <Workspace />}
      </WorkspaceProvider>
    );
  }
});

/** `id` + `v` pin one immutable version of a file. */
const pinSearch = (search: Record<string, unknown>): { id?: string; v?: string } => ({
  ...(typeof search.id === "string" && search.id ? { id: search.id } : {}),
  ...(typeof search.v === "string" && search.v ? { v: search.v } : {})
});

/** A path in the project's files, "" for the root, or a pinned version instead. */
const filesRoute = createRoute({
  getParentRoute: () => projectShellRoute,
  path: "f/$",
  validateSearch: pinSearch,
  component: function FilesRoute() {
    const { projectId, _splat } = filesRoute.useParams();
    return (
      <WorkspaceProvider projectId={projectId} filePath={_splat ?? ""}>
        {() => <Workspace />}
      </WorkspaceProvider>
    );
  }
});

/** The project's routines: its own tab, like Files. */
const routinesRoute = createRoute({
  getParentRoute: () => projectShellRoute,
  path: "r",
  component: function RoutinesRoute() {
    const { projectId } = routinesRoute.useParams();
    return (
      <WorkspaceProvider projectId={projectId} routines>
        {() => <Workspace />}
      </WorkspaceProvider>
    );
  }
});

const issueRoute = createRoute({
  getParentRoute: () => projectShellRoute,
  path: "i/$itemId",
  component: function IssueRoute() {
    const { projectId, itemId } = issueRoute.useParams();
    return (
      <Surface feature="backlog.issue">
        <IssueScreen projectId={projectId} itemId={itemId} />
      </Surface>
    );
  }
});

/** One file alone in its window, outside the project's shell: no sidebar, tabs or assistant. */
const fileWindowRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/file/$projectId/$",
  validateSearch: pinSearch,
  component: function FileWindowRoute() {
    const { projectId, _splat } = fileWindowRoute.useParams();
    return (
      <WorkspaceProvider projectId={projectId} filePath={_splat ?? ""} fileWindow>
        {() => (
          <Surface feature="files.browse">
            <FileWindow path={_splat ?? ""} />
          </Surface>
        )}
      </WorkspaceProvider>
    );
  }
});

const routeTree = rootRoute.addChildren([indexRoute, fileWindowRoute, projectShellRoute.addChildren([projectIndexRoute, viewRoute, workstreamRoute, filesRoute, routinesRoute, issueRoute])]);

// Hash history: the production build is loaded from file://, where a path-based
// history has nothing to resolve a reload against.
export const router = createRouter({ routeTree, history: createHashHistory(), defaultErrorComponent: RouteError });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
