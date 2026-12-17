import { Download, FileArchive, Loader2 } from "lucide-react"
import {
  type ReactElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { isDemoProjectId, isDemoTaskId } from "@/data/demoFixtures"
import {
  type ArchivePreview,
  archiveError,
  archiveSize,
  archiveWarning,
  downloadArchive,
  type ExportSelection,
  getArchiveOptions,
} from "@/lib/evolutionArchive"
import {
  type ArchiveContents,
  ArchiveFiles,
  ArchiveScope,
  estimateSize,
  inputsOnly,
} from "./ArchiveExportOptions"

type ArchiveExportProps = {
  projectId: string
} & (
  | {
      taskId: string
      children: ReactElement
      onWorkspaceDownload?: (id: string, signal: AbortSignal) => Promise<void>
      onMenuClose?: never
    }
  | {
      taskId?: never
      children?: never
      onWorkspaceDownload?: never
      onMenuClose: () => void
    }
)

type Progress = { phase: "pack" | "download"; percent?: number }

const defaults = { results: true, history: true, logs: false }
const noExtras = { results: false, history: false, logs: false }

export default function ArchiveExport(props: ArchiveExportProps) {
  if (isDemoProjectId(props.projectId) || isDemoTaskId(props.taskId))
    return null
  return (
    <ArchiveExportDialog key={props.taskId ?? props.projectId} {...props} />
  )
}

function ArchiveExportDialog({
  projectId,
  taskId,
  children,
  onWorkspaceDownload,
  onMenuClose,
}: ArchiveExportProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<ArchivePreview | null>(null)
  const [single, setSingle] = useState(taskId)
  const [preferences, setPreferences] = useState<ArchiveContents>(defaults)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [error, setError] = useState("")
  const request = useRef<AbortController | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const retry = useRef<HTMLButtonElement>(null)

  useEffect(() => () => request.current?.abort(), [])

  const versions = preview?.versions ?? []
  const selected = single
    ? versions.filter((version) => version.key === single)
    : versions
  const contents = selected.every(inputsOnly) ? noExtras : preferences
  const ready = !!preview && selected.length > 0
  const missing = preview && !ready
  const raw =
    onWorkspaceDownload && single && selected[0]?.status !== "uninitialized"
  useLayoutEffect(() => {
    if (!error && !missing) return
    retry.current?.focus({ preventScroll: true })
    retry.current?.parentElement?.scrollIntoView({ block: "nearest" })
  }, [error, missing])

  const titleText = t(
    taskId
      ? "evolution.exportArchive.taskTitle"
      : "evolution.exportArchive.projectTitle",
  )

  async function load() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    title.current?.focus()
    setError("")
    setPreview(null)
    try {
      const data = await getArchiveOptions(projectId, taskId, controller.signal)
      if (controller.signal.aborted) return
      setPreview(data)
    } catch (cause) {
      if (!controller.signal.aborted) setError(archiveError(cause))
    } finally {
      if (request.current === controller) request.current = null
    }
  }

  function stop() {
    request.current?.abort()
    request.current = null
    setProgress(null)
  }

  function toggle(next: boolean) {
    setOpen(next)
    if (next) {
      setProgress(null)
      setPreferences(defaults)
      setSingle(taskId)
      void load()
    } else {
      stop()
    }
  }

  async function download(workspace = false) {
    if (request.current) return
    const controller = new AbortController()
    const { signal } = controller
    request.current = controller
    setError("")
    cancel.current?.focus({ preventScroll: true })
    try {
      if (workspace && onWorkspaceDownload && single) {
        setProgress({ phase: "download" })
        await onWorkspaceDownload(single, signal)
      } else if (preview && ready) {
        const selection: ExportSelection = {
          project_id: projectId,
          ...(single || taskId ? { task_id: single ?? taskId } : {}),
          scope: single ? "single" : taskId ? "family" : "project",
          revision: preview.revision,
          ...contents,
        }
        setProgress({ phase: "pack", percent: 0 })
        const notices = await downloadArchive(
          selection,
          (phase, percent) => {
            if (!signal.aborted && (phase === "pack" || phase === "download")) {
              setProgress({ phase, percent })
            }
          },
          signal,
        )
        if (!signal.aborted && notices.length) {
          toast.info(t("evolution.exportArchive.completedWithNotes"), {
            description: [...new Set(notices.map(archiveWarning))].join(" "),
            duration: 9000,
          })
        }
      }
      if (!signal.aborted) setOpen(false)
    } catch (cause) {
      if (!signal.aborted) {
        setProgress(null)
        setError(
          workspace && cause instanceof Error
            ? cause.message
            : archiveError(cause),
        )
      }
    } finally {
      if (request.current === controller) request.current = null
    }
  }

  const preparing = progress?.phase === "pack" && progress.percent === 0
  const phase =
    progress &&
    t(`evolution.exportArchive.${preparing ? "preparing" : progress.phase}`)
  const percent = preparing ? undefined : progress?.percent

  return (
    <Dialog open={open} onOpenChange={toggle}>
      <DialogTrigger asChild>
        {children ?? (
          <DropdownMenuItem
            data-testid="archive-export-project"
            onSelect={(event) => event.preventDefault()}
          >
            <FileArchive />
            {titleText}
          </DropdownMenuItem>
        )}
      </DialogTrigger>
      <DialogContent
        data-testid="archive-export-dialog"
        className="flex max-h-[calc(100dvh-1.5rem)] flex-col gap-0 overflow-hidden p-0 text-sm sm:max-w-[32rem]"
        preventOutsideClose={!!progress}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          title.current?.focus()
        }}
        onCloseAutoFocus={(event) => {
          if (onMenuClose) {
            event.preventDefault()
            onMenuClose()
          }
        }}
      >
        <DialogHeader className="min-w-0 shrink-0 gap-1 border-b px-4 py-4 pr-10 text-left sm:pl-5">
          <DialogTitle
            ref={title}
            tabIndex={-1}
            className="flex items-center gap-2 leading-6 outline-none"
          >
            <FileArchive className="size-5 shrink-0 text-primary" />
            {titleText}
          </DialogTitle>
          <DialogDescription
            className={error && !preview ? "sr-only" : "truncate"}
            title={preview?.name}
          >
            {preview?.name ??
              (error ? titleText : t("evolution.exportArchive.loading"))}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-5">
          {progress && phase ? (
            <div role="status" className="space-y-3 py-3">
              <div className="flex justify-between gap-2 font-medium">
                <span>{phase}</span>
                {percent !== undefined && (
                  <span className="tabular-nums">{percent}%</span>
                )}
              </div>
              <progress
                aria-label={phase}
                max={100}
                value={percent}
                className="block h-2.5 w-full overflow-hidden rounded-full accent-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
              />
            </div>
          ) : (
            <>
              {versions.length > 0 && (
                <ArchiveScope
                  versions={versions}
                  taskId={taskId}
                  single={single}
                  onSelect={(id) => {
                    if (missing) setPreferences({ ...preferences, logs: false })
                    setSingle(id)
                  }}
                />
              )}
              {ready && (
                <ArchiveFiles
                  contents={contents}
                  onChange={setPreferences}
                  selected={selected}
                  warnings={preview.warnings}
                />
              )}
              {!preview && !error && (
                <div
                  className="flex justify-center py-4"
                  role="status"
                  aria-label={t("evolution.exportArchive.loading")}
                >
                  <Loader2 className="size-5 animate-spin text-muted-foreground" />
                </div>
              )}
              {raw && (ready || error) && (
                <details className="border-t pt-3">
                  <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                    {t("evolution.exportArchive.raw")}
                  </summary>
                  <p className="my-2 text-xs leading-5 text-muted-foreground">
                    {t("evolution.exportArchive.rawWarning")}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    onClick={() => void download(true)}
                    data-testid="archive-export-workspace"
                  >
                    <Download />
                    {t("evolution.exportArchive.rawDownload")}
                  </Button>
                </details>
              )}
              {(missing || error) && (
                <div className="space-y-2 rounded-md bg-destructive/10 p-3">
                  <p
                    role="alert"
                    className="text-sm text-destructive [overflow-wrap:anywhere]"
                  >
                    {error ||
                      t(
                        taskId || versions.length > 0
                          ? "evolution.exportArchive.missing"
                          : "evolution.exportArchive.empty",
                      )}
                  </p>
                  <Button
                    ref={retry}
                    variant="outline"
                    type="button"
                    size="sm"
                    onClick={() => void load()}
                  >
                    {t(preview ? "common.refresh" : "common.retry")}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>

        <DialogFooter className="shrink-0 flex-row flex-wrap items-center justify-end border-t p-4 sm:px-5">
          {ready && !progress && (
            <div
              role="status"
              data-testid="archive-export-estimate"
              className="mr-auto w-full sm:w-auto sm:flex-1"
            >
              <span className="block font-medium">
                {t("evolution.exportArchive.versionCount", {
                  count: selected.length,
                })}
              </span>
              <span className="block text-xs text-muted-foreground">
                {t("evolution.exportArchive.estimate", {
                  size: archiveSize(estimateSize(selected, contents)),
                })}
              </span>
            </div>
          )}
          <Button
            ref={cancel}
            type="button"
            variant="outline"
            data-testid="archive-export-cancel"
            onClick={() => (progress ? stop() : toggle(false))}
          >
            {t(progress ? "evolution.exportArchive.cancel" : "common.cancel")}
          </Button>
          {ready && !progress && (
            <Button
              data-testid="archive-export-submit"
              type="button"
              onClick={() => void download()}
            >
              <Download />
              {t("evolution.exportArchive.submit")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
