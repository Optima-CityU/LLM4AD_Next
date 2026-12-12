import {
  CircleCheck,
  CircleHelp,
  CirclePause,
  CircleSlash,
  CircleStop,
  CircleX,
  Clock3,
  LoaderCircle,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import { agentExecutionState } from "./agentExecutionState"

const tones = {
  active: "border-green-700 bg-green-700 text-white dark:bg-green-700",
  success:
    "border-green-700/40 bg-green-50 text-green-800 dark:border-green-400/40 dark:bg-green-950 dark:text-green-200",
  failure: "border-red-700 bg-red-700 text-white dark:bg-red-700",
  warning:
    "border-amber-700/50 bg-amber-50 text-amber-900 dark:border-amber-400/50 dark:bg-amber-950 dark:text-amber-200",
  neutral:
    "border-slate-400 bg-slate-100 text-slate-700 dark:border-slate-500 dark:bg-slate-800 dark:text-slate-200",
}

/** Keep execution labels, icons and tones identical across activity surfaces. */
export function AgentExecutionBadge({
  status,
  count,
  className,
}: {
  status?: string
  count?: number
  className?: string
}) {
  const { t } = useTranslation()
  const nativeStatus =
    typeof status === "string" && status.trim() ? status : undefined
  const state = agentExecutionState(nativeStatus)
  const Icon =
    state === "running"
      ? LoaderCircle
      : state === "completed" || state === "answered"
        ? CircleCheck
        : state === "failed"
          ? CircleX
          : state === "interrupted"
            ? CirclePause
            : state === "stopped" || state === "cancelling"
              ? CircleStop
              : state === "cancelled" || state === "denied"
                ? CircleSlash
                : state === "pending" || state === "accepted"
                  ? Clock3
                  : CircleHelp
  const tone =
    state === "running"
      ? "active"
      : state === "completed" || state === "answered"
        ? "success"
        : state === "failed"
          ? "failure"
          : state === "interrupted" ||
              state === "stopped" ||
              state === "cancelling" ||
              state === "denied"
            ? "warning"
            : "neutral"
  const label = state
    ? t(`agentBridge.elements.states.${state}`)
    : (nativeStatus ?? t("agentBridge.elements.states.unknown"))
  return (
    <Badge
      variant="outline"
      className={cn(
        "agent-execution-status min-h-6 gap-1 px-2 leading-4",
        tones[tone],
        className,
      )}
      data-state={nativeStatus ?? "unknown"}
      data-native-state={status}
      data-execution-state={state ?? "unknown"}
    >
      <Icon
        aria-hidden="true"
        className={cn(
          "shrink-0",
          state === "running" && "animate-spin motion-reduce:animate-none",
        )}
      />
      {count === undefined
        ? label
        : t("agentBridge.elements.stateCount", { count, label })}
    </Badge>
  )
}
