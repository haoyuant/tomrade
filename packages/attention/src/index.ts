/*
 * Thanks to @ab2525. Their Workcheck proposal (#870, PR #879) needed this list outside the desktop
 * shell and had to copy it, which is what showed it belonged in a package of its own.
 */
export { Attention, Attention as default, keepList } from "./service.js";
export { gather } from "./gather.js";
export { clip, type AttentionEntry, type AttentionTarget } from "./entry.js";
export { digestSlot, holds, isQuiet, type QuietPrefs } from "./quiet.js";
export { NOTIFICATIONS_SECTION, type NotificationPrefs } from "./settings.js";
