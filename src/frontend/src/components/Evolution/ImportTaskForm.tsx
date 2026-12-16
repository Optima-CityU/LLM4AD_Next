import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { AlertCircle, FileSearch, Import } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Llm4AdMemoryService } from "@/client"
import MemoryProviderBindingEditor from "@/components/Memory/MemoryProviderBindingEditor"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import useCustomToast from "@/hooks/useCustomToast"
import {
  type ArchiveImported,
  type ArchivePreview,
  archiveError,
  archiveWarning,
  discardArchive,
  type ImportSelection,
  importArchive,
  inspectArchive,
  isArchiveImportRejection,
  isArchivePreviewExpired,
} from "@/lib/evolutionArchive"
import { taskKeys } from "@/lib/task-queries"
import { ArchiveImportFile, type ImportProgress } from "./ArchiveImportFile"
import {
  ArchiveImportPreview,
  archiveProjectFields,
} from "./ArchiveImportPreview"

type ImportTaskFormProps = {
  projectId?: string
  name?: string
  onNameChange?: (name: string) => void
  buildModeSelector?: ReactNode
  onImported?: () => void
  onClose: () => void
  onPendingChange: (pending: boolean) => void
}

function MemoryOptions({
  projectId,
  value,
  onChange,
  disabled,
}: {
  projectId?: string
  value?: boolean
  onChange: (value?: boolean) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [bindingOpen, setBindingOpen] = useState(false)
  const memoryQueryKey = ["projectMemoryConfig", projectId]
  const memoryQuery = useQuery({
    queryKey: memoryQueryKey,
    queryFn: () =>
      Llm4AdMemoryService.getProjectMemoryConfig({ projectId: projectId! }),
    enabled: !!projectId,
  })
  const bindingQuery = useQuery({
    queryKey: ["memory-provider-binding"],
    queryFn: () => Llm4AdMemoryService.getMemoryProviderBinding(),
    select: (binding) => ({
      ...binding,
      configured: binding.configured ?? false,
      embedding_locked: binding.embedding_locked ?? false,
      message: binding.message ?? "",
    }),
    enabled: bindingOpen,
  })
  const memoryMessage = !projectId
    ? "evolution.importArchive.memoryOn"
    : memoryQuery.isPending
      ? "evolution.importMemoryChecking"
      : memoryQuery.isError
        ? "evolution.importMemorySettingsUnavailable"
        : memoryQuery.data?.system_runtime_available &&
            memoryQuery.data.mindmemos_binding_id
          ? "evolution.importMemoryCloud"
          : "evolution.importMemoryLocal"
  return (
    <Dialog open={bindingOpen} onOpenChange={setBindingOpen}>
      <section className="grid min-w-0 gap-2 rounded-lg border p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Checkbox
            id="import-enable-memory"
            checked={value ?? "indeterminate"}
            disabled={disabled}
            onCheckedChange={(checked) => onChange(checked === true)}
            aria-describedby="import-memory-help"
          />
          <Label htmlFor="import-enable-memory">
            {t("evolution.importArchive.memory")}
          </Label>
          {value !== undefined && (
            <Button
              type="button"
              size="sm"
              variant="link"
              className="ml-auto h-auto p-0 text-xs"
              disabled={disabled}
              onClick={() => onChange(undefined)}
            >
              {t("evolution.importArchive.keepMemory")}
            </Button>
          )}
        </div>
        <p
          id="import-memory-help"
          className="text-xs leading-relaxed text-muted-foreground"
        >
          {t(
            value === undefined
              ? "evolution.importArchive.memoryHint"
              : value
                ? memoryMessage
                : "evolution.importArchive.memoryOff",
          )}
        </p>
        {value !== false && memoryQuery.data?.system_runtime_available && (
          <DialogTrigger asChild>
            <Button
              type="button"
              variant="link"
              className="h-auto justify-start whitespace-normal p-0 text-left text-xs"
              disabled={disabled}
            >
              {t("evolution.importConfigureMemory")}
            </Button>
          </DialogTrigger>
        )}
      </section>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("memory.providerBinding.title")}</DialogTitle>
          <DialogDescription>
            {t("evolution.importMemoryBindingHint")}
          </DialogDescription>
        </DialogHeader>
        {bindingQuery.isPending ? (
          <p role="status">{t("common.loading")}</p>
        ) : bindingQuery.isError ? (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-destructive">
              {t("evolution.importMemoryLoadError")}
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={() => bindingQuery.refetch()}
            >
              {t("common.retry")}
            </Button>
          </div>
        ) : (
          <MemoryProviderBindingEditor
            binding={bindingQuery.data}
            onSaved={() => {
              queryClient.invalidateQueries({
                queryKey: ["memory-provider-binding"],
              })
              queryClient.invalidateQueries({ queryKey: memoryQueryKey })
              setBindingOpen(false)
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

/** Inspect either ZIP format before allowing an explicit import. */
export default function ImportTaskForm({
  projectId,
  buildModeSelector,
  onImported,
  onClose,
  onPendingChange,
}: ImportTaskFormProps) {
  const { t, i18n } = useTranslation()
  const { showSuccessToast } = useCustomToast()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState("")
  const [cancelled, setCancelled] = useState(false)
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [review, setReview] = useState<{
    preview: ArchivePreview
    selection: ImportSelection
  } | null>(null)
  const [pending, setPending] = useState(false)
  const [retry, setRetry] = useState<ImportSelection | null>(null)
  const notice = useRef<HTMLDivElement>(null)
  const action = useRef<HTMLButtonElement>(null)
  const inspecting = useRef<AbortController | null>(null)
  const staged = useRef<string | null>(null)
  const committing = useRef(false)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      inspecting.current?.abort()
      if (staged.current && !committing.current)
        void discardArchive(staged.current)
      staged.current = null
    }
  }, [])

  // Bring the result into view even when the build selector fills the phone screen.
  useEffect(() => {
    if (error || review?.preview || cancelled) {
      notice.current?.focus({ preventScroll: true })
      notice.current?.scrollIntoView({ block: "start", behavior: "instant" })
    } else if (file) {
      action.current?.focus({ preventScroll: true })
    }
  }, [error, review?.preview, cancelled, file, progress?.phase])

  function clearPreview() {
    if (staged.current) void discardArchive(staged.current)
    staged.current = null
    setReview(null)
    setRetry(null)
    setError("")
    setCancelled(false)
  }

  function selectFiles(incoming: FileList | null) {
    if (inspecting.current || committing.current) return
    clearPreview()
    const selected = incoming?.[0]
    if (incoming && incoming.length !== 1) {
      setError(t("evolution.packageSingleRequired"))
      setFile(null)
    } else if (selected && !selected.name.toLowerCase().endsWith(".zip")) {
      setError(t("evolution.packageZipRequired"))
      setFile(null)
    } else {
      setFile(selected ?? null)
    }
  }

  function cancelPreview() {
    inspecting.current?.abort()
    inspecting.current = null
    setProgress(null)
    setCancelled(true)
  }

  async function inspect() {
    if (!file || inspecting.current || staged.current || committing.current)
      return
    const controller = new AbortController()
    inspecting.current = controller
    setCancelled(false)
    setError("")
    const language = i18n.language.startsWith("zh") ? "zh" : "en"
    try {
      const preview = await inspectArchive(
        file,
        language,
        (phase, percent) => {
          if (
            !controller.signal.aborted &&
            (phase === "upload" || phase === "inspect")
          ) {
            setProgress({ phase, percent })
          }
        },
        controller.signal,
      )
      if (
        controller.signal.aborted ||
        !preview.transfer_id ||
        !preview.versions.length
      ) {
        if (preview.transfer_id) void discardArchive(preview.transfer_id)
        if (!controller.signal.aborted)
          setError(t("evolution.importArchive.invalid"))
        return
      }
      staged.current = preview.transfer_id
      setReview({
        preview,
        selection: projectId
          ? { language, project_id: projectId }
          : { language, ...archiveProjectFields(preview) },
      })
    } catch (cause) {
      if (!controller.signal.aborted) setError(archiveError(cause))
    } finally {
      if (inspecting.current === controller) {
        inspecting.current = null
        if (!controller.signal.aborted) setProgress(null)
      }
    }
  }

  const single =
    review?.preview.versions.length === 1 || !!review?.selection.version
  const canImport = !!projectId || !!review?.selection.name?.trim()

  async function submit() {
    const transfer = staged.current
    if (!review || !transfer || !canImport || committing.current) return
    // A lost response may mask a completed import. Keep both the receipt and
    // the exact request body stable until the user retries or discards it.
    const selection = retry ?? {
      ...review.selection,
      name: review.selection.name?.trim() || undefined,
    }
    committing.current = true
    setPending(true)
    onPendingChange(true)
    setError("")
    let imported: ArchiveImported
    try {
      imported = await importArchive(transfer, selection)
    } catch (cause) {
      if (staged.current !== transfer) {
        void discardArchive(transfer)
        return
      }
      // A rejection of a retry cannot rule out an earlier successful commit.
      if (!retry) {
        if (isArchivePreviewExpired(cause)) clearPreview()
        else if (!isArchiveImportRejection(cause)) setRetry(selection)
      }
      setError(archiveError(cause))
      return
    } finally {
      committing.current = false
      if (mounted.current) {
        setPending(false)
        onPendingChange(false)
      }
    }
    void queryClient.invalidateQueries({ queryKey: ["listProjects"] })
    void queryClient.invalidateQueries({
      queryKey: ["getProject", imported.project_id],
    })
    void queryClient.invalidateQueries({
      queryKey: taskKeys.tasks(imported.project_id),
    })
    void queryClient.invalidateQueries({
      queryKey: taskKeys.detail(imported.task_id),
    })
    if (staged.current !== transfer) return
    staged.current = null
    showSuccessToast(
      [
        t("evolution.importArchive.success", { count: imported.versions }),
        ...new Set(imported.warnings.map(archiveWarning)),
      ].join(" "),
    )
    onClose()
    onImported?.()
    void navigate({
      to: "/evolution",
      search: { projectId: imported.project_id, taskId: imported.task_id },
    })
  }

  return (
    <div
      className="flex min-h-0 min-w-0 flex-col gap-3"
      data-testid="archive-import-form"
    >
      <div className="relative flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain p-1">
        {buildModeSelector}
        <ArchiveImportFile
          file={file}
          onSelect={selectFiles}
          disabled={pending}
          progress={progress}
          inspected={!!review}
        />
        {(error || cancelled || review) && (
          <div
            ref={notice}
            tabIndex={-1}
            className="grid min-w-0 gap-4 outline-none"
          >
            {error && (
              <Alert variant="destructive" className="p-3">
                <AlertCircle aria-hidden />
                <AlertDescription>
                  {error}
                  {retry && <p>{t("evolution.importArchive.retryHint")}</p>}
                </AlertDescription>
              </Alert>
            )}
            {cancelled && (
              <p role="status" className="text-sm text-muted-foreground">
                {t("evolution.importArchive.cancelled")}
              </p>
            )}
            {review && (
              <>
                <ArchiveImportPreview
                  preview={review.preview}
                  selection={review.selection}
                  disabled={pending || !!retry}
                  onChange={(selection) => setReview({ ...review, selection })}
                />
                <MemoryOptions
                  projectId={projectId}
                  value={review.selection.enable_memory}
                  onChange={(enable_memory) =>
                    setReview({
                      ...review,
                      selection: { ...review.selection, enable_memory },
                    })
                  }
                  disabled={pending || !!retry}
                />
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t("evolution.importArchive.account")}
                </p>
              </>
            )}
          </div>
        )}
      </div>
      <DialogFooter className="shrink-0 border-t pt-3">
        {!progress && (
          <Button
            variant="outline"
            type="button"
            onClick={onClose}
            disabled={pending}
          >
            {t("common.cancel")}
          </Button>
        )}
        {progress ? (
          <Button
            ref={action}
            type="button"
            variant="secondary"
            onClick={cancelPreview}
          >
            {t("evolution.importArchive.cancelTransfer")}
          </Button>
        ) : review ? (
          <LoadingButton
            type="button"
            data-testid="archive-import"
            loading={pending}
            disabled={!canImport}
            className="h-auto min-h-9 whitespace-normal"
            onClick={submit}
          >
            {!pending && <Import />}
            {t(
              pending
                ? "evolution.importArchive.creating"
                : retry
                  ? "evolution.importArchive.retry"
                  : !projectId
                    ? "evolution.importArchive.create"
                    : single
                      ? "evolution.importArchive.addOne"
                      : "evolution.importArchive.add",
            )}
          </LoadingButton>
        ) : (
          <Button
            ref={action}
            type="button"
            data-testid="archive-preview"
            disabled={!file}
            onClick={inspect}
          >
            <FileSearch />
            {t("evolution.importArchive.preview")}
          </Button>
        )}
      </DialogFooter>
    </div>
  )
}
