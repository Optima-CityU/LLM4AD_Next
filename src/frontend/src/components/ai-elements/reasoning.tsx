// SPDX-License-Identifier: MIT
// Adapted from shadcn/ui, copyright (c) 2023 shadcn.
// https://github.com/shadcn-ui/ui/blob/c666d3cf934de461faf5ebfb24717cf06ab3bbd5/apps/v4/content/docs/ai-elements/radix/reasoning.mdx

import { type ComponentProps, useState } from "react"
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
} from "@/components/ui/trace"
import { cn } from "@/lib/utils"

export type ReasoningProps = Omit<
  ComponentProps<typeof TraceCollapsible>,
  "open" | "defaultOpen" | "onOpenChange"
> & {
  running: boolean
  openOverride?: boolean
  forceOpen?: boolean
  onOpenChange?: (open: boolean) => void
}

export function Reasoning({
  running,
  openOverride,
  forceOpen = false,
  onOpenChange,
  ...props
}: ReasoningProps) {
  const [localOverride, setLocalOverride] = useState<boolean>()
  const override = onOpenChange ? openOverride : (openOverride ?? localOverride)
  return (
    <TraceCollapsible
      {...props}
      open={forceOpen || (override ?? running)}
      onOpenChange={onOpenChange ?? setLocalOverride}
    />
  )
}

export function ReasoningContent({
  className,
  ...props
}: ComponentProps<typeof TraceCollapsibleContent>) {
  return (
    <TraceCollapsibleContent
      {...props}
      className={cn(
        "max-h-none! overflow-visible! [&_pre]:max-h-none! [&_pre]:overflow-visible!",
        className,
      )}
    />
  )
}

export { TraceCollapsibleTrigger as ReasoningTrigger }
