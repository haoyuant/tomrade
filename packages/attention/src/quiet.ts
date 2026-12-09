/** The part of the notification settings that says when not to disturb. */
export interface QuietPrefs {
  quiet: boolean;
  /** Times of day as HH:MM on the 24-hour clock, in the machine's own time zone. */
  quietFrom: string;
  quietTo: string;
  /** What needs the person now still reaches them in quiet hours. */
  quietUrgent: boolean;
}

const minutes = (time: string): number | null => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** Whether `at` is inside the quiet hours. A window may wrap midnight; one that starts when it ends is never. */
export function isQuiet(prefs: QuietPrefs, at: Date): boolean {
  const from = minutes(prefs.quietFrom);
  const to = minutes(prefs.quietTo);
  if (!prefs.quiet || from === null || to === null || from === to) return false;
  const now = at.getHours() * 60 + at.getMinutes();
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** Whether a notice to the person's chat or phone waits: everything in quiet hours, but what needs them now when they asked for that. */
export function holds(prefs: QuietPrefs, urgent: boolean, at: Date): boolean {
  return isQuiet(prefs, at) && !(urgent && prefs.quietUrgent);
}
