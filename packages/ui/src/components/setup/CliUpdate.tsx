import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { EngineView } from "@tomradex/agent";
import { useCurrentProject } from "~/components/dialogs/plugins/parts";
import { invoke } from "~/lib/api";
import { useI18n } from "~/lib/i18n";
import { keys } from "~/lib/queries";
import { useSetupChain } from "~/lib/setupChain";
import { ChainSteps } from "./SetupChain";

/** The newer version of an agent's CLI, asked once an hour at most while a screen shows the agent. */
export function useCliUpdate(engine: EngineView) {
  const cli = engine.cli;
  const has = cli?.state === "ready" && !cli.insideApp && cli.name !== "npx" && !!engine.setup?.installers?.some((installer) => installer.kind === "npm");
  return useQuery({ queryKey: keys.agentSetup.update(engine.id), queryFn: () => invoke("agentSetup.update", engine.id), enabled: has, staleTime: 60 * 60_000, retry: false });
}

/** A newer version of the CLI in use: one press updates it the way it was installed, then tests it; nothing happens before that press. */
export function CliUpdateRow({ engine }: { engine: EngineView }) {
  const { t, tx } = useI18n();
  const qc = useQueryClient();
  const query = useCliUpdate(engine);
  const update = query.data;
  const [asking, setAsking] = useState(false);
  const chain = useSetupChain(engine, useCurrentProject() ?? null);
  const version = engine.cli?.version;
  const ended = !!chain.run && !chain.running;
  // Updated here, or by the person elsewhere: what was offered may be what now runs.
  const seen = useRef({ version, ended });
  useEffect(() => {
    if (seen.current.version === version && seen.current.ended === ended) return;
    seen.current = { version, ended };
    void qc.invalidateQueries({ queryKey: keys.agentSetup.update(engine.id) });
  }, [qc, engine.id, version, ended]);
  // The CLI may have been started since this was asked: that is said first, and another press goes on.
  const run = async () => {
    if (!update) return;
    setAsking(true);
    const now = await query.refetch().finally(() => setAsking(false));
    if (now.data?.inUse && !update.inUse) return;
    chain.startUpdate(update.source === "managed");
  };
  if (!update && !chain.run) return null;
  return (
    <div className="setup-chain" data-testid={`cli-update-${engine.id}`}>
      {update && !chain.running && (
        <>
          <span className="row" style={{ gap: "var(--space-2)" }}>
            <span className="meta-txt">{t("setup.updateAvailable", { latest: update.latest, current: update.current })}</span>
            {update.source !== "manual" && (
              <button type="button" className="btn btn-secondary btn-sm" data-testid={`cli-update-run-${engine.id}`} disabled={asking} onClick={() => void run()}>
                {t("setup.updateRun")}
              </button>
            )}
          </span>
          {update.source === "manual" ? (
            <span className="meta-txt">{update.command ? tx("setup.updateByHand", { command: <code>{update.command}</code> }) : t("setup.updateUnknown")}</span>
          ) : (
            update.inUse && <span className="meta-txt" data-testid={`cli-update-in-use-${engine.id}`}>{t("setup.updateInUse", { name: engine.title })}</span>
          )}
        </>
      )}
      {chain.running && (
        <button type="button" className="btn btn-ghost btn-xs" onClick={chain.cancel}>
          {t("setup.cancelSetup")}
        </button>
      )}
      {chain.run && <ChainSteps engine={engine} chain={chain} />}
    </div>
  );
}
