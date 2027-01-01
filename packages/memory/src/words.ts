import { defineWords } from "@tomradex/domain";

export const MEMORY_WORDS = defineWords("memory", {
  en: {
    addRule: "Add rule",
    skipRule: "Don't add",
    proposeRule: "Add this to the project's rules, for every agent from now on?\n\n{{rule}}",
    rulesTooLong: "Rules are kept under {{max}} characters — every run reads them; trim some first",
    unread: "{{file}} cannot be read just now: a merge or rebase in the project's folder is not finished, or the file is a link that leads out of the project, or no plain text. Nothing was written over it",
    rulesMoved: "The rules changed while you were editing them. Look at them as they are now, then save again.",
    secret: "This looks like it holds a key or a token. Every agent reads what is kept here, and it travels with the project: take the key out first.",
    markers: "Git left both sides of a conflict in this. Settle it first.",
    reviewMoved: "This changed while you were looking at it. Look at it again, then answer.",
    movedOn: "changed since",
    gone: "That is no longer waiting",
    undoGone: "That change is no longer in the history",
    undid: "Took back “{{label}}”",
    redid: "Brought back “{{label}}”",
    rules: "Project rules",
    noteUnreadable: "{{file}} does not read as a decision note: {{why}}"
  },
  zh: {
    addRule: "加入规则",
    skipRule: "不加",
    proposeRule: "把这条加进项目规则吗？以后这个项目里的所有智能体都会遵守：\n\n{{rule}}",
    rulesTooLong: "规则最多 {{max}} 个字符，因为每次运行都要读；请先删减一些",
    unread: "{{file}} 现在读不了：项目文件夹里的合并或变基还没完成，或者它是一个指向项目外面的链接，或者不是纯文本。没有覆盖它",
    rulesMoved: "你编辑的时候，规则被改过了。先看看现在的内容，再保存。",
    secret: "这里面像是有密钥或令牌。这里的内容每个智能体都会读到，还会跟着项目走：请先把密钥去掉。",
    markers: "这里面还留着 git 冲突的两边内容。请先解决冲突。",
    reviewMoved: "你查看的时候，这里又有变化。请再看一遍后决定。",
    movedOn: "之后又被改过",
    gone: "这一条已经不在等待了",
    undoGone: "历史里已经没有这次改动了",
    undid: "已撤回“{{label}}”",
    redid: "已恢复“{{label}}”",
    rules: "项目规则",
    noteUnreadable: "{{file}} 不是能读的决定：{{why}}"
  }
});
