import { ArrowUp, LoaderCircle, Square } from "lucide-react"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Skeleton } from "@/components/ui/skeleton"

export type AgentComposerActionIconProps = {
  state: "send" | "sending" | "stop" | "stopping"
}

/** Keep action feedback inside the existing button without changing its size. */
export function AgentComposerActionIcon({
  state,
}: AgentComposerActionIconProps) {
  const pending = state === "sending" || state === "stopping"
  return (
    <span
      className="agent-composer-action-icon"
      data-agent-action-state={state}
      aria-hidden="true"
    >
      <span data-icon-layer="send" data-visible={state === "send"}>
        <ArrowUp />
      </span>
      <span data-icon-layer="stop" data-visible={state === "stop"}>
        <Square />
      </span>
      <span data-icon-layer="pending" data-visible={pending}>
        <LoaderCircle />
      </span>
    </span>
  )
}

/** Show history placeholders only when the initial read lasts beyond a blink. */
export function AgentHistoryLoading() {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 120)
    return () => window.clearTimeout(timer)
  }, [])
  if (!visible) return null
  return (
    <div
      className="agent-history-loading"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <span className="sr-only">{t("agentBridge.history.loading")}</span>
      <div className="agent-history-skeleton" aria-hidden="true">
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    </div>
  )
}
