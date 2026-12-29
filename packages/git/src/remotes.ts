import { execFile } from "node:child_process";

/** A remote URL with any credential removed, for display and for identity. */
export const cleanRemote = (remote: string): string => remote.replace(/\/\/[^@/]*@/, "//");

/** A remote as told to a person or an agent: where it is, without a credential, a query or anything that is no address. */
export const shownRemote = (remote: string): string => {
  const text = remote.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return addressOf(text).slice(0, 200).trim();
};

const addressOf = (text: string): string => {
  const url = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)/i.exec(text);
  if (url) {
    const [, scheme, authority, path] = url as unknown as [string, string, string, string];
    const at = authority.lastIndexOf("@");
    const user = authority.slice(0, Math.max(at, 0));
    // SSH signs in by key: its user belongs to the address.
    if (at >= 0) return `${scheme}${/ssh/i.test(scheme) && /^[\w.-]+$/.test(user) ? `${user}@` : ""}${authority.slice(at + 1)}${path}`;
    // A password with a "/" in it, which ends the authority early.
    return /:(?!\d*$)/.test(authority.replace(/^\[[^\]]*\]/, "")) ? `${scheme}${path.slice(path.lastIndexOf("@") + 1)}` : `${scheme}${authority}${path}`;
  }
  // A remote helper, or a scheme written wrong: which part of it is secret is not known.
  const odd = /^(?:(?:https?|ssh|git|ftps?|file)(?::|\/\/)|[a-z][a-z0-9+.-]*::)/i.exec(text);
  if (odd) return `${odd[0].replace(/[:/]+$/, "")}:…`;
  const scp = /^(?:([^/@:]+)(?::[^/@]*)?@)?([^/@:]{2,}:.*)$/.exec(text);
  // "user:password@host/path", its scheme forgotten.
  if (!scp || (!scp[1] && /^[^/]*@/.test(text))) return text.replace(/^(\/\/)?[^/]*@/, "$1");
  return `${scp[1] === "git" ? "git@" : ""}${scp[2]}`;
};

/** Two spellings of one repository read the same: no credential, no trailing `.git`, no trailing slash. */
export const normalizeRemote = (remote: string): string => cleanRemote(remote.trim()).replace(/\/+$/, "").replace(/\.git$/, "");

/** Where a network remote lives, whatever the scheme, user or port. Local paths have no identity beyond their spelling. */
export interface RemoteIdentity {
  host: string;
  path: string;
  ssh: boolean;
}

/** SSH-over-443 endpoints serve the very repositories of their main host. */
const SAME_HOST: Record<string, string> = { "ssh.github.com": "github.com", "altssh.gitlab.com": "gitlab.com", "altssh.bitbucket.org": "bitbucket.org" };

const canonicalHost = (host: string): string => {
  const lower = host.toLowerCase();
  return SAME_HOST[lower] ?? lower;
};

const canonicalPath = (p: string): string => p.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();

export const remoteIdentity = (remote: string): RemoteIdentity | null => {
  const raw = remote.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (!url.hostname || url.protocol === "file:") return null;
      return { host: canonicalHost(url.hostname), path: canonicalPath(decodeURIComponent(url.pathname)), ssh: url.protocol === "ssh:" || url.protocol === "git+ssh:" };
    } catch {
      return null;
    }
  }
  // scp-like `user@host:owner/repo`; a one-letter "host" is a Windows drive.
  const scp = /^(?:[^@/:]+@)?([^/:]{2,}):(?!\/\/)(.+)$/.exec(raw);
  return scp ? { host: canonicalHost(scp[1]!), path: canonicalPath(scp[2]!), ssh: true } : null;
};

/** A path or file URL: a repository with no server behind it, known only by where it is. */
export const isLocalRemote = (remote: string): boolean => remoteIdentity(remote) === null;

/** The real server behind an alias in ~/.ssh/config (`Host github.com-work` → `HostName github.com`), or the name itself. */
export const sshHostName = (host: string): Promise<string> =>
  new Promise((resolve) => {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(host)) return resolve(host);
    execFile("ssh", ["-G", "--", host], { timeout: 3000, windowsHide: true }, (error, stdout) => {
      const named = error ? null : /^hostname\s+(\S+)$/m.exec(String(stdout))?.[1];
      resolve(named ?? host);
    });
  });

/** The server a network remote really reaches: an SSH alias resolved, an SSH-over-443 endpoint read as its main host. */
export const serverHost = async (id: RemoteIdentity, resolveHost: (host: string) => Promise<string> = sshHostName): Promise<string> =>
  id.ssh ? canonicalHost(await resolveHost(id.host)) : id.host;

/**
 * Whether two remotes are one repository: `git@github.com:acme/app.git`,
 * `https://github.com/acme/app` and an SSH alias of github.com all are.
 */
export async function sameRepository(a: string, b: string, resolveHost: (host: string) => Promise<string> = sshHostName): Promise<boolean> {
  if (normalizeRemote(a) === normalizeRemote(b)) return true;
  const x = remoteIdentity(a);
  const y = remoteIdentity(b);
  if (!x || !y || x.path !== y.path) return false;
  if (x.host === y.host) return true;
  const [hx, hy] = await Promise.all([serverHost(x, resolveHost), serverHost(y, resolveHost)]);
  return hx === hy;
}
