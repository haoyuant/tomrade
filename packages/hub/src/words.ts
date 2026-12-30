import { defineWords } from "@tomradex/domain";

export const HUB_WORDS = defineWords("hub", {
  en: {
    folderTaken: "That folder already belongs to the project “{{name}}”. Each project needs a folder of its own, so choose another one.",
    folderTakenUnnamed: "That folder already belongs to another project. Each project needs a folder of its own, so choose another one."
  },
  zh: {
    folderTaken: "这个文件夹已经属于项目“{{name}}”。每个项目需要自己的文件夹，请另选一个。",
    folderTakenUnnamed: "这个文件夹已经属于另一个项目。每个项目需要自己的文件夹，请另选一个。"
  }
});
