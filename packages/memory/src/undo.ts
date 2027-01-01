import type { Author, UndoRecord } from "@tomradex/domain";
import type { Db } from "@tomradex/db";
import type {} from "@tomradex/hub";
import type { RunChange, UndoProvider } from "@tomradex/oplog";
import type { Context } from "cordis";
import type { Keeper } from "./keeper.js";
import type { Written } from "./ledger.js";
import type { InTurn } from "./screens.js";
import { NAMESPACE } from "./tables.js";

/** What was written to the memory, as part of the project's own history. */
export function undoing(ctx: Context, keeper: Keeper, inTurn: InTurn): UndoProvider {
  const { ledger } = keeper;
  const opened = (projectId: string) => (ctx.db as Db).has(projectId);
  const rowOf = (projectId: string, id: string): Written => {
    const row = ledger.one(projectId, Number(id));
    if (!row) throw new Error(keeper.words()("undoGone"));
    return row;
  };
  const opOf = ({ changes }: Written): RunChange["op"] => (changes.every((c) => !c.before) ? "created" : changes.every((c) => !c.after) ? "deleted" : "updated");
  return {
    id: NAMESPACE,
    timeline: (projectId, limit) => (opened(projectId) ? ledger.history(projectId, limit).map((row): UndoRecord => ({
      ref: `${NAMESPACE}:${row.seq}`, provider: NAMESPACE, id: String(row.seq), entity: "memory", entityId: String(row.seq), op: opOf(row), label: row.label, target: null,
      by: row.origin.by as Author, at: row.at, runId: row.origin.runId, device: ctx.hub.deviceId, undoneAt: row.undoneAt, undoable: true
    })) : []),
    undo: async (projectId, id) => {
      const row = rowOf(projectId, id);
      await inTurn(projectId, () => keeper.revert(row));
      return keeper.words()("undid", { label: row.label });
    },
    redo: async (projectId, id) => {
      const row = rowOf(projectId, id);
      await inTurn(projectId, () => keeper.revert(row, true));
      return keeper.words()("redid", { label: row.label });
    },
    forget: (projectId) => ledger.forgetUndone(projectId),
    runChanges: (projectId, runId) => (opened(projectId) ? ledger.of(projectId, { runId }).reverse().map((row) => ({ key: row.label, label: "", op: opOf(row) })) : []),
    undoRun: async (projectId, runId) => (opened(projectId) ? inTurn(projectId, () => keeper.takeBack(projectId, { runId })) : { reverted: 0, kept: [] })
  };
}
