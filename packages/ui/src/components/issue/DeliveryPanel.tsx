import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DeliveryResource, Item } from "@tomradex/domain";
import { FilePickerDialog } from "~/components/files/FilePickerDialog";
import { Icon } from "~/components/icons";
import { invoke } from "~/lib/api";
import { useAttachFiles, useImportForTicket, useTicketFolder } from "~/lib/files";
import { useFileWindow } from "~/lib/fileWindow";
import { invalidateWorkspace, keys } from "~/lib/queries";
import { errorSpec, readableError, useToast } from "~/lib/toast";
import { useI18n } from "~/lib/i18n";
import { SavePlaybook } from "./SavePlaybook";
import { reportAction } from "~/lib/analytics";

/** A resource opens the version it pinned, never the file's current head. */
function ResourceLink({ item, resource }: { item: Item; resource: DeliveryResource }) {
  const openFile = useFileWindow(item.projectId);
  const pin = { id: resource.file.fileId, v: resource.file.versionId };
  return (
    <Link
      className="file-ref"
      to="/p/$projectId/f/$"
      params={{ projectId: item.projectId, _splat: "" }}
      search={pin}
      title={resource.file.versionId}
      data-resource={resource.id}
      onClick={(e) => {
        e.preventDefault();
        openFile("", pin);
      }}
    >
      <Icon name="i-file" size={12} />
      {resource.name}
    </Link>
  );
}

/** Selection is the Files tree's, preview the Files screen's; this panel pins versions and presents delivery metadata. */
export function DeliveryPanel({ item }: { item: Item }) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const toast = useToast();
  const [report, setReport] = useState("");
  const [comment, setComment] = useState("");
  const [selected, setSelected] = useState<string[] | null>(null);
  const [picking, setPicking] = useState<"input" | "output" | null>(null);
  const attach = useAttachFiles(item.projectId);
  const importFor = useImportForTicket(item.projectId);
  const landing = useTicketFolder(item.projectId, picking ? item.id : null);
  const deliveries = useQuery({ queryKey: keys.deliveries(item.projectId, item.id, item.version), queryFn: () => invoke("items.deliveries", item.projectId, item.id) });
  const current = deliveries.data?.find(d => d.state === "active") ?? deliveries.data?.at(-1);
  const evidence = item.evidence;
  const outputs = evidence.resources.filter(r => r.role === "output" && r.deliveryId === current?.id);
  const inputs = evidence.resources.filter(r => r.role === "input");
  const submission = evidence.submissions.filter(s => s.deliveryId === current?.id).at(-1);
  const review = evidence.reviews.find(r => r.submissionId === submission?.id);
  const open = item.status !== "done" && item.status !== "cancelled";
  const mutate = useMutation({
    mutationFn: async (action: "submit" | "accepted" | "changes-requested") => {
      if (action === "submit") return invoke("items.submitDelivery", item.projectId, item.id, { report, artifactIds: (selected ?? outputs.map(r => r.id)).filter(id => outputs.some(r => r.id === id)) });
      if (!submission) throw new Error(t("fields.noSubmission"));
      return invoke("items.reviewDelivery", item.projectId, item.id, { submissionId: submission.id, decision: action, comment }, item.version);
    },
    onSuccess: (_, action) => {
      reportAction("backlog.delivery", action === "submit" ? "submit" : action === "accepted" ? "accept" : "request_changes");
      setReport(""); setComment(""); setSelected(null);
    },
    onError: error => toast(errorSpec(error)),
    onSettled: () => { invalidateWorkspace(qc, item.projectId); void qc.invalidateQueries({ queryKey: keys.deliveriesAll(item.projectId, item.id) }); }
  });
  if (item.kind !== "ticket") return null;
  return <section className="detail-sect stack-3" data-testid="delivery-panel" aria-label={t("fields.delivery")}>
    <h3>{t("fields.delivery")}{current ? ` · ${current.sequence}` : ""}</h3>
    {inputs.length > 0 && <div><span className="meta-txt">{t("fields.inputMaterials")}</span><ul className="resource-list">{inputs.map(r => <li key={r.id}><ResourceLink item={item} resource={r} /></li>)}</ul></div>}
    {outputs.length > 0 && <div><span className="meta-txt">{t("fields.outputArtifacts")}</span><ul className="resource-list">{outputs.map(r => <li key={r.id}>
      {open && <input type="checkbox" aria-label={r.name} checked={(selected ?? outputs.map(o => o.id)).includes(r.id)} onChange={event => {
        const ids = selected ?? outputs.map(o => o.id);
        setSelected(event.target.checked ? [...ids, r.id] : ids.filter(id => id !== r.id));
      }} />} <ResourceLink item={item} resource={r} />
    </li>)}</ul></div>}
    {open && <div className="row" style={{ flexWrap: "wrap" }}>
      <button className="btn btn-ghost delivery-add-input" type="button" disabled={attach.isPending} onClick={() => setPicking("input")}><Icon name="i-file" size={13} />{t("files.addMaterial")}</button>
      <button className="btn btn-ghost delivery-add-output" type="button" disabled={attach.isPending} onClick={() => setPicking("output")}><Icon name="i-file" size={13} />{t("files.addOutput")}</button>
    </div>}
    {picking && <FilePickerDialog projectId={item.projectId} open={!!picking} onOpenChange={o => !o && setPicking(null)} title={t("files.pickTitle")} busy={attach.isPending || importFor.isPending} landing={landing.data ?? null} onPick={entries => {
      const role = picking;
      attach.mutate({ itemId: item.id, paths: entries.map(entry => entry.path), role }, {
        onSuccess: () => { setPicking(null); toast({ body: t("files.attachedManyToast", { n: entries.length, key: item.key }) }); },
        onError: error => toast(errorSpec(error))
      });
    }} onImport={sources => {
      const role = picking;
      importFor.mutate({ itemId: item.id, sources, role }, {
        onSuccess: () => { setPicking(null); toast({ body: t("files.attachedManyToast", { n: sources.length, key: item.key }) }); },
        onError: error => toast(errorSpec(error))
      });
    }} />}
    {open && <div className="stack-2">
      <textarea className="input" data-testid="delivery-report" aria-label={t("fields.completionReport")} placeholder={t("fields.completionReport")} value={report} onChange={e => setReport(e.target.value)} />
      <button className="btn btn-secondary" data-testid="delivery-submit" type="button" disabled={!report.trim() || mutate.isPending || deliveries.isLoading} onClick={() => mutate.mutate("submit")}>{t("fields.submitReview")}</button>
    </div>}
    {open && item.status === "verifying" && submission && !review && <div className="stack-2">
      <p style={{ whiteSpace: "pre-wrap" }}>{submission.report}</p>
      <textarea className="input" aria-label={t("fields.reviewComment")} placeholder={t("fields.reviewComment")} value={comment} onChange={e => setComment(e.target.value)} />
      <div className="row">
        <button className="btn btn-primary" data-testid="delivery-accept" type="button" disabled={mutate.isPending} onClick={() => mutate.mutate("accepted")}>{t("fields.acceptDelivery")}</button>
        <button className="btn btn-secondary" data-testid="delivery-changes" type="button" disabled={mutate.isPending} onClick={() => mutate.mutate("changes-requested")}>{t("fields.requestChanges")}</button>
      </div>
    </div>}
    {submission && review && item.status !== "cancelled" && <div className="stack-2" data-testid="delivery-verdict">
      <p className="meta-txt">{t(review.decision === "accepted" ? "fields.accepted" : "fields.changesRequested")}</p>
      <textarea className="input" aria-label={t("fields.reviewComment")} placeholder={t("fields.reviewComment")} value={comment} onChange={e => setComment(e.target.value)} />
      <div className="row">
        {review.decision !== "accepted" && <button className="btn btn-primary" data-testid="delivery-reaccept" type="button" disabled={mutate.isPending} onClick={() => mutate.mutate("accepted")}>{t("fields.acceptAfterAll")}</button>}
        {review.decision !== "changes-requested" && <button className="btn btn-secondary" data-testid="delivery-rechanges" type="button" disabled={mutate.isPending} onClick={() => mutate.mutate("changes-requested")}>{t("fields.requestChangesInstead")}</button>}
      </div>
    </div>}
    <SavePlaybook item={item} />
    {mutate.isError && <div className="stack-2" role="alert" data-testid="delivery-error">
      <p className="meta-txt">{t(String(mutate.error).includes("version conflict") ? "fields.reviewStale" : "fields.reviewFailed", { reason: readableError(mutate.error) })}</p>
      <button className="btn btn-ghost" type="button" disabled={mutate.isPending} onClick={() => mutate.mutate(mutate.variables!)}>{t("fields.retry")}</button>
    </div>}
    {evidence.submissions.length > 0 && <details><summary>{t("fields.deliveryHistory")}</summary>
      {evidence.submissions.map(s => {
        const r = evidence.reviews.find(candidate => candidate.submissionId === s.id);
        const sequence = deliveries.data?.find(d => d.id === s.deliveryId)?.sequence;
        return <div className="stack-2" key={s.id}>
          <p className="meta-txt">{sequence ? `${sequence} · ` : ""}{r ? t(r.decision === "accepted" ? "fields.accepted" : "fields.changesRequested") : t("fields.submitted")}</p>
          <p style={{ whiteSpace: "pre-wrap" }}>{s.report}</p>
          {s.artifactIds.length > 0 && <ul className="resource-list">{s.artifactIds.map(id => { const artifact = evidence.resources.find(a => a.id === id); return <li key={id}>{artifact ? <ResourceLink item={item} resource={artifact} /> : id}</li>; })}</ul>}
          {r?.comment && <p style={{ whiteSpace: "pre-wrap" }}>{r.comment}</p>}
        </div>;
      })}
    </details>}
  </section>;
}
