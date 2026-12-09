import { z } from "zod";
import type { SettingsSection } from "@tomradex/settings";
import type { QuietPrefs } from "./quiet.js";
import { ATTENTION_WORDS } from "./words.js";

export interface NotificationPrefs extends QuietPrefs {
  enabled: boolean;
  approvals: boolean;
  waiting: boolean;
  stopped: boolean;
  finished: boolean;
  /**
   * Where else the same notice reaches the person while they are away from the computer — one place, never two.
   * `push` reaches a phone through every address configured below.
   */
  away: "im" | "push" | "none";
  /** ntfy's topic address, as the person copied it; the topic is the secret. */
  pushNtfyCredential: string;
  /** Bark's device address, as the app shows it. */
  pushBarkCredential: string;
  /** A Feishu group bot's webhook. */
  pushFeishuCredential: string;
  /** What the agent last said, on top of the ticket's title: off unless the person asks for it. */
  pushSummary: boolean;
  /** A digest every this many hours, on the hour, in place of one notice per event; 0 is off. */
  digestEvery: number;
}

const en = ATTENTION_WORDS("en");
const zh = ATTENTION_WORDS("zh");
// macOS carries the count in the Dock, Linux in its launcher; Windows has neither — its code path only flashes the taskbar.
const NOTIFICATIONS_DESCRIPTION =
  process.platform === "darwin" ? "notificationsDescription" : process.platform === "win32" ? "notificationsDescriptionNoBadge" : "notificationsDescriptionNoDock";
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const NOTIFICATIONS_SECTION: SettingsSection<NotificationPrefs> = {
  id: "notifications",
  title: en("notificationsTitle"),
  description: en(NOTIFICATIONS_DESCRIPTION),
  schema: z.object({
    enabled: z.boolean().default(true).meta({ title: en("notifyEnabledTitle") }),
    approvals: z.boolean().default(true).meta({ title: en("notifyApprovalsTitle") }).describe(en("notifyApprovalsDescription")),
    waiting: z.boolean().default(true).meta({ title: en("notifyWaitingTitle") }).describe(en("notifyWaitingDescription")),
    stopped: z.boolean().default(true).meta({ title: en("notifyStoppedTitle") }).describe(en("notifyStoppedDescription")),
    finished: z.boolean().default(true).meta({ title: en("notifyFinishedTitle") }).describe(en("notifyFinishedDescription")),
    away: z.enum(["im", "push", "none"]).default("im").meta({ title: en("notifyAwayTitle") })
      .describe(en("notifyAwayDescription")),
    pushNtfyCredential: z.string().default("").meta({ title: en("notifyPushNtfyTitle") }).describe(en("notifyPushNtfyDescription")),
    pushBarkCredential: z.string().default("").meta({ title: en("notifyPushBarkTitle") }).describe(en("notifyPushBarkDescription")),
    pushFeishuCredential: z.string().default("").meta({ title: en("notifyPushFeishuTitle") }).describe(en("notifyPushFeishuDescription")),
    pushSummary: z.boolean().default(false).meta({ title: en("notifyPushSummaryTitle") }).describe(en("notifyPushSummaryDescription")),
    quiet: z.boolean().default(false).meta({ title: en("notifyQuietTitle") }).describe(en("notifyQuietDescription")),
    quietFrom: z.string().regex(TIME).default("22:00").meta({ title: en("notifyQuietFromTitle") }).describe(en("notifyQuietFromDescription")),
    quietTo: z.string().regex(TIME).default("07:00").meta({ title: en("notifyQuietToTitle") }).describe(en("notifyQuietToDescription")),
    quietUrgent: z.boolean().default(false).meta({ title: en("notifyQuietUrgentTitle") }).describe(en("notifyQuietUrgentDescription")),
    digestEvery: z.number().int().min(0).max(24).default(0).meta({ title: en("notifyDigestEveryTitle") }).describe(en("notifyDigestEveryDescription"))
  }),
  defaults: {
    enabled: true, approvals: true, waiting: true, stopped: true, finished: true, away: "im", pushNtfyCredential: "", pushBarkCredential: "", pushFeishuCredential: "", pushSummary: false,
    quiet: false, quietFrom: "22:00", quietTo: "07:00", quietUrgent: false, digestEvery: 0
  },
  order: 15,
  scope: "user",
  agent: "write",
  words: {
    en: { fields: { away: { options: { im: en("notifyAwayIm"), push: en("notifyAwayPush"), none: en("notifyAwayNone") } } } },
    zh: {
      title: zh("notificationsTitle"),
      description: zh(NOTIFICATIONS_DESCRIPTION),
      fields: {
        enabled: { title: zh("notifyEnabledTitle") },
        approvals: { title: zh("notifyApprovalsTitle"), description: zh("notifyApprovalsDescription") },
        waiting: { title: zh("notifyWaitingTitle"), description: zh("notifyWaitingDescription") },
        stopped: { title: zh("notifyStoppedTitle"), description: zh("notifyStoppedDescription") },
        finished: { title: zh("notifyFinishedTitle"), description: zh("notifyFinishedDescription") },
        away: { title: zh("notifyAwayTitle"), description: zh("notifyAwayDescription"), options: { im: zh("notifyAwayIm"), push: zh("notifyAwayPush"), none: zh("notifyAwayNone") } },
        pushNtfyCredential: { title: zh("notifyPushNtfyTitle"), description: zh("notifyPushNtfyDescription") },
        pushBarkCredential: { title: zh("notifyPushBarkTitle"), description: zh("notifyPushBarkDescription") },
        pushFeishuCredential: { title: zh("notifyPushFeishuTitle"), description: zh("notifyPushFeishuDescription") },
        pushSummary: { title: zh("notifyPushSummaryTitle"), description: zh("notifyPushSummaryDescription") },
        quiet: { title: zh("notifyQuietTitle"), description: zh("notifyQuietDescription") },
        quietFrom: { title: zh("notifyQuietFromTitle"), description: zh("notifyQuietFromDescription") },
        quietTo: { title: zh("notifyQuietToTitle"), description: zh("notifyQuietToDescription") },
        quietUrgent: { title: zh("notifyQuietUrgentTitle"), description: zh("notifyQuietUrgentDescription") },
        digestEvery: { title: zh("notifyDigestEveryTitle"), description: zh("notifyDigestEveryDescription") }
      }
    }
  }
};
