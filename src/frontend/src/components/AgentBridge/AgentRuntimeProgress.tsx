import { useTranslation } from "react-i18next"
import type { AgentRuntimeStatus } from "@/client"
import { AgentRuntimeStatusSchema } from "@/client/schemas.gen"
import { agentToolLabel } from "./agentToolLabels"

const runtimeProperties = AgentRuntimeStatusSchema.properties
const numericFacts = [
  ["retry_attempt", "retryAttempt", runtimeProperties.retry_attempt.anyOf[0]],
  ["max_retries", "retryLimit", runtimeProperties.max_retries.anyOf[0]],
  ["retry_delay_ms", "retryDelay", runtimeProperties.retry_delay_ms.anyOf[0]],
  ["http_status", "httpStatus", runtimeProperties.http_status.anyOf[0]],
] as const

export type AgentRuntimeProgressProps = {
  status?: AgentRuntimeStatus | null
  fallback: string
  cancelling?: boolean
}

/** Describe verified current activity without adding timers or execution actions. */
export function AgentRuntimeProgress({
  status,
  fallback,
  cancelling = false,
}: AgentRuntimeProgressProps) {
  const { t, i18n } = useTranslation()
  const current =
    !cancelling && status && runtimeProperties.phase.enum.includes(status.phase)
      ? status
      : null
  let label = current
    ? t(`agentBridge.runtimeProgress.phases.${current.phase}`)
    : fallback
  if (
    current?.phase === "tool_running" &&
    typeof current.tool_name === "string" &&
    current.tool_name
  ) {
    label = t("agentBridge.runtimeProgress.tool", {
      name: agentToolLabel(current.tool_name, t),
    })
  }
  const format = new Intl.NumberFormat(i18n.language, {
    maximumFractionDigits: 0,
  })
  const delayFormat = new Intl.NumberFormat(i18n.language, {
    maximumSignificantDigits: 21,
  })
  const facts = current
    ? numericFacts.flatMap(([field, key, bounds]) => {
        const value = current[field]
        if (
          typeof value !== "number" ||
          !(field === "retry_delay_ms"
            ? Number.isFinite(value)
            : Number.isSafeInteger(value)) ||
          value < bounds.minimum ||
          ("maximum" in bounds && value > bounds.maximum)
        )
          return []
        return [
          t(`agentBridge.runtimeProgress.${key}`, {
            value: (field === "retry_delay_ms" ? delayFormat : format).format(
              value,
            ),
          }),
        ]
      })
    : []
  const attempt = current?.retry_attempt
  const limit = current?.max_retries
  if (
    current?.phase === "retrying" &&
    typeof attempt === "number" &&
    Number.isSafeInteger(attempt) &&
    attempt > 0
  ) {
    const bounded =
      typeof limit === "number" &&
      Number.isSafeInteger(limit) &&
      limit >= attempt
    label = t(
      bounded
        ? "agentBridge.runtimeProgress.retryCount"
        : "agentBridge.runtimeProgress.retryNumber",
      { attempt, limit },
    )
  }
  return (
    <div
      className="agent-turn-status"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-runtime-phase={current?.phase ?? "fallback"}
    >
      <span
        className="agent-active-dot shrink-0"
        data-agent-activity={cancelling ? "stopping" : "running"}
        aria-hidden="true"
      />
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">
        {label}
      </span>
      {facts.length > 0 && (
        <details className="agent-retry-details">
          <summary>{t("agentBridge.errors.details")}</summary>
          <span>{facts.join(" · ")}</span>
        </details>
      )}
    </div>
  )
}
