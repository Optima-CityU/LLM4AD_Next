import { useQuery } from "@tanstack/react-query"
import {
  ChevronLeft,
  ChevronRight,
  FileText,
  TriangleAlert,
  X,
} from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"

import { Llm4AdAutodesignService } from "@/client"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import type { DesignEvidence } from "@/lib/autoDesignStudio"

export type RunScope = { sessionId: string; taskId: string }
type EvidenceProps = RunScope & { source: DesignEvidence; label?: string }

function EvidenceText({ sessionId, taskId, source }: EvidenceProps) {
  const { t } = useTranslation()
  const [page, setPage] = useState(0)
  const first = source.start_line ?? 1
  const startLine = first + page * 120
  const endLine = Math.min(source.end_line ?? Infinity, startLine + 119)
  const query = useQuery({
    queryKey: [
      "autodesign",
      "result-evidence",
      sessionId,
      taskId,
      source,
      startLine,
      endLine,
    ],
    queryFn: () =>
      Llm4AdAutodesignService.readFile({
        sessionId,
        taskId,
        area: source.area,
        path: source.path,
        startLine,
        endLine,
      }),
    enabled: !source.stale,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const file = query.data
  if (
    source.stale ||
    (file && source.revision && source.revision !== file.revision)
  ) {
    return (
      <p className="da-warning" role="alert">
        {t("autodesign.resultsStudio.stale")}
      </p>
    )
  }
  if (query.isPending || query.isFetching)
    return <p role="status">{t("autodesign.resultsStudio.loading")}</p>
  if (
    query.isError ||
    !file ||
    file.area !== source.area ||
    file.path !== source.path ||
    file.start_line !== startLine ||
    file.end_line !== Math.min(endLine, file.total_lines) ||
    (source.end_line != null && source.end_line > file.total_lines) ||
    (startLine > file.total_lines &&
      (file.total_lines > 0 || source.start_line != null))
  ) {
    return (
      <div role="alert">
        {t("autodesign.resultsStudio.fileError")}
        <Button
          type="button"
          variant="link"
          onClick={() => void query.refetch()}
        >
          {t("autodesign.resultsStudio.retry")}
        </Button>
      </div>
    )
  }
  if (!file.total_lines) return <p>{t("autodesign.resultsStudio.empty")}</p>
  const last = source.end_line ?? file.total_lines
  return (
    <>
      {!source.revision && (
        <p className="da-warning">{t("autodesign.resultsStudio.unverified")}</p>
      )}
      <div className="da-row">
        <span role="status">
          {t("autodesign.resultsStudio.lines", {
            start: file.start_line,
            end: file.end_line,
            total: file.total_lines,
          })}
        </span>
        <code className="da-muted" title={file.revision ?? undefined}>
          {file.revision?.slice(0, 10)}
        </code>
        {last - first >= 120 && (
          <div className="da-actions">
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              disabled={!page}
              aria-label={t("autodesign.resultsStudio.previous")}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeft />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              disabled={endLine >= last}
              aria-label={t("autodesign.resultsStudio.next")}
              onClick={() => setPage(page + 1)}
            >
              <ChevronRight />
            </Button>
          </div>
        )}
      </div>
      <pre className="da-code" key={startLine}>
        <code>{file.content}</code>
      </pre>
    </>
  )
}

export function DesignAnalysisEvidence({ label, ...props }: EvidenceProps) {
  const { t } = useTranslation()
  const { source } = props
  const range = source.start_line
    ? ` · L${source.start_line}${source.end_line && source.end_line !== source.start_line ? `–${source.end_line}` : ""}`
    : ""
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          className="da-source"
          title={source.path + range}
          data-evidence-path={source.path}
        >
          {source.stale ? (
            <TriangleAlert className="da-warning" />
          ) : (
            <FileText />
          )}
          <span>
            {label ?? source.path}
            {range}
            {source.field && ` · ${source.field}`}
          </span>
        </button>
      </DialogTrigger>
      <DialogContent
        showCloseButton={false}
        className="da-evidence sm:max-w-3xl"
      >
        <div className="da-row">
          <DialogTitle>{t("autodesign.resultsStudio.evidence")}</DialogTitle>
          <DialogClose asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("autodesign.resultsStudio.close")}
              className="da-actions"
            >
              <X />
            </Button>
          </DialogClose>
        </div>
        <DialogDescription>
          {t(`autodesign.resultsStudio.${source.area}`)} · {source.path}
          {range}
          {source.candidate_id && ` · ${source.candidate_id}`}
          {source.field && ` · ${source.field}`}
        </DialogDescription>
        <EvidenceText {...props} />
      </DialogContent>
    </Dialog>
  )
}
