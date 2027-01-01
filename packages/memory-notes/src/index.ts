import { localeOf } from "@tomradex/contracts";
import { languageTag } from "@tomradex/domain";
import type {} from "@tomradex/memory";
import type { Context } from "cordis";
import { NotesStore } from "./notes.js";
import { NOTES_WORDS } from "./words.js";

export { NotesStore } from "./notes.js";

export default {
  name: "memory-notes",
  inject: ["memory"],
  apply(ctx: Context) {
    ctx.memory.store({
      id: "notes",
      get title() {
        return NOTES_WORDS(languageTag(localeOf(ctx)))("title");
      },
      layers: ["personal"],
      folder: true,
      open: (folder) => NotesStore.open(folder ?? "", NOTES_WORDS(languageTag(localeOf(ctx))))
    });
  }
};
