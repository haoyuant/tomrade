/**
 * Whether a project's id may be used here. One read from a folder, a remote or the Hub's catalog is somebody else's
 * text until this says so, and an id names folders. Lower case only: on a disk that ignores case, "A" and "a" are one.
 */
export const isProjectId = (id: unknown): id is string => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(id) && !TAKEN.test(id);

/** The Hub's own database, what every object has under that name, and the names Windows gives to devices. */
const TAKEN = /^(hub|constructor|con|prn|aux|nul|com\d|lpt\d)$/;

/** An id that was refused, for a message: quoted, escaped and cut short. */
export const refusedId = (id: unknown): string => `${JSON.stringify(String(id).slice(0, 80)).replace(/[\p{Cc}\p{Cf}]/gu, "")} is not an id Tomrade gives a project (lower-case letters, digits, "-" and "_", and no reserved name)`;
