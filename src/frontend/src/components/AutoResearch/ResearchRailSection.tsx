import {
  ChevronDown,
  ChevronRight,
  Clock,
  Info,
  type LucideIcon,
} from "lucide-react"
import { type ReactNode, type Ref, useId, useState } from "react"

import { cn } from "@/lib/utils"

/** The heading and sibling controls used by the research workspaces. */
export function ResearchRailHeading({
  icon: Icon,
  title,
  actions,
  disclosure,
}: {
  icon: LucideIcon
  title: string
  actions?: ReactNode
  disclosure?: {
    open: boolean
    controls: string
    onToggle: () => void
    ref?: Ref<HTMLButtonElement>
  }
}) {
  const label = (
    <>
      <Icon className="size-3.5 shrink-0 text-primary/80" aria-hidden="true" />
      <span className="min-w-0 truncate text-[11px] font-semibold uppercase tracking-wider text-foreground/80">
        {title}
      </span>
    </>
  )
  return (
    <header className="flex min-h-9 shrink-0 items-stretch border-b border-border/40">
      <h2 className="flex min-w-0 flex-1 items-stretch">
        {disclosure ? (
          <button
            ref={disclosure.ref}
            type="button"
            aria-expanded={disclosure.open}
            aria-controls={disclosure.controls}
            className="flex min-w-0 flex-1 items-center gap-2 px-3 text-left transition-colors hover:bg-primary/6 focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
            onClick={disclosure.onToggle}
          >
            {disclosure.open ? (
              <ChevronDown
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            ) : (
              <ChevronRight
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            )}
            {label}
          </button>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-2 px-3">
            {label}
          </span>
        )}
      </h2>
      {actions && (
        <div className="flex shrink-0 items-center gap-0.5 pr-2">{actions}</div>
      )}
    </header>
  )
}

/** Always-visible project context at the top of a research sidebar. */
export function ResearchRailProjectInfo({
  label,
  subject,
  description,
  created,
  metadata,
  actions,
  children,
}: {
  label: string
  subject: string
  description?: string | null
  created?: { dateTime: string; label: string; text: string }
  metadata?: ReactNode
  actions?: ReactNode
  children?: ReactNode
}) {
  return (
    <section
      aria-label={label}
      className="min-w-0 shrink-0 border-b border-border/40"
    >
      <ResearchRailHeading icon={Info} title={label} actions={actions} />
      <div className="space-y-2 px-3 py-2.5">
        <p
          title={subject}
          className="line-clamp-2 text-[13px] leading-relaxed font-semibold text-foreground [overflow-wrap:anywhere]"
        >
          {subject || "—"}
        </p>
        {description?.trim() && (
          <p
            title={description}
            className="line-clamp-2 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]"
          >
            {description}
          </p>
        )}
        {(created || metadata) && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
            {created && (
              <>
                <Clock
                  className="size-3 shrink-0 text-muted-foreground/60"
                  aria-hidden="true"
                />
                <time
                  className="min-w-0 truncate font-mono tabular-nums"
                  dateTime={created.dateTime}
                  title={created.label}
                >
                  {created.text}
                </time>
              </>
            )}
            {metadata}
          </div>
        )}
        {children}
      </div>
    </section>
  )
}

/** The original AutoResearch disclosure, also used by the proposal file section. */
export function ResearchRailDisclosure({
  icon,
  title,
  defaultOpen = true,
  grow = false,
  right,
  stickyTop,
  children,
  keepMounted = false,
  showActionsWhenClosed = false,
  triggerRef,
  bodyTestId,
  testId,
  className,
  bodyClassName,
  keyboardScroll = false,
}: {
  icon: LucideIcon
  title: string
  defaultOpen?: boolean
  grow?: boolean
  right?: ReactNode
  stickyTop?: ReactNode
  children: ReactNode
  keepMounted?: boolean
  showActionsWhenClosed?: boolean
  triggerRef?: Ref<HTMLButtonElement>
  bodyTestId?: string
  testId?: string
  className?: string
  bodyClassName?: string
  keyboardScroll?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const bodyId = useId()
  return (
    <section
      aria-label={title}
      data-testid={testId}
      data-state={open ? "open" : "closed"}
      className={cn(
        "flex min-w-0 flex-col border-b border-border/40",
        open && grow ? "min-h-0 flex-1" : "shrink-0",
        className,
      )}
    >
      <ResearchRailHeading
        icon={icon}
        title={title}
        actions={open || showActionsWhenClosed ? right : undefined}
        disclosure={{
          open,
          controls: bodyId,
          onToggle: () => setOpen((value) => !value),
          ref: triggerRef,
        }}
      />
      {open && stickyTop && <div className="shrink-0 px-3">{stickyTop}</div>}
      {(open || keepMounted) && (
        <div
          id={bodyId}
          data-testid={bodyTestId}
          hidden={!open}
          tabIndex={open && keyboardScroll ? 0 : undefined}
          className={cn(
            "px-3 pb-3",
            grow
              ? "min-h-0 flex-1 overflow-y-auto"
              : "max-h-[40vh] overflow-y-auto overscroll-contain",
            bodyClassName,
          )}
        >
          {children}
        </div>
      )}
    </section>
  )
}
