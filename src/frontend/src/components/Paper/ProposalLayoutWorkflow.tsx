import { useQuery } from "@tanstack/react-query"
import { CheckCircle2, Loader2 } from "lucide-react"
import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import type { ProposalLayoutController } from "@/hooks/useProposalLayout"
import type { useProposalRender } from "@/hooks/useProposalRender"
import { authFetch } from "@/utils/auth"
import {
  ProposalLayoutPreview,
  type ProposalPreviewPdf,
} from "./ProposalDocumentPreview"

export const layoutWorkflowKey = "paper.layoutWorkflow"

function assetUrl(path: string, sourceVersionId: string) {
  const api = new URL(import.meta.env.VITE_API_URL || window.location.origin)
  const url = new URL(path, api)
  if (
    url.origin !== api.origin ||
    !url.pathname.startsWith(
      `/api/v1/llm4ad/papers/source-versions/${encodeURIComponent(sourceVersionId)}/`,
    )
  )
    throw new Error("Invalid layout artifact")
  return url.toString()
}

/** Keep checked candidates distinct from confirmed exports and earlier PDFs. */
export default function ProposalLayoutWorkflow({
  controller,
  previousRender,
  warningsAcknowledged,
  onWarningsAcknowledged,
  onPdfReady,
}: {
  controller: ProposalLayoutController
  previousRender: ReturnType<typeof useProposalRender>
  warningsAcknowledged: boolean
  onWarningsAcknowledged: (acknowledged: boolean) => void
  onPdfReady?: (pdf: ProposalPreviewPdf | null) => void
}) {
  const { t } = useTranslation()
  const warningId = useId()
  const job = controller.job
  const failedPdf = Boolean(
    job?.result?.pdf_url && job.result.status !== "ready",
  )
  const hasEarlierPdf = Boolean(
    (controller.previousJob?.result?.status === "ready" &&
      controller.previousJob.result.pdf_url) ||
      (previousRender.result?.status === "ready" &&
        previousRender.result.pdf_url),
  )
  const artifact =
    job?.result?.pdf_url && (!failedPdf || !hasEarlierPdf)
      ? job
      : controller.previousJob
  const result = artifact?.result
  const repairPreview = Boolean(result?.pdf_url && result.status !== "ready")
  const current = Boolean(
    artifact && artifact.id === job?.id && controller.isCurrent,
  )
  const confirmed = current && controller.canExport
  const candidate =
    current &&
    Boolean(job && ["ready", "needs_review"].includes(job.state ?? ""))
  const artifactKey = JSON.stringify([
    artifact?.workspace_id,
    result?.source_version_id,
    result?.source_hash,
    result?.build_id,
    result?.pdf_url,
  ])
  const [object, setObject] = useState<{ key: string; url: string } | null>(
    null,
  )
  const pdf = useQuery({
    queryKey: ["paper-layout-pdf", artifactKey],
    queryFn: async ({ signal }) => {
      const response = await authFetch(
        assetUrl(result!.pdf_url!, result!.source_version_id),
        { signal },
      )
      if (!response.ok) throw new Error("PDF unavailable")
      return response.blob()
    },
    enabled: Boolean(result?.pdf_url),
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  })
  useEffect(() => {
    if (!pdf.data) return
    const url = URL.createObjectURL(pdf.data)
    setObject({ key: artifactKey, url })
    return () => URL.revokeObjectURL(url)
  }, [artifactKey, pdf.data])
  const pdfUrl = object?.key === artifactKey ? object.url : null
  useEffect(() => {
    if (!pdfUrl || !result) {
      onPdfReady?.(null)
      return
    }
    onPdfReady?.({
      url: pdfUrl,
      sourceVersionId: result.source_version_id,
      buildId: result.build_id ?? null,
      current: confirmed,
    })
    return () => onPdfReady?.(null)
  }, [pdfUrl, result, confirmed, onPdfReady])
  const error = controller.readError
  const issues = job?.issues ?? []
  const validation = job?.result?.validation
  const jobError = job?.error?.code?.toUpperCase() ?? ""
  const jobErrorKey =
    jobError === "MODEL_TIMEOUT"
      ? "timeout"
      : jobError.includes("BINDING") || jobError.includes("MODEL")
        ? "model"
        : jobError.includes("BUSY") || jobError.includes("LEASE")
          ? "busy"
          : jobError.includes("SOURCE") || jobError.includes("STALE")
            ? "conflict"
            : "failed"

  return (
    <section
      data-testid="proposal-layout-workflow"
      data-layout-job-id={job?.id}
      data-layout-state={job?.state}
      data-layout-confirmed={confirmed}
      data-layout-artifact-source-id={result?.source_version_id}
      data-layout-artifact-build-id={result?.build_id ?? undefined}
      className="flex h-full min-h-0 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 flex-col gap-1.5 border-b px-3 py-2">
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="flex min-w-0 items-center gap-2 text-sm"
        >
          {controller.pending ? (
            <Loader2
              className="size-4 shrink-0 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : confirmed ? (
            <CheckCircle2
              className="size-4 shrink-0 text-primary"
              aria-hidden="true"
            />
          ) : null}
          <span className="min-w-0 flex-1 wrap-anywhere font-medium">
            {t(
              controller.starting
                ? `${layoutWorkflowKey}.starting`
                : job
                  ? `${layoutWorkflowKey}.states.${job.state}`
                  : controller.loading
                    ? `${layoutWorkflowKey}.loading`
                    : `${layoutWorkflowKey}.notStarted`,
            )}
          </span>
          {Boolean(job?.attempt) && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {t(`${layoutWorkflowKey}.attempt`, { count: job?.attempt })}
            </span>
          )}
        </div>
        {validation && (
          <p
            data-testid="proposal-layout-validation"
            className="text-xs text-muted-foreground"
          >
            {t(`${layoutWorkflowKey}.pagesChecked`, {
              checked: validation.checked_pages,
              total: validation.page_count,
            })}
          </p>
        )}
        {job?.adaptation === "template" && (
          <div
            data-testid="proposal-layout-direct-mode"
            className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs"
          >
            <span className="rounded bg-muted px-1.5 py-0.5 font-medium">
              {t(`${layoutWorkflowKey}.directMode`)}
            </span>
            <p className="min-w-0 flex-1 text-muted-foreground">
              {t(`${layoutWorkflowKey}.directExplanation`)}
            </p>
          </div>
        )}
        <p className="hidden text-xs leading-5 text-muted-foreground sm:block">
          {t(`${layoutWorkflowKey}.preservesContent`)}
        </p>
      </div>
      {(error || job?.error || controller.connectionError) && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 text-xs"
        >
          <p className="min-w-0 flex-1 wrap-anywhere">
            {t(
              `${layoutWorkflowKey}.errors.${error ?? (job?.error ? jobErrorKey : "connection")}`,
            )}
          </p>
          {(controller.readError || controller.connectionError) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={controller.loading}
              onClick={() => {
                void controller.refresh()
                controller.reconnect()
              }}
            >
              {t(`${layoutWorkflowKey}.refresh`)}
            </Button>
          )}
        </div>
      )}
      {(Boolean(issues.length) || job?.plan) && (
        <div
          className={`grid shrink-0 border-b ${issues.length && job?.plan ? "grid-cols-2" : "grid-cols-1"}`}
        >
          {Boolean(issues.length) && (
            <details
              data-testid="proposal-layout-issues"
              className="min-w-0 px-3 py-2 text-xs open:col-span-2"
            >
              <summary className="cursor-pointer font-medium">
                {t(`${layoutWorkflowKey}.issues`, { count: issues.length })}
              </summary>
              <ul className="mt-2 flex max-h-28 flex-col gap-2 overflow-auto pl-4">
                {issues.map((issue, index) => (
                  <li
                    key={`${issue.code}:${issue.page}:${index}`}
                    data-layout-issue-severity={issue.severity}
                    className="list-disc wrap-anywhere"
                  >
                    {issue.page != null && (
                      <span className="mr-1 font-medium">
                        {t(`${layoutWorkflowKey}.page`, { page: issue.page })}
                      </span>
                    )}
                    {issue.message}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {job?.plan && (
            <details className="min-w-0 px-3 py-2 text-xs open:col-span-2">
              <summary className="cursor-pointer font-medium">
                {t(`${layoutWorkflowKey}.plan`)}
              </summary>
              <p className="mt-2 max-h-24 overflow-auto wrap-anywhere leading-5">
                {job.plan.rationale}
              </p>
            </details>
          )}
        </div>
      )}
      {controller.canConfirm && controller.warningsRequired && !confirmed && (
        <div
          data-testid="proposal-layout-warning-acknowledgement"
          className="flex shrink-0 items-start gap-2 border-b bg-muted/30 px-3 py-2"
        >
          <Checkbox
            id={warningId}
            checked={warningsAcknowledged}
            disabled={controller.confirming}
            onCheckedChange={(value) => onWarningsAcknowledged(value === true)}
          />
          <label
            htmlFor={warningId}
            className="cursor-pointer text-xs leading-5"
          >
            {t(`${layoutWorkflowKey}.acknowledgeWarnings`)}
          </label>
        </div>
      )}
      {result?.pdf_url ? (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 text-xs">
            <span
              data-testid="proposal-layout-provenance"
              className="min-w-0 flex-1 truncate font-medium"
            >
              {t(
                repairPreview
                  ? `${layoutWorkflowKey}.repairPdf`
                  : confirmed
                    ? `${layoutWorkflowKey}.confirmedPdf`
                    : candidate
                      ? `${layoutWorkflowKey}.candidatePdf`
                      : `${layoutWorkflowKey}.earlierPdf`,
              )}
            </span>
            <span
              className="font-mono text-[10px] text-muted-foreground"
              title={`${result.source_version_id} · ${result.source_hash} · ${result.build_id ?? ""}`}
            >
              {result.source_hash.slice(0, 10)}
            </span>
            {pdfUrl && (
              <Button type="button" size="sm" variant="outline" asChild>
                <a
                  href={pdfUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={t("paper.reviewTypesetting.openPdf")}
                >
                  {t("paper.reviewTypesetting.openPdfShort")}
                </a>
              </Button>
            )}
            {pdfUrl && !repairPreview && !candidate && !confirmed && (
              <Button size="sm" variant="outline" asChild>
                <a href={pdfUrl} download="research-proposal-earlier.pdf">
                  {t("paper.reviewTypesetting.downloadOldPdf")}
                </a>
              </Button>
            )}
          </div>
          {pdf.isError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 p-3 text-sm"
            >
              <p>{t(`${layoutWorkflowKey}.errors.pdf`)}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void pdf.refetch()}
              >
                {t("common.retry")}
              </Button>
            </div>
          ) : pdfUrl ? (
            <iframe
              data-testid="proposal-layout-job-pdf"
              title={t("paper.proposalDocument.pdfTitle")}
              src={`${pdfUrl}#view=FitH`}
              className="min-h-0 w-full flex-1 border-0"
            />
          ) : (
            <p role="status" className="p-3 text-sm text-muted-foreground">
              {t("common.loading")}
            </p>
          )}
        </>
      ) : previousRender.result ? (
        <div
          data-testid="proposal-layout-earlier-preview"
          className="min-h-0 flex-1"
        >
          <ProposalLayoutPreview
            render={{
              ...previousRender,
              stale: true,
              canExport: false,
              pending: false,
              failed: false,
              errorKind: null,
            }}
          />
        </div>
      ) : (
        <p className="p-3 text-sm leading-6 text-muted-foreground">
          {t(`${layoutWorkflowKey}.previewHint`)}
        </p>
      )}
    </section>
  )
}
