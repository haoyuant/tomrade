import { defineWords } from "@tomradex/domain";

export const NOTES_WORDS = defineWords("memory-notes", {
  en: {
    title: "Markdown notes",
    noFolder: "no folder was picked",
    notFolder: "{{folder}} is not a folder",
    gone: "the folder {{folder}} is not there",
    tooMany: "there are more than {{max}} notes in this folder; pick one of its own for memory",
    changed: "{{name}} was changed just now; try again",
    noName: "no free name for a note was found"
  },
  zh: {
    title: "Markdown 笔记",
    noFolder: "没有选择文件夹",
    notFolder: "{{folder}} 不是文件夹",
    gone: "找不到文件夹 {{folder}}",
    tooMany: "这个文件夹里的笔记超过 {{max}} 篇，请为记忆单独选一个文件夹",
    changed: "{{name}} 刚刚被改过，请再试一次",
    noName: "没能给笔记找到一个没被占用的名字"
  }
});
