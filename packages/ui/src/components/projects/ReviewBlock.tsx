import type { TicketReviewPrefs } from "@tomradex/change-review";
import { useProjectReviewPrefs, useSetProjectReviewPrefs } from "~/lib/changes";
import { useI18n } from "~/lib/i18n";
import { readableError, useToast } from "~/lib/toast";

type Choice = "follow" | "on" | "off";
const choiceOf = (value: boolean | null): Choice => (value === null ? "follow" : value ? "on" : "off");
const valueOf = (choice: string): boolean | null => (choice === "on" ? true : choice === "off" ? false : null);

/** The project's word on agent reviews after delivery, on this computer: each switch on, off, or as Settings › Agent review says. */
export function ReviewBlock({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const prefs = useProjectReviewPrefs(projectId);
  const set = useSetProjectReviewPrefs(projectId);
  if (!prefs.data) return null;
  const { own, machine } = prefs.data;
  const onOff = (value: boolean) => t(value ? "codeLink.settingOn" : "codeLink.settingOff");
  const change = (patch: Partial<TicketReviewPrefs>) => set.mutate(patch, { onError: (error) => toast({ body: readableError(error) }) });
  return (
    <div className="project-settings-section stack-3" data-testid="project-review-prefs">
      <div className="row" style={{ alignItems: "flex-start", gap: "var(--space-3)" }}>
        <div className="field" style={{ flex: 1 }}>
          <label htmlFor="prReviewAuto">{t("codeLink.reviewAutoLabel")}</label>
          <select id="prReviewAuto" className="select" data-testid="project-review-auto" value={choiceOf(own.autoReview)} disabled={set.isPending} onChange={(event) => change({ autoReview: valueOf(event.target.value) })}>
            <option value="follow">{t("codeLink.projectReviewFollow", { value: onOff(machine.autoReview) })}</option>
            <option value="on">{t("codeLink.reviewOn")}</option>
            <option value="off">{t("codeLink.reviewOff")}</option>
          </select>
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label htmlFor="prReviewHandBack">{t("codeLink.reviewHandBackLabel")}</label>
          <select id="prReviewHandBack" className="select" data-testid="project-review-hand-back" value={choiceOf(own.autoHandBack)} disabled={set.isPending} onChange={(event) => change({ autoHandBack: valueOf(event.target.value) })}>
            <option value="follow">{t("codeLink.projectReviewFollow", { value: onOff(machine.autoHandBack) })}</option>
            <option value="on">{t("codeLink.handBackOn")}</option>
            <option value="off">{t("codeLink.handBackOff")}</option>
          </select>
        </div>
      </div>
      <p className="meta-txt">{t("codeLink.projectReviewHint")}</p>
    </div>
  );
}
