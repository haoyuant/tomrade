import { defineWords } from "@tomradex/domain";
import type { FilesSyncState } from "./types.js";

/** The status bar's and the palette's words. */
export const FILES_WORDS = defineWords("files", {
  en: {
    conflicts: "Files · conflicts",
    offline: "Files · offline",
    error: "Files · error",
    sync: "Sync files now",
    group: "Files",
    openProject: "Open a project first",
    synced: "Files: {{state}}",
    syncedDetail: "Files: {{state}} — {{detail}}",
    stateSynced: "synced",
    stateConflicted: "conflicted",
    stateOffline: "offline",
    stateError: "error",
    noGit: "Versions, undo and attaching files to tickets need git, which is not installed on this computer",
    noGitShared: "Sharing these files, versions, undo and attaching files to tickets need git, which is not installed on this computer; the files stay in this folder until then",
    linked: "{{at}} is a link. It could lead out of the project's folder, so Tomrade reads, saves and shares no files through it. Remove it, or put a real file or folder in its place, then sync the files again.",
    needsGit: "This needs git, which is not installed on this computer: install git to keep versions of files and attach them to tickets"
  },
  zh: {
    conflicts: "文件 · 有冲突",
    offline: "文件 · 离线",
    error: "文件 · 出错",
    sync: "立即同步文件",
    group: "文件",
    openProject: "请先打开一个项目",
    synced: "文件：{{state}}",
    syncedDetail: "文件：{{state}}——{{detail}}",
    stateSynced: "已同步",
    stateConflicted: "有冲突",
    stateOffline: "离线",
    stateError: "出错",
    noGit: "版本、撤销和把文件附到工单都需要 git，这台电脑还没有安装",
    noGitShared: "共享这些文件、版本、撤销和把文件附到工单都需要 git，这台电脑还没有安装；在那之前文件保留在这个文件夹里",
    linked: "{{at}} 是一个链接，可能指向项目文件夹以外的地方，所以 Tomrade 不会通过它读取、保存或共享任何文件。请删掉它，或换成真正的文件或文件夹，然后重新同步文件。",
    needsGit: "这需要 git，但这台电脑还没有安装：安装 git 后才能保存文件版本并把文件附到工单"
  }
});

/** The states with a word of their own; any other is shown as it is. */
export const FILES_STATE_WORD: Partial<Record<FilesSyncState, "stateSynced" | "stateConflicted" | "stateOffline" | "stateError">> = {
  synced: "stateSynced",
  conflicted: "stateConflicted",
  offline: "stateOffline",
  error: "stateError"
};
