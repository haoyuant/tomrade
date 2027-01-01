const SECRETS: [RegExp, string][] = [
  [/\b(sk-(?:ant-)?)[A-Za-z0-9_-]{8,}/g, "$1…"],
  [/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/g, "$1…"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1…"],
  // Read over an agent's whole message, so none may scan the same text over and over.
  [/((?:api[_-]?key|secret[_-]?access[_-]?key|token|secret|password|passwd|authorization)(?:[_-](?:access[_-])?(?:key|token|secret|value|id))?(?:[_-]?\d{1,4})?["']?\s{0,20}[:=]\s{0,20}["']?(?:(?:Bearer|Basic)\s{1,20})?)(?!(?:Bearer|Basic)\b)[^\s"',}…]{6,}/gi, "$1…"],
  // Named as an environment names them, in capitals: `password-test: passed` is a test's result.
  [/((?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)_(?:BASE|PROD|PRODUCTION|DEV|STAGING|TEST|LIVE)["']?\s{0,20}[:=]\s{0,20}["']?)[^\s"',}…]{6,}/g, "$1…"],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "$1…"],
  [/\b(xox[abeprs]-)[A-Za-z0-9-]{8,}/g, "$1…"],
  [/\b(glpat-|AIza|npm_)[A-Za-z0-9_-]{20,}/g, "$1…"],
  [/(:\/\/[^\s:/@?#"',]{0,100}:)[^\s/@?#"',]{1,200}@/g, "$1…@"],
  [/(:\/\/)[^\s:/@?#"',]{20,200}@/g, "$1…@"],
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "eyJ…"],
  [/(-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----)[^-]{1,10000}/g, "$1…"]
];

/** Keys and tokens never reach a block the person may paste into a bug report. */
export const redactSecrets = (text: string): string => SECRETS.reduce((out, [pattern, to]) => out.replace(pattern, to), text);

const NAMED = String.raw`(?:(?:pass(?:word|wd|phrase|code)|\bpwd|api[ _-]?key|token|secret|credential)s?|密码|口令|密钥|令牌)(?![^\S\n]{1,5}(?:name|count|limit|budget|type|format)s?\b)`;
const SIGN = String.raw`[^\S\n]{0,5}(?:[=:：|是为]{1,2}|(?<=\s)(?:is|are|was)(?=[\s:：])[:：]?)[^\S\n]{0,5}`;
/** A way to encrypt or sign, by its whole name: a key may well begin with the letters of one. */
const CIPHER = String.raw`(?:aes|sha|hmac|rsa|pbkdf|argon|bcrypt|scrypt|oauth|utf|[hrep]s|ed|md)-?(?:\d{1,5}(?:\.\d|id)?)?`;
/** What is no key, though letters and digits stand in it: a way to encrypt, an amount, a file or a place. */
const NO_KEY = String.raw`${CIPHER}(?:-(?:${CIPHER}|gcm|cbc|ctr|v?\d{1,5}[a-z]?))*(?![\w~-])|\d{1,5}[a-z]{0,2}(?:-\d{1,5}[a-z]{0,2})?(?![!-~])|[\w./-]{1,200}\.(?:[cm]?[jt]sx?|json|md|ya?ml|toml|py|go|rs|sh|sql|html|css|txt|log)(?::\d+)?(?![\w-])|(?:[\w.-]{1,60}/){2}`;
/** With nothing that says it is one, neither is a name or two with a number after it, nor anything with a slash or a bracket in it. */
const NO_KEY_ASIDE = String.raw`(?:[a-z]+[-_]){1,2}\d+(?![!-~])|[!-~]*\.[a-z]{1,5}(?::\d+)?(?![!-~])|[!-~]{0,200}[/()[\]{}<>]`;
/** Letters and at least two digits in one word is no word. */
const KEY = String.raw`(?!${NO_KEY})(?=[!-~]{0,200}[a-z])(?=(?:[!-/:-~]{0,200}\d){2})[^\s"',\`\u0080-\uffff]{8,}`;
const spoken = (between: string, key: string, flags: string) => new RegExp(String.raw`(?:${NAMED})["'”’\`]?(?:${between})["'“‘\`]?${key}`, flags);
const A_FEW_WORDS_ON = String.raw`(?:[^\S\n]{1,5}[\w()'’-]{1,20}){1,4}${SIGN}`;
const RIGHT_AFTER = String.raw`[^\S\n]{1,5}|(?=["'“‘\`])`;
/** Said in a sentence: after a sign or a verb that says so, alone on the line below, or right after what it is. */
const SPOKEN = [
  spoken(SIGN, KEY, "i"),
  spoken(String.raw`(?:${SIGN})?[^\S\n]{0,5}\n\s{0,20}`, String.raw`${KEY}[^\S\n]{0,5}(?:\n|$)`, "i"),
  spoken(`${RIGHT_AFTER}|${A_FEW_WORDS_ON}`, `(?!${NO_KEY_ASIDE})${KEY}`, "i")
];
/** A long one may have slashes in it, as those of AWS do. Unlike a path it has capitals, small letters and digits all mixed. */
const SPOKEN_LONG = spoken(`${SIGN}|${RIGHT_AFTER}|${A_FEW_WORDS_ON}`, String.raw`([A-Za-z0-9+/=_-]{20,200})(?![\w.+/=-])`, "gi");
const isMixed = (word: string): boolean => /[A-Z]/.test(word) && /[a-z]/.test(word) && /[A-Za-z]\d+[A-Za-z]/.test(word) && /\d.*\d/.test(word);

/** Whether a text holds what looks like a key or a token. */
export const hasSecret = (text: string): boolean =>
  redactSecrets(text) !== text || SPOKEN.some((one) => one.test(text)) || [...text.matchAll(SPOKEN_LONG)].some((found) => isMixed(found[1]!));
