import os from "node:os";
import path from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { errorMessage } from "@tomradex/contracts";
import { JsonLinePeer, jsonRpc, spawnCli, stopCli, type CliLaunch } from "@tomradex/engine-kit";

/** Where Codex keeps its sign-in, settings and sessions — what a terminal with this environment would use. */
export const codexHome = (env: NodeJS.ProcessEnv = process.env): string => env.CODEX_HOME || path.join(os.homedir(), ".codex");

export interface CodexAccount {
  /** False when the configured model provider brings its own credentials (a custom base URL, a token, an env key). */
  requiresOpenaiAuth: boolean;
  signedIn: boolean;
  /** Empty when Codex could not list them; the model stays free text. */
  models: { value: string; label?: string }[];
}

type Json = Record<string, any>;

/**
 * One question to Codex over a short app-server connection of its own, which
 * ends with the answer. Null when Codex did not start, did not take the
 * connection, or was still silent at the deadline.
 */
export function askCodex<T>(launch: CliLaunch, env: NodeJS.ProcessEnv, timeoutMs: number, question: (request: (method: string, params: Json | null) => Promise<Json>) => Promise<T | null>): Promise<T | null> {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnCli(launch, ["app-server"], { env, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
  } catch {
    return Promise.resolve(null);
  }
  // No request waits on its own: the whole check has one deadline.
  const peer = new JsonLinePeer(child, { name: "Codex", dialect: jsonRpc({ empty: () => ({}) }), timeoutMs: 0 });

  const ask = async (): Promise<T | null> => {
    await peer.request("initialize", { clientInfo: { name: "tomrade", version: "0.0.0" } });
    peer.notify("initialized", {});
    return question((method, params) => peer.request(method, params as Json));
  };

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  return Promise.race([ask().catch(() => null), timeout]).finally(() => {
    clearTimeout(timer);
    peer.close();
    child.stdin.end();
    stopCli(child, "SIGTERM");
    // A wrapper that ignores SIGTERM must not outlive the check.
    const kill = setTimeout(() => stopCli(child, "SIGKILL"), 2000);
    kill.unref();
    child.once("close", () => clearTimeout(kill));
  });
}

/**
 * Asks Codex itself whether it can run. `codex login status` only knows about
 * OpenAI sign-in, so it says "Not logged in" for a custom provider that needs
 * none. Null when this Codex has no answer (an older version without
 * app-server or account/read).
 */
export function readCodexAccount(launch: CliLaunch, env: NodeJS.ProcessEnv = process.env, timeoutMs = 10_000): Promise<CodexAccount | null> {
  return askCodex(launch, env, timeoutMs, async (request) => {
    const quietly = (method: string, params: Json): Promise<Json | null> => request(method, params).catch(() => null);
    // refreshToken false: a readiness check must not rotate the person's ChatGPT token.
    const [account, listed] = await Promise.all([quietly("account/read", { refreshToken: false }), quietly("model/list", {})]);
    if (typeof account?.requiresOpenaiAuth !== "boolean") return null;
    const data: Json[] = Array.isArray(listed?.data) ? listed.data : [];
    return {
      requiresOpenaiAuth: account.requiresOpenaiAuth,
      signedIn: !!account.account,
      models: data.filter((m) => !m.hidden && typeof (m.model ?? m.id) === "string")
        .map((m) => ({ value: String(m.model ?? m.id), ...(m.displayName ? { label: String(m.displayName) } : {}) }))
    };
  });
}

/** Codex cannot reopen a session whose record is not under the current CODEX_HOME (moved, cleared, or another home). */
export const lostSession = (error: unknown): boolean => /no rollout found/i.test(errorMessage(error));
