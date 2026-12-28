import { defineWords } from "@tomradex/domain";

export const STORAGE_WORDS = defineWords("storage", {
  en: {
    stateLocal: "local",
    stateAhead: "ahead",
    stateBehind: "behind",
    stateDiverged: "diverged",
    stateSyncing: "syncing",
    stateOffline: "offline",
    stateError: "error",
    stateUnavailable: "unavailable",
    unsynced: "{{n}} unsynced",
    tornTitle: "{{name}} has stopped syncing",
    tornDetail:
      "The files in .tomrade have not matched project.json for {{minutes}} min, so Tomrade neither reads nor writes this folder. A sync tool or a hand edit usually changed them without the manifest. Let the sync finish, or restore .tomrade from git in {{dir}} (git status, then git checkout -- .tomrade), then choose Sync now.",
    personsRepository:
      "The repository in this folder has another remote, {{origin}}, so Tomrade takes it for yours and commits and pushes nothing here. To keep the project in it, choose this folder again under Folder: Tomrade then writes only .tomrade, and your own git carries it. To have Tomrade push the project, choose a folder of its own. If the repository is the project's own, set {{origin}} as its remote: Tomrade then commits and pushes everything in the folder.",
    strayAddress:
      "The repository in this folder also pushes to {{origin}}, which is not the project's remote, so Tomrade commits and pushes nothing here. Remove that address from origin (git remote -v lists them), then choose Sync now.",
    personsLocalRepository:
      "The repository in this folder was not made for this project, so Tomrade takes it for yours and commits nothing here. To keep the project in it, choose this folder again under Folder: Tomrade then writes only .tomrade, and your own git carries it. To have Tomrade push the project, choose a folder of its own."
  },
  zh: {
    stateLocal: "仅本机",
    stateAhead: "待发布",
    stateBehind: "待读取",
    stateDiverged: "两边都改了",
    stateSyncing: "同步中",
    stateOffline: "离线",
    stateError: "出错",
    stateUnavailable: "不可用",
    unsynced: "{{n}} 条未同步",
    tornTitle: "{{name}} 已停止同步",
    tornDetail:
      ".tomrade 里的文件已有 {{minutes}} 分钟和 project.json 对不上，Tomrade 暂不读取也不写入这个文件夹。通常是同步工具或手动编辑改了文件、却没有更新清单。请等同步完成，或在 {{dir}} 里用 git 恢复 .tomrade（先 git status，再 git checkout -- .tomrade），然后点“立即同步”。",
    personsRepository:
      "这个文件夹里的仓库，远端是 {{origin}}，不是这个项目的，所以 Tomrade 把它当作你自己的仓库，不在这里提交也不推送。想把项目留在这里，请在“文件夹”处重新选择这个文件夹：之后 Tomrade 只写入 .tomrade，由你自己的 git 带走。想让 Tomrade 推送项目，请另选一个独立的文件夹。如果它就是这个项目的仓库，请把远端设为 {{origin}}：之后 Tomrade 会提交并推送这个文件夹里的所有内容。",
    strayAddress:
      "这个文件夹里的仓库还会推送到 {{origin}}，那不是这个项目的远端，所以 Tomrade 不在这里提交也不推送。请把这个地址从 origin 里去掉（用 git remote -v 查看），然后点“立即同步”。",
    personsLocalRepository:
      "这个文件夹里的仓库不是为这个项目建的，所以 Tomrade 把它当作你自己的仓库，不在这里提交。想把项目留在这里，请在“文件夹”处重新选择这个文件夹：之后 Tomrade 只写入 .tomrade，由你自己的 git 带走。想让 Tomrade 推送项目，请另选一个独立的文件夹。"
  }
});
