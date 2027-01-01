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

const NAMED = String.raw`(?:pass(?:word|wd|phrase|code)|\bpwd|api[ _-]?key|token|secret|credential)s?|密码|口令|密钥|令牌`;
const SIGN = String.raw`[^\S\n]{0,5}(?:[=:：|是为]|(?<=\s)(?:is|are|was)(?=\s))[^\S\n]{0,5}`;
/** What is no key, though letters and digits stand in it: a way to encrypt, a name with a number after it, a file. */
const NO_KEY = String.raw`(?:aes|sha|hmac|rsa|pbkdf|argon|bcrypt|scrypt|oauth|utf|[hrep]s|ed|md)-?\d|hmac-|\d+[a-z]{0,2}(?:-\d+[a-z]{0,2})?(?![!-~])|(?:[a-z]+[-_.])+\d+(?![!-~])|[!-~]*\.[a-z]{1,5}(?::\d+)?(?![!-~])`;
/** Letters and at least two digits in one word is no word; with a slash or a bracket in it, it is a place or a remark. */
const KEY = String.raw`["'“‘\`]?(?!${NO_KEY})(?![!-~]{0,200}[/()[\]{}<>])(?=[!-~]{0,200}[a-z])(?=(?:[!-/:-~]{0,200}\d){2})[^\s"',\`\u0080-\uffff]{8,}`;
/** Said in a sentence: right after what it is, or a few words on, where a sign or a verb says so. */
const SPOKEN = new RegExp(String.raw`(?:${NAMED})["'”’\`]?(?:[^\S\n]{1,5}|(?=["'“‘\`])|${SIGN}|(?:[^\S\n]{1,5}[\w()'’-]{1,20}){1,4}${SIGN})${KEY}`, "i");

/** Whether a text holds what looks like a key or a token. */
export const hasSecret = (text: string): boolean => redactSecrets(text) !== text || SPOKEN.test(text);
