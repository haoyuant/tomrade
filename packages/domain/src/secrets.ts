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

/** Said in a sentence, with or without a sign between: letters and at least two digits in one word is no word. */
const SPOKEN = /(?:pass(?:word|wd|phrase|code)|\bpwd|api[ _-]?key|token|secret|credentials?|密码|口令|密钥|令牌)["'”’`]?\s{0,5}(?:is|are|=|:|：|是|为)?\s{0,5}["'“‘`]?(?=[^\s，。]{0,200}[A-Za-z])(?=(?:[^\s，。\d]{0,200}\d){2})[^\s"'“”‘’`，。]{8,}/i;

/** Whether a text holds what looks like a key or a token. */
export const hasSecret = (text: string): boolean => redactSecrets(text) !== text || SPOKEN.test(text);
