import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import type { GitHubAccount } from "./index.js";

const run = promisify(execFile);

/** Reads GitHub and nothing else; replaceable, so tests never reach the network. */
export interface GitHubReads {
  read<T>(route: string, pick: (raw: unknown) => T): Promise<T>;
}

/** Answers remembered: routes name commits, so without a bound a long run would hold every commit it ever looked at. */
const MAX_HELD = 500;

/** Remembers each answer's ETag, so what did not change costs no rate limit. `pick` keeps only what is used of a large answer. */
export class GitHubReader implements GitHubReads {
  private readonly held = new Map<string, { etag: string; value: unknown }>();

  constructor(private readonly account: () => Pick<GitHubAccount, "token" | "api">) {}

  async read<T>(route: string, pick: (raw: unknown) => T): Promise<T> {
    const held = this.held.get(route);
    const account = this.account();
    if (await account.token()) {
      try {
        const answer = await account.api.conditional<unknown>(route, held?.etag ?? null);
        if (!answer) return held!.value as T;
        const value = pick(answer.body);
        if (answer.etag) {
          this.held.delete(route);
          this.held.set(route, { etag: answer.etag, value });
          if (this.held.size > MAX_HELD) this.held.delete(this.held.keys().next().value!);
        }
        return value;
      } catch {
        // Not readable with this account: gh may still have one that is.
      }
    }
    const { stdout } = await run("gh", ["api", route.slice(1)], { cwd: os.homedir(), timeout: 30_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    return pick(JSON.parse(stdout));
  }
}

const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Whether GitHub's word for how someone stands to a repository means they were given access to it. */
export const isTrusted = (association: string | null | undefined): boolean => TRUSTED.has(association ?? "");

/** An app or another automated account. */
export const isBot = (user: { login?: unknown; type?: unknown } | null | undefined): boolean =>
  user?.type === "Bot" || (typeof user?.login === "string" && user.login.endsWith("[bot]"));
