import type { BrokenOf } from "@tomradex/memory";
import { Spacer } from "~/components/ui/atoms";
import { useConfirm } from "~/lib/confirm";
import { useI18n } from "~/lib/i18n";
import { useDropBroken } from "~/lib/memory";
import { errorSpec, useToast } from "~/lib/toast";

/** What is kept and does not read, said on the page it would be on, with the way to be rid of it. */
export function MemoryBroken({ projectId, of, n, seen }: { projectId: string; of: BrokenOf; n: number; seen: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();
  const drop = useDropBroken(projectId, of);
  if (!n) return null;
  const remove = async () => {
    if (await confirm({ body: t(of === "rules" ? "memory.dropBrokenConfirm" : "lessons.dropBrokenConfirm"), yes: t("common.remove") })) drop.mutate(seen, { onError: (err) => toast(errorSpec(err)) });
  };
  return (
    <div className="row memory-actions" role="alert">
      <p className="meta-txt dense">{t(of === "rules" ? "memory.broken" : "lessons.broken", { n })}</p>
      <Spacer />
      <button type="button" className="btn btn-ghost" data-testid="drop-broken" disabled={drop.isPending} onClick={() => void remove()}>{t("common.remove")}</button>
    </div>
  );
}
