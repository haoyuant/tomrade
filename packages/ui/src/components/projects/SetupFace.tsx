import { useIsMutating, useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Project } from "@tomradex/domain";
import { DialogBody, DialogFoot, DialogHead } from "~/components/ui/dialog";
import { Eyebrow, SectionHead, Tag } from "~/components/ui/atoms";
import { invoke } from "~/lib/api";
import { useBindFiles, useFilesBackends, useFilesInfo, useFilesSyncPolicy, useFilesTree } from "~/lib/files";
import { syncFileCounts } from "~/lib/files-sync-policy";
import { useI18n } from "~/lib/i18n";
import { filesRepoNameFor, isRepoName, repoNameFor, setupPlans, type PlaceKind, type SetupPlan } from "~/lib/places";
import { useBindStorage, useSetExports, useSetLocalOnly, useStorageConnection, useStorageInfo, useStorageProviders } from "~/lib/queries";
import { useToast } from "~/lib/toast";
import { ConnectionPanel, message } from "./destination";
import { PLACE_WORDS } from "./PlacesBlock";

/** The one host that can make a repository for the person; another would be another plan in the list. */
const HOST = "github";
/** So many of the folder's other names are shown before the rest is counted. */
const NAMES = 6;

interface RepoConfig extends Record<string, unknown> {
  owner: string;
  repo: string;
  branch: string;
}

const full = (c: Pick<RepoConfig, "owner" | "repo">) => `${c.owner}/${c.repo}`;

/**
 * The remotes of the project's data and files in one step. It only fills what
 * has none; the code's repositories and any remote already there stay as they
 * are. What was done before a failure stays done, and the face then offers the rest.
 */
export function SetupFace({ project, fresh = false, onLeave, onOwn }: {
  project: Project;
  /** Right after the project was made: leaving is "later", not "back". */
  fresh?: boolean;
  onLeave: () => void;
  /** Choose an existing repository by hand, on the page that has the fields for it. */
  onOwn?: (kind: PlaceKind) => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const info = useStorageInfo(project.id).data;
  const files = useFilesInfo(project.id).data;
  const providers = useStorageProviders();
  const backends = useFilesBackends();
  const provider = providers.data?.find((p) => p.id === HOST);
  const hosted = !!provider && !!backends.data?.some((b) => b.id === HOST);
  const connection = useStorageConnection(provider?.connection ? HOST : undefined).data;
  const tree = useFilesTree(project.id);
  const policy = useFilesSyncPolicy(project.id);
  const setExports = useSetExports(project.id);
  const setLocalOnly = useSetLocalOnly(project.id);
  const bindData = useBindStorage(project.id);
  const bindFiles = useBindFiles(project.id);

  const loaded = !!info && !!files && !!providers.data && !!backends.data;
  const live = loaded ? setupPlans(info, files, hosted) : null;
  /** What was on screen when the work began: binding the first would otherwise change the choices under the second. */
  const [running, setRunning] = useState<typeof live>(null);
  const offer = running ?? live;
  const [picked, setPicked] = useState<SetupPlan | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [conversations, setConversations] = useState(false);
  const [taken, setTaken] = useState<string | null>(null);
  /** Repositories made from here: a second try after a failure goes on with the one the first made. */
  const made = useRef(new Set<string>());
  const [agreed, setAgreed] = useState(false);
  // What a push would take along is asked on opening; whether the project's own repository can take the files, too.
  const besideBranch = offer?.beside?.branch;
  const checked = useQuery({ queryKey: ["storage.setupCheck", project.id, besideBranch ?? null], queryFn: () => invoke("storage.setupCheck", project.id, besideBranch), enabled: !!offer?.kinds.length, staleTime: 0, gcTime: 0 });

  // Counted outside this face, so one opened again while the work goes on does not start it twice.
  const work = useMutation({ mutationKey: ["places.setup", project.id], mutationFn: (job: () => Promise<void>) => job() });
  const busy = useIsMutating({ mutationKey: ["places.setup", project.id] }) > 0;

  const nothing = !!live && !live.kinds.length && !running;
  const left = useRef(false);
  const leave = () => {
    if (left.current) return;
    left.current = true;
    onLeave();
  };
  // Closed from outside while the work goes on: it ends in a toast, and takes nobody back here.
  useEffect(() => {
    left.current = false;
    return () => void (left.current = true);
  }, []);
  useEffect(() => {
    if (nothing) leave();
  }, [nothing]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!offer || !offer.kinds.length || !info) {
    return (
      <>
        <DialogHead title={t("places.setupTitle")} aside={<Tag tone="neutral">{project.name}</Tag>} />
        <DialogBody>
          <p className="meta-txt">{t("places.stateUnknown")}</p>
        </DialogBody>
      </>
    );
  }

  const { kinds, beside } = offer;
  const refused = !!checked.data && checked.data.branch !== null && checked.data.branch !== "free";
  const plans = offer.plans.filter((p) => (p !== "own" || onOwn) && (p !== "beside" || !refused));
  const plan = picked && plans.includes(picked) ? picked : plans[0]!;
  const both = kinds.length > 1;
  const hasData = kinds.includes("data");
  const hasFiles = kinds.includes("files");
  const base = repoNameFor(project.name, project.keyPrefix);
  const name = typed ?? (hasData ? base : filesRepoNameFor(base));
  const owner = connection?.label?.replace(/^@/, "") ?? "";
  const shownName = (repo: string) => (repo.includes("/") || !owner ? repo : `${owner}/${repo}`);
  const makes = plan === "one" || plan === "single" ? 1 : plan === "two" ? 2 : 0;
  const pushes = makes > 0 || plan === "beside";
  const connected = !provider?.connection || !!connection?.connected;
  const privates = info.exportable.filter((e) => e.private).map((e) => e.namespace);
  const filesFolder = info.dir && files?.dir?.startsWith(info.dir) ? files.dir.slice(info.dir.length + 1) : null;
  const others = pushes && hasData ? (checked.data?.others ?? []).filter((n) => n !== filesFolder) : [];
  const names = others.slice(0, NAMES).join(", ");
  const counts = tree.data ? syncFileCounts(tree.data, policy.data) : null;
  const what = (kind: PlaceKind) => t(PLACE_WORDS[kind].name);
  const words: Record<SetupPlan, [title: string, note: string]> = {
    one: [t("places.planOne"), t("places.planOneNote", { repo: shownName(name) })],
    two: [t("places.planTwo"), t("places.planTwoNote", { repo: shownName(name), files: shownName(filesRepoNameFor(name)) })],
    single: [t("places.planSingle"), shownName(name)],
    beside: [t("places.planBeside"), t("places.planBesideNote", { repo: beside ? full(beside) : "" })],
    own: [t("places.planOwn"), t("places.planOwnNote")],
    local: [t("places.planLocal"), t("places.planLocalNote")]
  };

  /** The repositories, made here: binding to one that is there would write into it. All are asked about first, so a name taken leaves none behind. */
  const make = async (names: string[]): Promise<RepoConfig[] | null> => {
    const configs: RepoConfig[] = [];
    for (const one of names) {
      const config = (await invoke("storage.draft", HOST, one)) as RepoConfig;
      configs.push(config);
    }
    const fresh = configs.filter((config) => !made.current.has(full(config)));
    for (const ask of ["storage.exists", "storage.create"] as const) {
      for (const config of fresh) {
        const there = await invoke(ask, HOST, config);
        if (there === (ask === "storage.exists")) {
          setTaken(full(config));
          return null;
        }
        if (ask === "storage.create") made.current.add(full(config));
      }
    }
    return configs;
  };

  const run = async () => {
    setRunning(offer);
    setTaken(null);
    let bound = false;
    try {
      if (plan === "local") {
        for (const kind of kinds) if (kind !== "code") await setLocalOnly.mutateAsync({ what: kind, on: true });
        toast({ body: t("places.doneLocal") });
        return leave();
      }
      if (plan === "beside" && (await checked.refetch()).data?.branch !== "free") {
        toast({ body: t("places.besideTaken", { repo: full(beside!) }) });
        return;
      }
      const repos = plan === "beside" ? [] : await make(plan === "two" ? [name, filesRepoNameFor(name)] : [name]);
      if (!repos) return;
      const late: string[] = [];
      if (hasData) {
        // Before the first push: what has gone up once stays in the repository's history.
        const exports = conversations ? [...new Set([...info.exports, ...privates])] : info.exports.filter((n) => !privates.includes(n));
        if (exports.length !== info.exports.length) await setExports.mutateAsync(exports);
        const status = await bindData.mutateAsync({ providerId: HOST, config: { ...repos[0]!, branch: "main" } });
        bound = true;
        if (status.state !== "synced") late.push(t("places.doneNotYet", { what: what("data"), detail: status.detail ?? "" }));
      }
      if (hasFiles) {
        const target = plan === "beside" ? beside! : plan === "one" ? { ...repos[0]!, branch: "files" } : { ...repos[repos.length - 1]!, branch: "main" };
        const status = await bindFiles.mutateAsync({ backendId: HOST, config: { ...target, directory: "" } });
        if (status.state !== "synced") late.push(t("places.doneNotYet", { what: what("files"), detail: status.detail ?? "" }));
      }
      if (late.length) for (const line of late) toast({ body: line });
      else toast({ body: both ? t("places.done") : t("places.doneOne", { what: what(kinds[0]!) }) });
      leave();
    } catch (error) {
      toast({ body: message(error) });
      // The name went to the project's data; the files left over need another.
      if (bound && typed) setTyped(filesRepoNameFor(typed));
    } finally {
      setRunning(null);
    }
  };

  const filesLine =
    !counts || counts.unknown
      ? t("places.willPushFilesPlain")
      : !counts.shared
        ? t("places.willPushFilesLater")
        : counts.local
          ? t("places.willPushFiles", { shared: counts.shared, local: counts.local })
          : t("places.willPushFilesAll", { n: counts.shared });
  const will = [
    makes ? t(makes === 1 ? "places.willCreateOne" : "places.willCreateTwo") : null,
    pushes && hasData ? t("places.willPushData") : null,
    pushes && hasFiles ? filesLine : null,
    plan === "local" ? t("places.willNothing") : null
  ].filter((line) => line !== null);
  const nameOk = !makes || isRepoName(name);
  // Nothing goes up before it is known what would.
  const known = !pushes || !!checked.data;

  return (
    <>
      <DialogHead title={t("places.setupTitle")} aside={<Tag tone="neutral">{project.name}</Tag>} />
      <DialogBody className="project-settings-body setup-places">
        <SectionHead title={both ? t("places.setupHeadBoth") : t(hasData ? "places.setupHeadData" : "places.setupHeadFiles")}>{!fresh && t("places.setupLede")}</SectionHead>
        <div className="setup-places__plans" role="radiogroup" aria-label={t("places.setupTitle")}>
          {plans.map((id, i) => (
            <label key={id} className="setup-places__plan" data-plan={id}>
              <input type="radio" name="setupPlan" value={id} checked={plan === id} disabled={busy} onChange={() => setPicked(id)} />
              <span>
                <strong>{words[id][0]}</strong>
                {i === 0 && plans.length > 1 && id !== "own" && id !== "local" && <Tag tone="neutral">{t("places.recommended")}</Tag>}
                <span className="meta-txt">{words[id][1]}</span>
              </span>
            </label>
          ))}
        </div>

        {pushes && !connected && provider && (
          <div>
            <p className="meta-txt">{t("places.needsAccount")}</p>
            <ConnectionPanel provider={provider} />
          </div>
        )}

        {makes > 0 && (
          <div className="field">
            <label htmlFor="setupRepo">{t("places.repoName")}</label>
            <input
              id="setupRepo"
              className="input num"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              value={name}
              aria-invalid={!nameOk || !!taken}
              onChange={(e) => {
                setTyped(e.target.value.trim());
                setTaken(null);
              }}
            />
            {taken ? (
              <span className="meta-txt" role="alert" style={{ color: "var(--danger)" }}>
                {t("places.repoTaken", { repo: taken })}
              </span>
            ) : (
              !nameOk && <span className="meta-txt" role="alert" style={{ color: "var(--danger)" }}>{t("places.repoNameNote")}</span>
            )}
          </div>
        )}

        {will.length > 0 && (
          <div className="stack-2">
            <Eyebrow>{t("places.will")}</Eyebrow>
            <ul className="dash-list">
              {will.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        )}

        {others.length > 0 && (
          <div className="stack-2 setup-others">
            <p className="meta-txt dense cli-warn">{t("places.others", { names: others.length > NAMES ? t("places.othersMore", { names, n: others.length - NAMES }) : names })}</p>
            <label className="cfg-row">
              <input type="checkbox" checked={agreed} disabled={busy} onChange={(e) => setAgreed(e.target.checked)} />
              <span className="cfg-name">{t("places.othersAgree")}</span>
            </label>
          </div>
        )}

        {pushes && hasData && privates.length > 0 && (
          <div className="stack-2">
            <div className="cfg-row">
              <span className="cfg-name">{t("places.conversations")}</span>
              <button type="button" className="switch setup-conversations" role="switch" aria-checked={conversations} aria-label={t("places.conversations")} disabled={busy} onClick={() => setConversations((v) => !v)} />
            </div>
            <p className="meta-txt dense">{t("places.conversationsNote")}</p>
            {checked.data?.heldPrivate && <p className="meta-txt dense cli-warn">{t("places.conversationsEarlier")}</p>}
          </div>
        )}
        {!onOwn && <p className="meta-txt dense">{t("places.laterNote")}</p>}
      </DialogBody>
      <DialogFoot>
        <button type="button" className="btn btn-ghost setup-leave" disabled={busy && !fresh} onClick={leave}>
          {t(fresh ? "places.later" : "places.back")}
        </button>
        <button type="button" className="btn btn-primary setup-submit" disabled={busy || (pushes && !connected) || !nameOk || !known || (others.length > 0 && !agreed)} onClick={() => (plan === "own" ? onOwn?.(kinds[0]!) : work.mutate(run))}>
          {busy ? t("places.working") : t(plan === "local" ? "places.keepLocal" : plan === "own" ? "places.submitOwn" : plan === "beside" ? "places.submitBeside" : "places.submit")}
        </button>
      </DialogFoot>
    </>
  );
}
