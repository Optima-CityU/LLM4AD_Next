import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  FileCheck2,
  History,
  Loader2,
  MessageCircle,
  PencilLine,
} from "lucide-react"
import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import type { PaperRenderResponse } from "@/client"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { usePaperServices } from "@/hooks/paperServices"
import type { ProposalRenderRevision } from "@/lib/proposalDocument"
import {
  proposalRenderBuildMatches,
  proposalRenderExportAllowed,
} from "@/lib/proposalRender"
import { ProposalLayoutAdjustment } from "./ProposalLayoutAdjustment"

const key = "paper.finalization"

export type ProposalFinalizationBuild = {
  sourceVersionId: string
  sourceHash: string
  buildId: string
  acknowledgeWarnings: boolean
}

export type PdfReviewProps = {
  revision: ProposalRenderRevision | null
  assistantPending?: boolean
  requestDisabledReason?: string
  reviewHint?: string
  pdf: {
    result: PaperRenderResponse | null
    pending: boolean
    canConfirm: boolean
    canExport: boolean
  }
  onConfirmPdf?: (build: ProposalFinalizationBuild) => void | Promise<void>
  onDownloadPdf?: () => void | Promise<void>
  onOpenHistory?: () => void
  onContinueEditing?: () => void
}

/** Only present findings for the same ordered manuscript and current build. */
export function proposalPdfReview({ revision, pdf }: PdfReviewProps) {
  const result = pdf.result
  const current = Boolean(
    revision && proposalRenderBuildMatches(result, revision),
  )
  const validation = current ? result?.validation : null
  const pages = validation?.page_count ?? 0
  const findings =
    validation?.checks?.filter((item) => item.severity !== "info") ?? []
  const failed =
    current &&
    (result?.status === "failed" ||
      validation?.status === "failed" ||
      findings.some((item) => item.severity === "error"))
  const checked = Boolean(
    !failed &&
      result?.status === "ready" &&
      result.pdf_url &&
      validation &&
      ["passed", "needs_review"].includes(validation.status) &&
      pages > 0 &&
      validation.checked_pages === pages,
  )
  const warnings =
    checked &&
    (validation?.status === "needs_review" ||
      findings.some((item) => item.severity === "warning"))
  const exportReady =
    checked && pdf.canExport && proposalRenderExportAllowed(result)
  const confirmReady = checked && !exportReady && pdf.canConfirm
  const status = pdf.pending
    ? "checkingPdf"
    : exportReady
      ? "confirmedPdf"
      : failed
        ? "failedPdf"
        : warnings
          ? "warningPdf"
          : checked
            ? "checkedPdf"
            : current
              ? "uncheckedPdf"
              : result?.pdf_url
                ? "earlierPdf"
                : "noPdf"
  return {
    status,
    validation,
    findings,
    warnings,
    failed,
    checked,
    exportReady,
    confirmReady,
  }
}

/** The rail and the enlarged preview share evidence, consent and dispatch rules. */
export function ProposalPdfReview({
  onRequestAssistant,
  onOpenPdf,
  onChangeTemplate,
  readingLayout,
  needsReview,
  needsTemplate,
  ...props
}: PdfReviewProps & {
  onRequestAssistant?: (request?: string) => void | Promise<void>
  onChangeTemplate?: () => void
  readingLayout?: boolean
  onOpenPdf?: () => void
  reviewPending?: boolean
  needsReview?: boolean
  needsTemplate?: boolean
}) {
  const { t } = useTranslation()
  const { local } = usePaperServices()
  const { pdf, revision, assistantPending, onConfirmPdf, onDownloadPdf } = props
  const {
    status,
    validation,
    findings,
    warnings,
    failed,
    checked,
    exportReady,
    confirmReady,
  } = proposalPdfReview(props)
  const buildId = pdf.result?.build_id
  const hasApprovedFile =
    exportReady || (status === "earlierPdf" && pdf.result?.confirmed === true)
  const buildScope = JSON.stringify([
    revision?.sourceVersionId,
    revision?.sourceHash,
    buildId,
  ])
  const [consent, setConsent] = useState<string | null>(null)
  const acknowledged = consent === buildScope
  const warningId = useId()
  const running = useRef(false)
  const [action, setAction] = useState<
    "assistant" | "confirm" | "download" | null
  >(null)
  const [failedAction, setFailedAction] = useState<string | null>(null)
  const busy =
    props.reviewPending || assistantPending || pdf.pending || action !== null
  const run = async (
    kind: NonNullable<typeof action>,
    command: () => void | Promise<void>,
  ) => {
    if (running.current) return
    running.current = true
    setAction(kind)
    setFailedAction(null)
    try {
      await command()
    } catch {
      setFailedAction(buildScope)
    } finally {
      running.current = false
      setAction(null)
    }
  }
  const Icon = pdf.pending
    ? Loader2
    : exportReady
      ? CheckCircle2
      : failed || warnings
        ? AlertTriangle
        : FileCheck2
  const canConfirm = Boolean(confirmReady && onConfirmPdf)
  return (
    <div className="proposal-proof" data-proof={status}>
      <div className="proposal-proof-state" role="status" aria-live="polite">
        <Icon
          className={pdf.pending ? "size-4 motion-safe:animate-spin" : "size-4"}
          aria-hidden="true"
        />
        <span data-testid="proposal-finalization-pdf-status">
          {t(`${key}.${status}`)}
        </span>
        {validation && (validation.page_count ?? 0) > 0 && (
          <span className="proposal-proof-pages">
            {t(`${key}.pagesChecked`, {
              checked: validation.checked_pages ?? 0,
              total: validation.page_count,
            })}
          </span>
        )}
      </div>
      {findings.length > 0 && (
        <ul className="proposal-proof-issues">
          {findings.map((finding, i) => (
            <li key={`${finding.code}:${finding.page}:${i}`}>
              {finding.page != null && (
                <strong>{t(`${key}.page`, { page: finding.page })}</strong>
              )}
              <span>
                {t(`${key}.findings.${finding.code}`, {
                  count:
                    finding.code === "bibliography_working_notes"
                      ? validation?.counts?.bibliography_entries_expected
                      : undefined,
                  defaultValue: finding.message,
                })}
              </span>
            </li>
          ))}
        </ul>
      )}
      {canConfirm && warnings && (
        <div className="flex items-start gap-2">
          <Checkbox
            id={warningId}
            checked={acknowledged}
            disabled={busy}
            onCheckedChange={(value) =>
              setConsent(value === true ? buildScope : null)
            }
          />
          <label htmlFor={warningId}>{t(`${key}.acknowledgeWarnings`)}</label>
        </div>
      )}
      {!pdf.pending && (
        <p className="proposal-proof-hint">
          {props.requestDisabledReason ??
            props.reviewHint ??
            t(
              `${key}.${hasApprovedFile ? "revisionHint" : canConfirm ? "permissionHint" : needsReview ? "unreviewedAllowed" : needsTemplate ? "saveBeforeConfirm" : checked ? "awaitReview" : "prepareHint"}`,
            )}
        </p>
      )}
      <div className="proposal-proof-actions">
        {pdf.result?.pdf_url && onOpenPdf && (
          <Button
            data-testid="proposal-finalization-open-pdf"
            type="button"
            size="sm"
            variant="outline"
            onClick={onOpenPdf}
          >
            <Eye aria-hidden="true" />
            {t(`${key}.openPdf`)}
          </Button>
        )}
        {hasApprovedFile && props.onOpenHistory && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={props.onOpenHistory}
          >
            <History aria-hidden="true" />
            {t("paper.history.title")}
          </Button>
        )}
        {hasApprovedFile && props.onContinueEditing && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={props.onContinueEditing}
          >
            <PencilLine aria-hidden="true" />
            {t(`${key}.revise`)}
          </Button>
        )}
        {checked && onRequestAssistant && (
          <ProposalLayoutAdjustment
            key={buildScope}
            readingLayout={readingLayout}
            busy={busy}
            onChangeTemplate={onChangeTemplate}
            onSend={(request) =>
              void run("assistant", () => onRequestAssistant(request))
            }
          />
        )}
        {onRequestAssistant && !checked && (
          <Button
            data-testid="proposal-finalization-assistant"
            type="button"
            size="sm"
            disabled={
              !revision?.sourceVersionId ||
              !revision.sourceHash ||
              !revision.entryPaths.length ||
              Boolean(props.requestDisabledReason) ||
              busy
            }
            onClick={() => void run("assistant", () => onRequestAssistant())}
          >
            {assistantPending || action === "assistant" ? (
              <Loader2 className="size-4 motion-safe:animate-spin" />
            ) : (
              <MessageCircle />
            )}
            {t(
              `${key}.${assistantPending ? "assistantBusy" : "sendToAssistant"}`,
            )}
          </Button>
        )}
        {confirmReady && revision && buildId && onConfirmPdf && (
          <Button
            data-testid="proposal-finalization-confirm"
            data-demo-reading-end={local ? "" : undefined}
            type="button"
            size="sm"
            disabled={busy || (warnings && !acknowledged)}
            onClick={() =>
              void run("confirm", () =>
                onConfirmPdf({
                  sourceVersionId: revision.sourceVersionId,
                  sourceHash: revision.sourceHash,
                  buildId,
                  acknowledgeWarnings: warnings && acknowledged,
                }),
              )
            }
          >
            {action === "confirm" ? (
              <Loader2 className="size-4 motion-safe:animate-spin" />
            ) : (
              <CheckCircle2 />
            )}
            {t(`${key}.confirmPdf`)}
          </Button>
        )}
        {exportReady && onDownloadPdf && (
          <Button
            data-testid="proposal-finalization-download"
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => void run("download", onDownloadPdf)}
          >
            {action === "download" ? (
              <Loader2 className="size-4 motion-safe:animate-spin" />
            ) : (
              <Download />
            )}
            {t("paper.proposalDocument.downloadPdf")}
          </Button>
        )}
      </div>
      {failedAction === buildScope && (
        <p role="alert" className="text-destructive">
          {t(`${key}.actionFailed`)}
        </p>
      )}
    </div>
  )
}
