import type { CaseKind } from "@/lib/caseLibrary"
import { cn } from "@/lib/utils"

type CaseIconSize = "sm" | "md" | "lg"

const sizeClasses: Record<CaseIconSize, string> = {
  sm: "size-8 text-sm",
  md: "size-10 text-base",
  lg: "size-14 text-xl",
}

type Props = {
  title: string
  kind: CaseKind
  size?: CaseIconSize
  className?: string
}

/** Compact visual anchor for a case card, with a deterministic initial fallback. */
export function CaseIcon({ title, kind, size = "md", className }: Props) {
  const initial = title.trim().slice(0, 1).toUpperCase() || "C"
  return (
    <div
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center rounded-lg border font-semibold shadow-xs",
        kind === "official"
          ? "border-primary/25 bg-primary/10 text-primary"
          : "border-border bg-muted/60 text-foreground/80",
        sizeClasses[size],
        className,
      )}
    >
      {initial}
    </div>
  )
}
