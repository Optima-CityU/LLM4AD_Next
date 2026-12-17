// SPDX-License-Identifier: MIT
// Adapted from shadcn/ui, copyright (c) 2023 shadcn.
// https://github.com/shadcn-ui/ui/blob/c666d3cf934de461faf5ebfb24717cf06ab3bbd5/apps/v4/content/docs/ai-elements/radix/tool.mdx
// Native groups use the documented Trace open-state recipe for reader overrides.

import { type ComponentProps, useState } from "react"
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
} from "@/components/ui/trace"

export type ToolProps = Omit<
  ComponentProps<typeof TraceCollapsible>,
  "open" | "defaultOpen" | "onOpenChange"
> & {
  running: boolean
  autoOpen?: boolean
  openOverride?: boolean
  forceOpen?: boolean
  onOpenChange?: (open: boolean) => void
}

export function Tool({
  running,
  autoOpen = true,
  openOverride,
  forceOpen = false,
  onOpenChange,
  ...props
}: ToolProps) {
  const [localOverride, setLocalOverride] = useState<boolean>()
  const override = onOpenChange ? openOverride : (openOverride ?? localOverride)
  return (
    <TraceCollapsible
      {...props}
      open={forceOpen || (override ?? (autoOpen && running))}
      onOpenChange={onOpenChange ?? setLocalOverride}
    />
  )
}

export {
  TraceCollapsibleContent as ToolContent,
  TraceCollapsibleTrigger as ToolHeader,
}
