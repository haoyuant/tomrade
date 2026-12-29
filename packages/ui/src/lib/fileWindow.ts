import { useCallback } from "react";
import { useRouter } from "@tanstack/react-router";
import { invoke } from "./api";
import type { FileTab } from "./tabs";
import { errorSpec, useToast } from "./toast";

declare module "@tomradex/ipc" {
  interface Channels {
    /** Opens a window that holds one file and nothing around it; one already showing `route` comes forward instead. */
    "windows.openFile": (route: string) => void;
  }
}

/** Opens a project file in a window of its own, so what links to it — a ticket — stays as it is. */
export function useFileWindow(projectId: string): (path: string, pin?: FileTab["pin"]) => void {
  const router = useRouter();
  const toast = useToast();
  return useCallback(
    (path, pin) => {
      const route = router.buildLocation({ to: "/file/$projectId/$", params: { projectId, _splat: path }, search: pin ?? {} }).publicHref;
      void invoke("windows.openFile", route).catch((error: unknown) => toast(errorSpec(error)));
    },
    [router, projectId, toast]
  );
}
