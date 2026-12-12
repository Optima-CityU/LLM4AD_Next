import { AlertCircle, Check, ChevronRight, Copy } from "lucide-react"
import { type ReactNode, useState } from "react"
import { useTranslation } from "react-i18next"
import type { AgentErrorDetail } from "@/client"
import {
  AGENT_ERROR_CODES,
  agentErrorDiagnostics,
} from "@/components/AgentBridge/agentPresentation"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard"
import { cn } from "@/lib/utils"

type ErrorOperation = "history" | "connection" | "session" | "command"

/** Present confirmed errors without inferring their cause from diagnostic prose. */
export function AgentErrorNotice({
  detail,
  technicalDetail = "",
  occurredAt,
  source,
  operation,
  explanation,
  passive = false,
  replayed = false,
  className,
  children,
}: {
  detail?: AgentErrorDetail | null
  technicalDetail?: string
  occurredAt?: string | null
  source?: AgentErrorDetail["source"]
  operation?: ErrorOperation
  explanation?: string
  passive?: boolean
  replayed?: boolean
  className?: string
  children?: ReactNode
}) {
  const { t, i18n } = useTranslation()
  const [copied, copy] = useCopyToClipboard()
  const [copyFailed, setCopyFailed] = useState(false)
  const code =
    detail && AGENT_ERROR_CODES.has(detail.code) ? detail.code : "unknown"
  const key = operation
    ? `agentBridge.errors.operations.${operation}`
    : `agentBridge.errors.codes.${code}`
  const title = t(`${key}.title`)
  const historical = replayed || detail?.historical === true
  const errorSource = detail?.source ?? source
  const timestamp = detail?.occurred_at || occurredAt
  const date = timestamp ? new Date(timestamp) : null
  const validDate = date && !Number.isNaN(date.getTime()) ? date : null
  const diagnostics = agentErrorDiagnostics(detail, technicalDetail)
  const time = validDate && (
    <time dateTime={timestamp!} title={timestamp!}>
      {new Intl.DateTimeFormat(i18n.language, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(validDate)}
    </time>
  )
  const message = explanation ?? t(`${key}.explanation`)
  const attribution = errorSource && (
    <span>{t(`agentBridge.errors.sources.${errorSource}`)}</span>
  )
  const diagnosticBody = (
    <div className="flex min-w-0 flex-col items-start gap-2 pt-1">
      <section
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users must be able to scroll the bounded diagnostic region.
        tabIndex={0}
        aria-label={t("agentBridge.errors.details")}
        className="max-h-64 w-full min-w-0 overflow-y-auto rounded-md border bg-muted/40 p-3 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <pre className="whitespace-pre-wrap text-xs leading-relaxed break-words [overflow-wrap:anywhere]">
          {diagnostics || t("agentBridge.errors.noDetails")}
        </pre>
      </section>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={!diagnostics}
        onClick={async () => {
          setCopyFailed(!(await copy(diagnostics)))
        }}
      >
        {copied ? (
          <Check aria-hidden="true" data-icon="inline-start" />
        ) : (
          <Copy aria-hidden="true" data-icon="inline-start" />
        )}
        {t(copied ? "agentBridge.errors.copied" : "agentBridge.errors.copy")}
      </Button>
      <span role="status" className="text-xs text-muted-foreground">
        {copyFailed
          ? t("agentBridge.errors.copyFailed")
          : copied
            ? t("agentBridge.errors.copied")
            : ""}
      </span>
    </div>
  )
  const attributes = {
    "data-agent-error-notice": "",
    "data-error-code": code,
    "data-error-source": errorSource,
    "aria-label": title,
  }
  if (historical)
    return (
      <div
        {...attributes}
        data-historical="true"
        className={cn("min-w-0 text-sm text-muted-foreground", className)}
      >
        <details className="group/history w-full min-w-0">
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 rounded-md py-1.5 text-xs focus-visible:outline-2">
            <ChevronRight
              aria-hidden="true"
              className="size-3.5 shrink-0 group-open/history:rotate-90"
            />
            <Badge variant="secondary">
              {t("agentBridge.errors.historical")}
            </Badge>
            <span className="font-medium text-foreground">{title}</span>
            {time}
          </summary>
          <div className="my-1 flex min-w-0 flex-col gap-2 border-l pl-3">
            <p>{message}</p>
            <span className="text-xs">
              {attribution}
              {attribution && " · "}
              {t("agentBridge.errors.details")}
            </span>
            {diagnosticBody}
          </div>
        </details>
      </div>
    )
  return (
    <Alert
      variant={passive ? "default" : "destructive"}
      role={passive ? "group" : "alert"}
      {...attributes}
      className={cn("min-w-0", className)}
    >
      <AlertCircle aria-hidden="true" />
      <AlertTitle className="min-w-0 line-clamp-none">{title}</AlertTitle>
      <AlertDescription className="min-w-0">
        <p>{message}</p>
        {validDate && (
          <span className="text-xs text-muted-foreground">{time}</span>
        )}
        <details className="w-full min-w-0">
          <summary className="cursor-pointer py-1 text-xs underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2">
            {t("agentBridge.errors.details")}
          </summary>
          {attribution}
          {diagnosticBody}
        </details>
        {children && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {children}
          </div>
        )}
      </AlertDescription>
    </Alert>
  )
}
