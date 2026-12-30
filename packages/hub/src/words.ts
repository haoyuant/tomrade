import { defineWords } from "@tomradex/domain";

export const HUB_WORDS = defineWords("hub", {
  en: {
    folderTaken: "That folder already belongs to the project “{{name}}”. Each project needs a folder of its own, so choose another one.",
    folderTakenUnnamed: "That folder already belongs to another project. Each project needs a folder of its own, so choose another one.",
    folderInside: "That folder is inside the folder of the project “{{name}}”. Each project needs a folder of its own, so choose one outside it.",
    folderAround: "That folder holds the folder of the project “{{name}}”. Each project needs a folder of its own, so choose another one.",
    folderOfAll: "Tomrade keeps its projects in {{dir}}, and that folder is it or holds it. Choose a folder for this project alone.",
    hubInside: "Tomrade would keep all projects in {{dir}}, which is in the folder of the project “{{name}}”. Choose another folder."
  },
  zh: {
    folderTaken: "这个文件夹已经属于项目“{{name}}”。每个项目需要自己的文件夹，请另选一个。",
    folderTakenUnnamed: "这个文件夹已经属于另一个项目。每个项目需要自己的文件夹，请另选一个。",
    folderInside: "这个文件夹在项目“{{name}}”的文件夹里面。每个项目需要自己的文件夹，请在它外面另选一个。",
    folderAround: "这个文件夹里面有项目“{{name}}”的文件夹。每个项目需要自己的文件夹，请另选一个。",
    folderOfAll: "Tomrade 把各个项目放在 {{dir}}，你选的就是这个文件夹或它的上层文件夹。请为这个项目单独选一个文件夹。",
    hubInside: "选这里的话，所有项目都会放在 {{dir}}，而它在项目“{{name}}”的文件夹里。请另选一个文件夹。"
  }
});
