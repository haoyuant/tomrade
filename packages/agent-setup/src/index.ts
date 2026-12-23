import fs from "node:fs";
import { Context, Service } from "cordis";
import { z } from "zod";
import type { Engine, EngineSetupFailure, EngineSetupProgress, EngineSetupStep, EngineSignIn, LocalCliStatus } from "@tomradex/agent";
import type {} from "@tomradex/ipc";
import { archiveFolder, chosenCommand, localCli } from "@tomradex/engine-kit";
import { installArgs, ManagedCopies, type ManagedOffer } from "./managed.js";
import { bareLaunch, classifyFailure, installerLaunch, machineSetupHost, paced, runCommand, runInstall, runSignIn, type SetupHost, type SetupRunResult } from "./run.js";
import { brewLatest, cliRunning, followsLatest, isNewer, keepPackage, updateInstaller, updateSource, versionIn, type CliUpdate, type UpdateSource } from "./updates.js";

declare module "cordis" {
  interface Context {
    agentSetup: AgentSetup;
  }
}

declare module "@tomradex/ipc" {
  interface Channels {
    /** Starts the step in the background (a no-op while it already runs) and answers with where it stands; `registry` is passed to npm for that install only, `method` picks how to sign in. */
    "agentSetup.start": (engineId: string, step: EngineSetupStep, options?: SetupStartOptions) => EngineSetupProgress;
    "agentSetup.cancel": (engineId: string) => boolean;
    /** Where the engine's last-started step stands; null when none ran yet. */
    "agentSetup.state": (engineId: string) => EngineSetupProgress | null;
    /** What installing Tomrade's own copy of the agent would put in: its npm package, newest version and size; null when it is not npm-distributed. */
    "agentSetup.managed": (engineId: string) => ManagedOffer | null;
    /** The newer version of the agent's CLI and how this copy gets it; null when it is current, not known, or updated by something else. */
    "agentSetup.update": (engineId: string) => CliUpdate | null;
  }
  interface Broadcasts {
    /** Every move of a running setup step. */
    "agentSetup.event": (progress: EngineSetupProgress) => void;
  }
}

export interface SetupStartOptions {
  registry?: string;
  /** One of the sign-in methods the agent offers (`progress.methods`). */
  method?: string;
  /** Install Tomrade's own copy into its folder rather than the person's global one. */
  managed?: boolean;
  /** Bring the copy in use to its newest version, the way it was installed. */
  update?: boolean;
}

export const AgentSetupConfig = z.object({
  /** Where Tomrade's own copies of agents live; absent, none are offered. */
  agentsDir: z.string().optional(),
  /** The binary that runs as Node: the bundled npm, and the copies' scripts. */
  nodeBinary: z.string().default(process.execPath),
  /** The bundled npm's `bin/npm-cli.js`. */
  npmCli: z.string().optional()
}).prefault({});
export type AgentSetupConfig = z.infer<typeof AgentSetupConfig>;

interface Running {
  progress: EngineSetupProgress;
  abort: AbortController | null;
}

/**
 * One-click setup: Tomrade installs a chosen agent's CLI itself, in the
 * background with progress, and watches its sign-in until the engine's own
 * probe says it works — no terminal and no admin rights. The engines declare
 * what to run (`setup.installers`, `setup.signInRun`); this service only
 * interprets those declarations, and the screens word the outcome.
 */
export class AgentSetup extends Service {
  static provide = "agentSetup";
  static inject = ["agent"];
  static Config = AgentSetupConfig;

  private runs = new Map<string, Running>();
  /** Replaceable, so tests never spawn real installers. */
  host: SetupHost = machineSetupHost();
  readonly managed: ManagedCopies | null;
  /** How an update reads the outside world; tests swap it. */
  updates = { source: updateSource, followsLatest, brewLatest, running: cliRunning, keep: keepPackage, exec: runCommand };

  constructor(ctx: Context, config: AgentSetupConfig = AgentSetupConfig.parse({})) {
    super(ctx, "agentSetup");
    this.managed = config.agentsDir ? new ManagedCopies({ dir: config.agentsDir, runtime: config.nodeBinary, ...(config.npmCli ? { npmCli: config.npmCli } : {}), ...(process.versions.electron ? { electron: process.versions.electron } : {}) }) : null;
    try {
      this.managed?.start();
    } catch (error) {
      ctx.logger("agent-setup").warn(error);
    }
    // A copy on trial stays only once a test message on it got its answer.
    ctx.on("agent/engine-tried", (engineId, tried) => void this.settle(engineId, tried.ok).catch((error: unknown) => ctx.logger("agent-setup").warn(error)));
    ctx.inject(["ipc"], (ctx) => {
      ctx.ipc.handle("agentSetup.start", (engineId, step, options) => ctx.agentSetup.start(engineId, step, options));
      ctx.ipc.handle("agentSetup.cancel", (engineId) => ctx.agentSetup.cancel(engineId));
      ctx.ipc.handle("agentSetup.state", (engineId) => ctx.agentSetup.state(engineId));
      ctx.ipc.handle("agentSetup.managed", (engineId) => ctx.agentSetup.managedOffer(engineId));
      ctx.ipc.handle("agentSetup.update", (engineId) => ctx.agentSetup.updateOf(engineId));
    });
  }

  /** The npm package an engine installs from, when it declares one and runs its bin, not a package runner (registry agents run through npx). */
  private async packageOf(engine: Engine): Promise<string | null> {
    const npm = engine.local?.setup?.installers?.find((installer) => installer.kind === "npm");
    if (npm?.kind !== "npm" || (await engine.available()).cli?.name === "npx") return null;
    return npm.package;
  }

  async managedOffer(engineId: string): Promise<ManagedOffer | null> {
    const engine = this.ctx.agent.engineOf(engineId);
    const pkg = engine && (await this.packageOf(engine));
    const npm = this.managed?.npm(await this.host.npm());
    if (!pkg || !npm || !this.managed) return null;
    const offer = await this.managed.offer(pkg, npm);
    return "failure" in offer ? null : offer;
  }

  /** The copy in use and the newest version it can have; null when either is not known. */
  private async findUpdate(engine: Engine): Promise<{ pkg: string; cli: LocalCliStatus & { path: string }; current: string; latest: string; source: UpdateSource } | null> {
    const pkg = await this.packageOf(engine);
    const cli = (await engine.available()).cli;
    const current = versionIn(cli?.version);
    // A desktop app's own copy is updated with the app.
    if (!pkg || !cli?.path || cli.state !== "ready" || cli.insideApp || !current) return null;
    const source = this.updates.source(cli, pkg);
    if (source.kind !== "managed" && source.kind !== "brew" && !this.updates.followsLatest(pkg)) return null;
    const latest = versionIn((source.kind === "brew" ? await this.brewVersion(source.name, source.cask) : (await this.managedOffer(engine.id))?.version) ?? undefined);
    return latest ? { pkg, cli: { ...cli, path: cli.path }, current, latest, source } : null;
  }

  private brewVersions = new Map<string, { at: number; version: Promise<string | null> }>();

  /** Homebrew's version, asked again after a while; no answer is not kept. */
  private brewVersion(name: string, cask: boolean): Promise<string | null> {
    const key = `${cask} ${name}`;
    const held = this.brewVersions.get(key);
    if (held && Date.now() - held.at < 10 * 60_000) return held.version;
    const version = this.updates.brewLatest(name, cask);
    this.brewVersions.set(key, { at: Date.now(), version });
    void version.then((answer) => answer === null && this.brewVersions.delete(key));
    return version;
  }

  async updateOf(engineId: string): Promise<CliUpdate | null> {
    const engine = this.ctx.agent.engineOf(engineId);
    const found = engine && (await this.findUpdate(engine));
    if (!found || !isNewer(found.latest, found.current)) return null;
    const { pkg, cli, current, latest, source } = found;
    const inUse = this.ctx.agent.activeRuns().some(({ run }) => run.engine === engineId) || (await this.updates.running(cli.name, pkg));
    return { current, latest, source: source.kind, inUse, ...(source.kind === "manual" && source.command ? { command: source.command } : {}) };
  }

  private async settle(engineId: string, ok: boolean): Promise<void> {
    const engine = this.ctx.agent.engineOf(engineId);
    if (!engine || !this.managed?.stateOf(engineId)?.trial) return;
    // Only a test that ran on Tomrade's copy says anything about it.
    if ((await engine.available()).cli?.source !== "managed") return;
    this.managed.settle(engineId, ok);
  }

  state(engineId: string): EngineSetupProgress | null {
    return this.runs.get(engineId)?.progress ?? null;
  }

  cancel(engineId: string): boolean {
    const run = this.runs.get(engineId);
    if (!run?.abort) return false;
    run.abort.abort();
    return true;
  }

  start(engineId: string, step: EngineSetupStep, options: SetupStartOptions = {}): EngineSetupProgress {
    const held = this.runs.get(engineId);
    if (held?.abort && held.progress.step === step) return held.progress;
    if (held?.abort) throw new Error(`${engineId} is still busy with its ${held.progress.step} step — cancel it first`);
    const engine = this.ctx.agent.engineOf(engineId);
    if (!engine) throw new Error(`No engine "${engineId}"`);
    const abort = new AbortController();
    const run: Running = { progress: { engineId, step, phase: "running" }, abort };
    this.runs.set(engineId, run);
    // The state answers with the latest at once; the broadcast is paced, so a chatty installer does not flood the window.
    const broadcast = paced((progress) => this.ctx.get("ipc")?.send("agentSetup.event", progress));
    const report = (progress: EngineSetupProgress) => {
      run.progress = progress;
      broadcast(progress);
    };
    const task = step === "sign-in" ? this.signIn(engine, report, abort.signal, options.method)
      : options.update ? this.update(engine, report, abort.signal, options.registry)
      : options.managed ? this.installManaged(engine, report, abort.signal, options.registry)
      : this.install(engine, report, abort.signal, options.registry);
    task
      .catch((error: unknown) => {
        report({ engineId, step, phase: "failed", failure: { kind: "exit", message: error instanceof Error ? error.message : String(error) } });
      })
      .finally(() => {
        run.abort = null;
      });
    return run.progress;
  }

  private async install(engine: Engine, report: (p: EngineSetupProgress) => void, signal: AbortSignal, registry?: string): Promise<void> {
    await runInstall({
      engineId: engine.id,
      installers: engine.local?.setup?.installers ?? [],
      host: this.host,
      // An archive lands in a folder of Tomrade's own that the locator already reads; one it still misses becomes the engine's command, so no one edits Settings.
      adopt: async (file) => {
        const agent = this.ctx.agent.settingsOf();
        this.ctx.settings.set({ ...this.ctx.settings.get(), agent: { ...agent, engines: { ...agent.engines, [engine.id]: { ...(agent.engines[engine.id] ?? {}), command: file } } } });
      },
      detect: async () => {
        const state = await engine.available({ fresh: true });
        const cli = state.cli;
        // A desktop app's own copy does not count: installing puts the official CLI ahead of it.
        return {
          ready: cli?.state === "ready" && !cli.insideApp,
          ...(cli?.version ? { version: cli.version } : {}),
          ...(cli?.state === "broken" && cli.path ? { path: cli.path } : {}),
          ...(cli?.error ?? state.reason ? { error: cli?.error ?? state.reason } : {})
        };
      },
      report,
      signal,
      ...(registry ? { registry } : {})
    });
  }

  /** The copy in use brought to its newest version by what installed it. One npm left broken is put back as it was. */
  private async update(engine: Engine, report: (p: EngineSetupProgress) => void, signal: AbortSignal, registry?: string): Promise<void> {
    const engineId = engine.id;
    const fail = (failure: EngineSetupFailure) => report({ engineId, step: "install", phase: "failed", failure });
    const found = await this.findUpdate(engine);
    if (!found) return fail({ kind: "exit", message: `the newest version of ${engine.title} could not be looked up` });
    const { pkg, cli, current, latest, source } = found;
    // It moved on by itself since it was offered.
    if (!isNewer(latest, current)) return report({ engineId, step: "install", phase: "done", version: current });
    const installer = updateInstaller(source, pkg, latest, this.host.platform);
    const check = engine.local?.checkCli;
    if (!installer || !check) return fail({ kind: "unsupported", message: `Tomrade cannot tell how ${cli.path} was installed` });
    // This very file, not whichever copy the lookup falls back to when it breaks.
    const look = async () => {
      const state = await check(cli.path);
      const version = state.ok ? versionIn(state.version) : null;
      return version ? { version } : { error: state.ok ? `${cli.name} does not say its version` : state.error };
    };
    // The update belongs where the copy lies, never in Tomrade's own npm prefix.
    const { TOMRADE_NPM_PREFIX: _, ...env } = this.host.env;
    const host: SetupHost = { ...this.host, env };
    let kept: Awaited<ReturnType<typeof keepPackage>> | null = null;
    if (source.kind === "npm") {
      report({ engineId, step: "install", phase: "running", installer: "npm", startedAt: Date.now() });
      try {
        kept = await this.updates.keep(source.prefix, pkg, this.host.platform);
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException;
        return fail(classifyFailure({ code: null, output: "", error: { message, ...(code ? { code } : {}) } }));
      }
    }
    let last: EngineSetupProgress | undefined;
    try {
      const end = await runInstall({
        engineId,
        installers: [installer],
        host,
        exec: this.updates.exec,
        resolve: async (_installer, mirror) =>
          source.kind === "npm" ? installerLaunch({ kind: "npm", package: `${pkg}@${latest}` }, host, mirror, source.prefix)
          : source.kind === "brew" ? { launch: bareLaunch("brew", host.env), args: ["upgrade", source.cask ? "--cask" : "--formula", source.name] }
          : { launch: await localCli(cli.name).launch(chosenCommand(this.ctx, engineId)), args: source.kind === "self" ? source.args : [] },
        detect: async () => {
          const now = await look();
          if (!now.version) return { ready: false, path: cli.path, error: now.error };
          return isNewer(now.version, current) ? { ready: true, version: now.version } : { ready: false, kind: "exit", error: `${cli.name} is still ${now.version}` };
        },
        // The end waits: a copy that broke is put back before the failure shows.
        report: (progress) => (progress.phase === "failed" ? (last = progress) : report(progress)),
        signal,
        ...(registry ? { registry } : {})
      }).catch((error: unknown): EngineSetupProgress => ({ engineId, step: "install", phase: "failed", failure: { kind: "exit", message: error instanceof Error ? error.message : String(error) } }));
      if (end.phase === "failed") {
        last ??= end;
        if (kept && !(await look()).version) {
          const why = last.failure?.message ?? "the update failed";
          try {
            await kept.restore();
            const back = await look();
            if (!back.version) last = { ...last, failure: { kind: "exit", message: `${why}; ${current} was put back but does not run: ${back.error}`, path: cli.path } };
          } catch (error) {
            // The only good copy left: it stays, and the failure says where.
            last = { ...last, failure: { kind: "exit", message: `${why}; ${current} could not be put back (${(error as Error).message}). Its files are kept in ${kept.at}`, path: cli.path } };
            kept = null;
          }
        }
      }
    } finally {
      // Left over, it only takes room, and the next update clears it.
      await kept?.drop().catch((error: unknown) => this.ctx.logger("agent-setup").warn(error));
      await engine.available({ fresh: true }).catch((error: unknown) => this.ctx.logger("agent-setup").warn(error));
    }
    if (last) report(last);
  }

  /**
   * Tomrade's own copy: the newest version into a folder of its own, checked to
   * run, then put on trial — first for this agent until a test message says
   * whether it stays. The person's npm, PATH and global folder are untouched.
   */
  private async installManaged(engine: Engine, report: (p: EngineSetupProgress) => void, signal: AbortSignal, registry?: string): Promise<void> {
    const engineId = engine.id;
    const pkg = await this.packageOf(engine);
    const cli = (await engine.available()).cli;
    const npm = this.managed?.npm(await this.host.npm());
    if (!this.managed || !pkg || !cli) return void report({ engineId, step: "install", phase: "failed", failure: { kind: "unsupported", message: `${engine.title} has no npm package Tomrade can install itself` } });
    if (!npm) return void report({ engineId, step: "install", phase: "failed", failure: { kind: "not-found", message: "npm was not found — update Tomrade, which brings its own" } });
    const managed = this.managed;
    report({ engineId, step: "install", phase: "running", installer: "npm", stage: "resolve", startedAt: Date.now() });
    const offer = await managed.offer(pkg, npm, registry);
    if ("failure" in offer) return void report({ engineId, step: "install", phase: "failed", installer: "npm", failure: offer.failure });
    const state = { cli: cli.name, package: pkg };
    const prefix = managed.prefix(engineId, offer.version);
    const end = await runInstall({
      engineId,
      installers: [{ kind: "npm", package: pkg }],
      host: this.host,
      resolve: async (_installer, mirror) => {
        fs.mkdirSync(prefix, { recursive: true });
        const npmrc = await managed.writeNpmrc(npm, prefix, signal);
        return { launch: managed.installing(npm), args: installArgs({ package: pkg, version: offer.version, prefix, npmrc, ...(mirror ? { registry: mirror } : {}) }) };
      },
      detect: () => managed.check(engineId, state, offer.version),
      report,
      signal,
      ...(registry ? { registry } : {})
    });
    if (end.phase !== "done") return managed.discard(engineId, offer.version);
    // The person's own copy ran and still brought them here: its test failed, so Tomrade's goes first from now on. A newer Tomrade copy goes where the one before it did.
    managed.begin(engineId, { ...state, version: offer.version, prefer: cli.source === "managed" ? !!managed.stateOf(engineId)?.prefer : cli.state === "ready" });
  }

  private async signIn(engine: Engine, report: (p: EngineSetupProgress) => void, signal: AbortSignal, method?: string): Promise<void> {
    const signInRun = engine.local?.setup?.signInRun;
    // The engine's probe over a fresh look: exactly what "ready" means everywhere else.
    const probe = async () => (await engine.available({ fresh: true })).ok;
    const state = await engine.available({ fresh: true });
    if (state.ok) return void report({ engineId: engine.id, step: "sign-in", phase: "done" });
    // What it needs is not a sign-in (a model to pick, a service down): say that instead of waiting on one.
    if (state.need && state.need !== "sign-in") {
      return void report({ engineId: engine.id, step: "sign-in", phase: "failed", failure: { kind: "exit", message: state.reason ?? state.need } });
    }
    const own = engine.local?.signIn;
    if (own) return this.signInOwn(engine, own, probe, report, signal, method);
    // The locator's own launch: a desktop app's copy or Tomrade's own copy through its runtime, the folders a fresh PATH added ahead.
    const launch = signInRun && state.cli?.path ? await localCli(state.cli.name).launch(chosenCommand(this.ctx, engine.id)) : null;
    const start = signInRun && launch
      ? () => {
          const takes: ((text: string) => void)[] = [];
          const result: Promise<SetupRunResult> = runCommand(launch, signInRun.args, {
            signal,
            timeoutMs: 10 * 60_000,
            env: this.host.env,
            onOutput: (text) => takes.forEach((take) => take(text))
          });
          return { result, onOutput: (take: (text: string) => void) => void takes.push(take) };
        }
      : null;
    await runSignIn({ engineId: engine.id, start, probe, report, signal });
  }

  /** The ways the agent itself offers, each step showing them: its own method run and watched, a terminal one left to the terminal. */
  private async signInOwn(engine: Engine, own: EngineSignIn, probe: () => Promise<boolean>, report: (p: EngineSetupProgress) => void, signal: AbortSignal, chosen?: string): Promise<void> {
    const methods = await own.methods(signal);
    const runnable = methods.filter((m) => m.kind !== "other");
    const method = runnable.find((m) => m.id === chosen) ?? runnable.find((m) => m.kind === "agent") ?? runnable[0];
    const shown = (progress: EngineSetupProgress) => report({ ...progress, methods, ...(method ? { method: method.id } : {}) });
    if (!method) {
      return shown({ engineId: engine.id, step: "sign-in", phase: "failed", failure: { kind: "unsupported", message: `${engine.title} offers no way to sign in that Tomrade can start` } });
    }
    if (method.kind === "terminal") await own.start(method.id, { signal, onOutput: () => {} });
    const start = method.kind === "agent"
      ? () => {
          const takes: ((text: string) => void)[] = [];
          const result: Promise<SetupRunResult> = own.start(method.id, { signal, onOutput: (text) => takes.forEach((take) => take(text)) }).then(
            () => ({ code: 0, output: "" }),
            (error: unknown) => ({ code: null, output: "", error: { message: error instanceof Error ? error.message : String(error) } })
          );
          return { result, onOutput: (take: (text: string) => void) => void takes.push(take) };
        }
      : null;
    await runSignIn({ engineId: engine.id, start, probe, report: shown, signal });
  }
}

export default AgentSetup;
export { applicableInstallers, classifyFailure, installerLaunch, machineSetupHost, runArchive, runCommand, runInstall, runSignIn } from "./run.js";
export { ArchiveError, archiveDir, listZip, unpackArchive, type ArchiveTarget } from "./archive.js";
export { ManagedCopies, type ManagedConfig, type ManagedOffer, type ManagedState } from "./managed.js";
export type { ArchiveResponse, InstallDeps, SetupHost, SetupRunResult, SignInDeps } from "./run.js";
export { brewLatest, followsLatest, isNewer, keepPackage, runsCli, updateSource, versionIn, type CliUpdate, type UpdateSource } from "./updates.js";
