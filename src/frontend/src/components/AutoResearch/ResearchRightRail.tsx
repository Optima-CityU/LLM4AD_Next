import { ChevronLeft, ChevronRight } from "lucide-react"
import { type ReactNode, useId, useRef, useState } from "react"

import TechPanel from "@/components/Evolution/TechPanel"
import { cn } from "@/lib/utils"

export const RESEARCH_RAIL_DIVIDER_WIDTH = 20
const DRAG_THRESHOLD = 4
const KEYBOARD_STEP = 40

type ResizeGesture = {
  pointerId: number
  startX: number
  startWidth: number
  liveWidth?: number
}

/** Shared AutoResearch rail chrome: drag to resize, click to fold. */
export function ResearchRightRail({
  label,
  toggleLabel,
  dragTitle,
  width,
  minWidth,
  maxWidth,
  collapsed,
  onWidthChange,
  onToggle,
  children,
  dividerId,
  panelId,
}: {
  label: string
  toggleLabel: string
  dragTitle: string
  width: number
  minWidth: number
  maxWidth: number
  collapsed: boolean
  onWidthChange: (width: number) => void
  onToggle: () => void
  children: ReactNode
  dividerId?: string
  panelId?: string
}) {
  const fallbackId = useId()
  const gesture = useRef<ResizeGesture | null>(null)
  const suppressClick = useRef(false)
  const [dragWidth, setDragWidth] = useState<number>()
  const [animateFold, setAnimateFold] = useState(false)
  const resizing = dragWidth !== undefined
  const clamp = (value: number) => Math.max(minWidth, Math.min(value, maxWidth))
  const panelWidth = clamp(dragWidth ?? width)
  const contentId = panelId ?? fallbackId
  const Chevron = collapsed ? ChevronLeft : ChevronRight

  function cancel(pointerId: number) {
    if (gesture.current?.pointerId !== pointerId) return
    gesture.current = null
    setDragWidth(undefined)
  }

  return (
    <>
      <button
        id={dividerId}
        type="button"
        data-research-divider=""
        data-resizing={resizing}
        aria-label={toggleLabel}
        aria-controls={contentId}
        aria-expanded={!collapsed}
        title={collapsed ? toggleLabel : dragTitle}
        style={{
          width: RESEARCH_RAIL_DIVIDER_WIDTH,
          cursor: collapsed ? "pointer" : "ew-resize",
        }}
        className={cn(
          "group relative z-20 flex shrink-0 touch-none select-none items-center justify-center border-l border-r border-l-transparent border-r-border/40 text-muted-foreground/70 transition-colors hover:border-primary/30 hover:bg-primary/10 hover:text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          resizing && "border-primary/50 bg-primary/15 text-primary",
        )}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return
          suppressClick.current = false
          if (collapsed) return
          setAnimateFold(false)
          gesture.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startWidth: panelWidth,
          }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          const active = gesture.current
          if (!active || active.pointerId !== event.pointerId) return
          const delta = active.startX - event.clientX
          if (
            active.liveWidth === undefined &&
            Math.abs(delta) <= DRAG_THRESHOLD
          )
            return
          active.liveWidth = clamp(active.startWidth + delta)
          setDragWidth(active.liveWidth)
        }}
        onPointerUp={(event) => {
          const active = gesture.current
          if (!active || active.pointerId !== event.pointerId) return
          if (active.liveWidth !== undefined) {
            suppressClick.current = true
            onWidthChange(clamp(active.liveWidth))
          }
          cancel(event.pointerId)
        }}
        onPointerCancel={(event) => cancel(event.pointerId)}
        onLostPointerCapture={(event) => cancel(event.pointerId)}
        onClick={(event) => {
          if (event.detail > 0 && suppressClick.current) return
          setAnimateFold(true)
          onToggle()
        }}
        onKeyDown={(event) => {
          if (
            collapsed ||
            (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
          )
            return
          event.preventDefault()
          setAnimateFold(false)
          onWidthChange(
            clamp(
              panelWidth +
                (event.key === "ArrowLeft" ? KEYBOARD_STEP : -KEYBOARD_STEP),
            ),
          )
        }}
      >
        <Chevron className="size-4" aria-hidden="true" />
        {resizing && (
          <span
            aria-hidden="true"
            data-testid="research-rail-drag-width"
            className="pointer-events-none absolute top-3 right-full mr-1.5 whitespace-nowrap rounded border border-primary/30 bg-popover px-2 py-0.5 text-[11px] font-medium text-primary tabular-nums shadow-sm"
          >
            {Math.round(panelWidth)} px
          </span>
        )}
      </button>
      <aside
        id={contentId}
        aria-label={label}
        inert={collapsed}
        style={{ width: collapsed ? 0 : panelWidth }}
        className={cn(
          "shrink-0 overflow-hidden",
          animateFold &&
            !resizing &&
            "transition-[width] duration-300 ease-in-out motion-reduce:transition-none",
        )}
        onTransitionEnd={(event) => {
          if (
            event.target === event.currentTarget &&
            event.propertyName === "width"
          )
            setAnimateFold(false)
        }}
      >
        <div className="h-full" style={{ width: panelWidth }}>
          <TechPanel className="flex h-full flex-col bg-muted/60 dark:bg-background/50">
            {children}
          </TechPanel>
        </div>
      </aside>
    </>
  )
}

/** Keeps cursor feedback and iframe hit-testing consistent during a rail drag. */
export const researchRailDragSurface =
  "[&:has([data-research-divider][data-resizing=true])]:cursor-ew-resize [&:has([data-research-divider][data-resizing=true])]:select-none [&:has([data-research-divider][data-resizing=true])_iframe]:pointer-events-none"
