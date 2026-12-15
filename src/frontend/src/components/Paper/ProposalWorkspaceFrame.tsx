import { FolderTree } from "lucide-react"
import {
  type ReactNode,
  type Ref,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"

import {
  RESEARCH_RAIL_DIVIDER_WIDTH,
  ResearchRightRail,
  researchRailDragSurface,
} from "@/components/AutoResearch/ResearchRightRail"
import TechPanel from "@/components/Evolution/TechPanel"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet"
import { usePersistentState } from "@/hooks/usePersistentState"
import { cn } from "@/lib/utils"
import { ProposalPaneReadability } from "./ProposalPaneReadability"

const DESKTOP_WIDTH = 1024
const LEGACY_DEFAULT_WIDTHS = new Set([384, 480])
const DEFAULT_FILES_WIDTH = 552
const MIN_FILES_WIDTH = 240
const MAX_FILES_WIDTH = 880
const MIN_CONVERSATION_WIDTH = 432
const dismissDesktop = (afterClose?: () => void) => afterClose?.()

function clampFilesWidth(width: number, max: number) {
  return Math.max(
    MIN_FILES_WIDTH,
    Math.min(max, Number.isFinite(width) ? width : DEFAULT_FILES_WIDTH),
  )
}

function migrateFilesWidth() {
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem("autoproposal:filesWidth:v2") ??
        window.localStorage.getItem("autoproposal:filesWidth") ??
        "null",
    )
    if (typeof value === "number" && !LEGACY_DEFAULT_WIDTHS.has(value)) {
      return clampFilesWidth(value, MAX_FILES_WIDTH)
    }
  } catch {
    // The fallback also covers storage unavailable to this browser.
  }
  return DEFAULT_FILES_WIDTH
}

/** Keeps the workbench mounted while the files pane changes presentation. */
export default function ProposalWorkspaceFrame({
  mode = "proposal",
  files,
  filesTriggerRef,
  requestFilesKey,
  persistLayout = true,
  filesAction,
  children,
}: {
  mode?: "proposal" | "manuscript"
  files: (dismiss: (afterClose?: () => void) => void) => ReactNode
  filesTriggerRef?: Ref<HTMLButtonElement>
  requestFilesKey?: number
  persistLayout?: boolean
  filesAction?: ReactNode
  children: ReactNode
}) {
  const { t } = useTranslation()
  const manuscript = mode === "manuscript"
  const afterDismiss = useRef<(() => void) | undefined>(undefined)
  const frameRef = useRef<HTMLDivElement>(null)
  const [frameWidth, setFrameWidth] = useState(0)
  const desktop = frameWidth >= DESKTOP_WIDTH
  const [filesOpen, setFilesOpen] = useState(false)
  const [filesCollapsed, setFilesCollapsed] = usePersistentState(
    !persistLayout
      ? null
      : manuscript
        ? "autorebuttal:filesCollapsed"
        : "autoproposal:filesCollapsed",
    false,
  )
  useLayoutEffect(() => {
    if (requestFilesKey === undefined) return
    if (desktop) setFilesCollapsed(false)
    else setFilesOpen(true)
  }, [requestFilesKey, desktop, setFilesCollapsed])
  const [savedFilesWidth, setSavedFilesWidth] = usePersistentState(
    !persistLayout
      ? null
      : manuscript
        ? "autorebuttal:filesWidth:v2"
        : "autoproposal:filesWidth:v3",
    manuscript ? 0 : persistLayout ? migrateFilesWidth : DEFAULT_FILES_WIDTH,
  )
  const maxFilesWidth = Math.min(
    manuscript ? 1850 : MAX_FILES_WIDTH,
    frameWidth -
      (manuscript ? 346 : MIN_CONVERSATION_WIDTH) -
      RESEARCH_RAIL_DIVIDER_WIDTH,
  )
  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const update = () => {
      const width = frame.clientWidth
      setFrameWidth(width)
      if (width >= DESKTOP_WIDTH) setFilesOpen(false)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [])

  const filesLabel = t(
    manuscript ? "paper.rebuttalPane.title" : "paper.proposalWorkspace.files",
  )
  const toggleLabel = t(
    filesCollapsed
      ? "paper.proposalWorkspace.expand"
      : "paper.proposalWorkspace.collapse",
    { label: filesLabel },
  )

  return (
    <div
      ref={frameRef}
      data-testid={manuscript ? "rebuttal-workspace" : "proposal-workspace"}
      className="arc-shell flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden"
    >
      {!desktop && (
        <div className="flex shrink-0 justify-end border-b bg-muted/25 px-2 py-1">
          <Sheet open={filesOpen} onOpenChange={setFilesOpen}>
            <SheetTrigger asChild>
              <Button
                data-paper-files-trigger=""
                ref={filesTriggerRef}
                variant="ghost"
                size="sm"
              >
                <FolderTree data-icon="inline-start" />
                {filesLabel}
              </Button>
            </SheetTrigger>
            <SheetContent
              data-paper-files-sheet=""
              onPointerDownOutside={(event) => {
                // Touch dismissal waits for click. The child dialog may have
                // closed by then, but that same tap must not dismiss the sheet.
                const target = event.target
                if (
                  target instanceof Element &&
                  (!target.isConnected ||
                    target.closest('[role="dialog"], [role="alertdialog"]'))
                )
                  event.preventDefault()
              }}
              onCloseAutoFocus={(event) => {
                const handoff = afterDismiss.current
                afterDismiss.current = undefined
                if (!handoff) return
                event.preventDefault()
                handoff()
              }}
              className="arc-shell w-[calc(100%-1rem)] gap-0 sm:max-w-[30rem]"
              aria-describedby={undefined}
            >
              <SheetTitle className="border-b px-3 py-3 pr-12 text-sm">
                {filesLabel}
              </SheetTitle>
              {filesAction}
              <ProposalPaneReadability>
                {files((afterClose) => {
                  afterDismiss.current = afterClose
                  setFilesOpen(false)
                })}
              </ProposalPaneReadability>
            </SheetContent>
          </Sheet>
        </div>
      )}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 overflow-hidden",
          researchRailDragSurface,
        )}
      >
        <div
          id={manuscript ? "rebuttal-center" : "proposal-center"}
          className="min-w-0 flex-1 overflow-hidden p-2"
        >
          <TechPanel
            showCorners={false}
            className="flex h-full flex-col rounded-2xl border border-border/50 bg-background"
          >
            {children}
          </TechPanel>
        </div>
        {desktop && (
          <ResearchRightRail
            dividerId={
              manuscript ? "rebuttal-files-resize" : "proposal-files-resize"
            }
            panelId={manuscript ? "rebuttal-files" : "proposal-files"}
            label={filesLabel}
            toggleLabel={toggleLabel}
            dragTitle={t("autoResearch.sidebar.dragOrClick")}
            width={Math.max(
              manuscript ? 320 : MIN_FILES_WIDTH,
              clampFilesWidth(
                manuscript && !savedFilesWidth
                  ? frameWidth * 0.74
                  : savedFilesWidth,
                maxFilesWidth,
              ),
            )}
            minWidth={manuscript ? 320 : MIN_FILES_WIDTH}
            maxWidth={maxFilesWidth}
            collapsed={filesCollapsed}
            onWidthChange={setSavedFilesWidth}
            onToggle={() => setFilesCollapsed((value) => !value)}
          >
            <ProposalPaneReadability>
              {files(dismissDesktop)}
            </ProposalPaneReadability>
          </ResearchRightRail>
        )}
      </div>
    </div>
  )
}
