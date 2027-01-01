import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Folders another program copies elsewhere, by the names those programs give them. */
const SYNCED = new RegExp(`^(?:${[
  "Mobile Documents", "CloudStorage", "iCloud ?Drive", "Dropbox.*", "OneDrive.*", "Google ?Drive", "My Drive", "Meine Ablage", "Mon Drive", "Mi unidad", "Meu Drive", "Il mio Drive", "Мой диск", "マイドライブ", "내 드라이브", "我的云端硬盘", "我的雲端硬碟", "Box", "Box Sync", "pCloud ?(?:Drive|Sync)?", "MEGA(?:sync)?", "Proton ?Drive.*",
  "Synology ?Drive.*", "Seafile", "ownCloud.*", "Nextcloud.*", "Syncthing", "Nutstore.*", "坚果云.*", "Yandex\\.Disk.*", "Tresorit.*"
].join("|")})$`, "i");
/** What such a program, or a repository, which is pushed, leaves in the folder it looks after. */
const MARKS = [".git", ".hg", ".svn", ".jj", ".stfolder", ".sync", ".dropbox", path.join(".obsidian", "sync.json")];

/** A disk that is not this computer's own, or may be none: another computer's, or one to carry away. */
const ELSEWHERE = /^(?:\/Volumes\/|\/net\/|\/media\/|\/run\/media\/|\/mnt\/|\/\/|\\\\)/;

/** What cannot be looked at may be there. */
const isThere = (at: string): Promise<boolean> => fs.access(at).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT" && error.code !== "ENOTDIR");

/** iCloud may keep these two of a Mac's folders without their names saying so. */
async function inICloud(dir: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const home = os.homedir();
  const inside = ["Documents", "Desktop"].find((name) => {
    const at = path.relative(path.join(home, name), dir);
    return !at.startsWith("..") && !path.isAbsolute(at);
  });
  return !!inside && isThere(path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", inside));
}

/** Whether what is in a folder is known to leave this computer. A no is no promise: any program may copy a folder. */
export async function leaves(dir: string): Promise<boolean> {
  if (ELSEWHERE.test(dir) || dir.split(/[\\/]/).some((name) => SYNCED.test(name)) || (await inICloud(dir))) return true;
  for (let at = dir; ; at = path.dirname(at)) {
    if ((await Promise.all(MARKS.map((mark) => isThere(path.join(at, mark))))).includes(true)) return true;
    if (path.dirname(at) === at) return false;
  }
}
