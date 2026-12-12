// SPDX-License-Identifier: MIT
// Adapted from shadcn/ui, copyright (c) 2023 shadcn.
// https://github.com/shadcn-ui/ui/blob/c666d3cf934de461faf5ebfb24717cf06ab3bbd5/apps/v4/content/docs/ai-elements/radix/subagent.mdx

import { type ComponentProps, useState } from "react"
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
} from "@/components/ui/trace"

export type SubagentProps = Omit<
  ComponentProps<typeof TraceCollapsible>,
  "open" | "defaultOpen" | "onOpenChange"
> & {
  running: boolean
  openOverride?: boolean
  forceOpen?: boolean
  onOpenChange?: (open: boolean) => void
}

export function Subagent({
  running,
  openOverride,
  forceOpen = false,
  onOpenChange,
  ...props
}: SubagentProps) {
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

export {
  TraceCollapsibleContent as SubagentContent,
  TraceCollapsibleTrigger as SubagentTrigger,
}
