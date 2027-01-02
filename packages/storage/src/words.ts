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
    linked:
      "{{at}} is a link. It could lead out of the project's folder, so Tomrade does not follow it, and neither reads nor writes the project's data until a real file or folder is in its place. If you made the link, move what it leads to back here instead; if it came with a repository, restore .tomrade from git as it was before. Then choose Sync now.",
    linkedRemote:
      "{{at}} is a link in {{where}}. It could lead out of the project's folder on this computer, so Tomrade takes nothing from the remote until it is gone. Ask whoever pushed it to remove it there, then choose Sync now.",
    leftOut:
      "{{at}} is part of this project, but on this computer git ignores it or it was kept from being committed, so nobody else could read the project. Until that is settled, Tomrade pushes nothing, and what others pushed may not come in. Take it out of the ignore rules, or have it committed or untick what it belongs to under Project settings → Storage & sync, then choose Sync now.",
    unreadRemote:
      "What was pushed last to {{where}} cannot be read, most often because a file is missing there that git ignores on the computer it came from. Tomrade pushes nothing on top of it, so that nobody's changes are lost; yours stay on this computer. Ask whoever pushed it to mend it there, or to update Tomrade and choose Sync now: then theirs come in here and yours go out. If they cannot, `git push origin 'HEAD:{{branch}}'` in {{dir}} puts what is here in its place.",
    overFiles:
      "{{at}} in {{where}} would take the place of files that only this computer has, so Tomrade takes nothing from the remote for now. Move yours out of the project's folder, or ask whoever pushed it to remove it there, then choose Sync now.",
    hubTaken:
      "{{where}} has files of its own in {{at}}, where the project {{project}} is on this computer, so the Hub takes nothing from the remote for now. Choose another folder for {{project}} under Project settings → Storage & sync, move what is left in the old one out of the Hub, then sync the Hub again.",
    unreadableName:
      "{{at}} in {{where}} has a name this computer cannot read, so Tomrade cannot tell whether it would take the place of a file here, and takes nothing from the remote for now. Ask whoever pushed it to rename it there, then choose Sync now.",
    underWay:
      "A git {{what}} in this folder is not finished, so Tomrade leaves the folder alone and keeps what changes here on this computer. Finish it, or undo it with git {{what}} --abort: Tomrade then goes on and merges what others changed by itself.",
    movedMeanwhile:
      "Something else committed in this folder just now, so Tomrade looks through it again before it commits. It does that by itself.",
    unresolved:
      "A file in this folder has a git conflict that is not settled, so Tomrade leaves the folder alone and keeps what changes here on this computer. Settle it and git add the file: Tomrade then goes on by itself.",
    gitTooOld:
      "Taking in what others changed needs git 2.38 or newer, and this computer has an older one. Your own changes are kept here. Update git, then choose Sync now.",
    heldBack:
      "Git left these files on this computer out until the ignore rules, or a repository in the folder, changed: {{files}}. Tomrade commits everything but these; decide about them in the project's settings.",
    noRepository:
      "There is no git repository in this folder any more, so nothing is committed or pushed. Forget the remote under Remote, then set it again, or choose this folder again to go on without one.",
    providerOff:
      "The plugin that connects this project's remote ({{provider}}) is off, and without it Tomrade cannot tell that the repository in this folder is the project's own, so it commits and pushes nothing here. Turn the plugin on again.",
    remoteOff:
      "The plugin that connects this project's remote ({{provider}}) is off, so nothing is pushed or taken in. What you change is kept on this computer, and goes there once the plugin is on again.",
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
    linked:
      "{{at}} 是一个链接，可能指向项目文件夹以外的地方，所以 Tomrade 不会跟着它走，也不读取或写入这个项目的数据，直到这里换回真正的文件或文件夹。如果链接是你自己做的，请把它指向的内容移回这里；如果是随仓库来的，请用 git 把 .tomrade 恢复到之前的样子。然后点“立即同步”。",
    linkedRemote:
      "{{where}} 里的 {{at}} 是一个链接，可能指向这台电脑上项目文件夹以外的地方，所以在它去掉之前，Tomrade 不会读取远端的任何内容。请让推送它的人在远端删掉它，然后点“立即同步”。",
    leftOut:
      "{{at}} 是这个项目的一部分，但在这台电脑上它被 git 忽略了，或者被留着没有提交，别人因此读不了这个项目。这件事解决之前，Tomrade 不会推送，别人推送的内容也可能进不来。请把它从忽略规则里去掉，或在“项目设置 → 存放与同步”里提交它、取消勾选它所属的内容，然后点“立即同步”。",
    unreadRemote:
      "{{where}} 上最后一次推送的内容读不了，通常是因为缺了一个在推送者的电脑上被 git 忽略的文件。为了不弄丢任何人的改动，Tomrade 不会在它上面推送，你的改动先留在这台电脑上。请让推送它的人在那边修好，或者更新 Tomrade 并点“立即同步”，之后对方的内容会进来，你的也会推送出去。如果对方做不到，可以在 {{dir}} 里运行 `git push origin 'HEAD:{{branch}}'`，用这里的内容代替它。",
    overFiles:
      "{{where}} 里的 {{at}} 会覆盖只存在于这台电脑上的文件，所以 Tomrade 暂时不会读取远端的任何内容。请把你这边的文件移出项目文件夹，或让推送它的人在远端删掉它，然后点“立即同步”。",
    hubTaken:
      "{{where}} 的 {{at}} 里有另外的文件，而这台电脑上项目“{{project}}”就放在那里，所以 Hub 暂时不会读取远端的任何内容。请在“项目设置 → 存放与同步”里给“{{project}}”换一个文件夹，把旧文件夹里剩下的内容移出 Hub，然后重新同步 Hub。",
    unreadableName:
      "{{where}} 里的 {{at}} 文件名无法在这台电脑上读取，Tomrade 不能确定它会不会覆盖这里的文件，所以暂时不会读取远端的任何内容。请让推送它的人在远端改名，然后点“立即同步”。",
    underWay:
      "这个文件夹里有一次 git {{what}} 还没完成，所以 Tomrade 暂时不碰这个文件夹，这里的改动先保存在这台电脑上。请完成它，或用 git {{what}} --abort 撤销它：之后 Tomrade 会自己继续，并合并其他人的改动。",
    movedMeanwhile:
      "刚才有别的程序在这个文件夹里提交了内容，所以 Tomrade 会先重新读一遍再提交，不需要你操作。",
    unresolved:
      "这个文件夹里有文件的 git 冲突还没解决，所以 Tomrade 暂时不碰这个文件夹，这里的改动先保存在这台电脑上。请解决冲突并对该文件执行 git add，之后 Tomrade 会自己继续。",
    gitTooOld:
      "合并其他人的改动需要 git 2.38 或更新的版本，而这台电脑上的版本较旧。你自己的改动仍保存在这里。请更新 git，然后点“立即同步”。",
    heldBack:
      "忽略规则或文件夹里的某个仓库变了，这台电脑上的这些文件原本不会被 git 提交，现在会了：{{files}}。Tomrade 照常提交其他内容，但不提交它们；请到项目设置里决定怎么处理。",
    noRepository:
      "这个文件夹里已经没有 git 仓库了，所以不会提交也不会推送。请在“远端”处先忘记远端，再重新设置；不需要远端的话，请重新选择这个文件夹。",
    providerOff:
      "连接这个项目远端的插件（{{provider}}）没有启用，Tomrade 因此无法确定这个文件夹里的仓库是不是项目专用的，所以不在这里提交也不推送。请重新启用这个插件。",
    remoteOff:
      "连接这个项目远端的插件（{{provider}}）没有启用，所以现在既不推送，也不接收远端的内容。你的修改会留在这台电脑上，重新启用插件后再推送。",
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
