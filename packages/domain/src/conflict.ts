/** Both ends of a conflict git left in a text: a line of `=` alone also underlines a heading. */
export const hasMarkers = (text: string): boolean => /^<{7}( |\r?$)/m.test(text) && /^>{7}( |\r?$)/m.test(text);
