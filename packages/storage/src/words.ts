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
    noRepository:
      "There is no git repository in this folder any more, so nothing is committed or pushed. Forget the remote under Remote, then set it again, or choose this folder again to go on without one.",
    providerOff:
      "The plugin that connects this project's remote ({{provider}}) is off, and without it Tomrade cannot tell that the repository in this folder is the project's own, so it commits and pushes nothing here. Turn the plugin on again.",
    unclaimedRepository:
      "Tomrade cannot tell that the repository in this folder is the project's own, so it commits and pushes nothing here. If it is, confirm it under Folder: Tomrade then commits and pushes everything in the folder. If it is your own code, choose this folder again: Tomrade then writes only .tomrade, and your own git carries it.",
    otherOrigin:
      "The repository in this folder also goes to {{origin}}, which is not the project's remote, so Tomrade commits and pushes nothing here. If the project belongs there, set that as its remote. If not, take the address out of origin (git remote -v lists them), then choose Sync now.",
    restoreOverlaps:
      "The copy in {{dir}} was not opened, because the project “{{name}}” has the same folder, one inside it, or one around it. Give that project another folder in its settings, then try again.",
    unpushedHistory:
      "Commits here that were never pushed still hold plugin data that no longer travels, and some of them are not Tomrade's, so Tomrade does not rewrite them and pushes nothing. Take .tomrade/plugins out of those commits, or move the project to a new folder, then choose Sync now.",
    pluginUnsaid:
      "The plugin “{{what}}” is off and has not told this version of Tomrade whether its data is private. The remote is public, so Tomrade pushes nothing. Turn the plugin on once, then choose Sync now.",
    remoteReplaced:
      "The repository at the remote's address may not be the one Tomrade last saw there: it was made again, its history was rewritten, or it was connected again. Who can read it now is not known yet, so Tomrade pushes nothing. Check the connection and the account, then choose Sync now.",
    folderChanged: "The project moved to another folder meanwhile, so nothing was changed. Try again.",
    pluginOff: "The plugin “{{what}}” is off, and this project has data of it. Tomrade could lose that data or share it where it should not go if the project changed its folder or remote, or were rebuilt, meanwhile. Turn the plugin on (install it again if it is gone), then try again."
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
    noRepository:
      "这个文件夹里已经没有 git 仓库了，所以不会提交也不会推送。请在“远端”处先忘记远端，再重新设置；不需要远端的话，请重新选择这个文件夹。",
    providerOff:
      "连接这个项目远端的插件（{{provider}}）没有启用，Tomrade 因此无法确定这个文件夹里的仓库是不是项目专用的，所以不在这里提交也不推送。请重新启用这个插件。",
    unclaimedRepository:
      "Tomrade 无法确定这个文件夹里的仓库是不是这个项目专用的，所以不在这里提交也不推送。如果是，请在“文件夹”处确认：之后 Tomrade 会提交并推送这个文件夹里的所有内容。如果这是你自己的代码，请重新选择这个文件夹：之后 Tomrade 只写入 .tomrade，由你自己的 git 带走。",
    otherOrigin:
      "这个文件夹里的仓库还连着 {{origin}}，那不是这个项目的远端，所以 Tomrade 不在这里提交也不推送。如果项目应该放在那里，请把它设为项目的远端。如果不是，请把这个地址从 origin 里去掉（用 git remote -v 查看），然后点“立即同步”。",
    restoreOverlaps:
      "没有打开 {{dir}} 里的副本，因为项目“{{name}}”用的是同一个文件夹，或者两者的文件夹一个在另一个里面。请先在那个项目的设置里给它换一个文件夹，再重试。",
    unpushedHistory:
      "这里有一些从未推送过的提交，里面还有已经不再同步的插件数据，而且其中一些提交不是 Tomrade 做的，所以 Tomrade 不会改写它们，也不推送。请把 .tomrade/plugins 从这些提交里去掉，或把项目换到一个新文件夹，然后点“立即同步”。",
    pluginUnsaid: "插件“{{what}}”没有启用，还没有告诉这个版本的 Tomrade 它的数据是否私密。远端是公开的，所以 Tomrade 不推送。请启用一次这个插件，然后点“立即同步”。",
    remoteReplaced: "远端地址上的仓库可能已经不是 Tomrade 上次看到的那个：它被重新建过、历史被改写过，或者刚重新连接过。现在还不知道谁能看到它，所以 Tomrade 不推送。请检查网络和账号，然后点“立即同步”。",
    folderChanged: "项目在这期间换到了另一个文件夹，所以没有做任何改动。请再试一次。",
    pluginOff: "插件“{{what}}”没有启用，而这个项目里有它的内容。这时更换文件夹或远端、确认仓库或重建，可能会丢掉这些内容，或把它们同步到不该去的地方。请先启用这个插件（已经卸载的话请重新安装），再试一次。"
  }
});
