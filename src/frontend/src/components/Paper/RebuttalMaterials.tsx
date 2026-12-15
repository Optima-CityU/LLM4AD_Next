import { useQueryClient } from "@tanstack/react-query"
import {
  ChevronDown,
  ChevronUp,
  FileText,
  FileUp,
  FolderClosed,
  FolderOpen,
  History,
  Trash2,
  X,
} from "lucide-react"
import { type ReactNode, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ApiError, type PaperWorkspaceDetail } from "@/client"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { usePaperServices } from "@/hooks/paperServices"
import { paperRegionKeys } from "@/hooks/usePaperRegions"
import {
  paperWorkspaceKeys,
  useDeletePaperSourcePath,
  useUploadPaperSource,
} from "@/hooks/usePapers"
import { paperSourceUploadTooLarge } from "@/lib/paperSourceUpload"
import { rebuttalMaterials, supplementalUploads } from "@/lib/rebuttalMaterials"
import { PaperSourceFilePicker } from "./PaperSourceFilePicker"
import "./RebuttalMaterials.css"

const key = "paper.flowFiles"

export type RebuttalMaterialsProps = {
  workspace: PaperWorkspaceDetail
  mainPath?: string
  onOpenSource: (path?: string) => void
  onReport: (reviewId: string) => void
  onHistory?: () => void
}

type Operation =
  | { kind: "paper" | "supplement" }
  | { kind: "remove"; path: string }
type Selection = {
  operation: Operation
  version: string
  trigger: HTMLButtonElement
}

/** Keep the source version seen when the author opened this dialog. */
function MaterialDialog({
  workspace,
  selection,
  mainPath,
  close,
}: Pick<RebuttalMaterialsProps, "workspace" | "mainPath"> & {
  selection: Selection
  close: () => void
}) {
  const { t } = useTranslation()
  const { papers } = usePaperServices()
  const dialog = useRef<HTMLDivElement>(null)
  const client = useQueryClient()
  const upload = useUploadPaperSource(workspace.id)
  const remove = useDeletePaperSourcePath(workspace.id)
  const [files, setFiles] = useState<File[]>([])
  const [error, setError] = useState("")
  const [saving, setSaving] = useState(false)
  const [conflicted, setConflicted] = useState(false)
  const { operation } = selection
  const { kind } = operation
  const current = rebuttalMaterials(workspace, mainPath)
  const stale =
    conflicted ||
    current.version !== selection.version ||
    (kind === "remove" && !current.supplements.includes(operation.path))
  const canSubmit =
    kind === "remove" || (files.length > 0 && !paperSourceUploadTooLarge(files))
  const title = {
    paper: "addPaper",
    supplement: "addSupplement",
    remove: "removeTitle",
  }[kind]
  const hint = {
    paper: "addPaperHint",
    supplement: "addSupplementHint",
    remove: "removeHint",
  }[kind]

  const conflict = () => {
    setConflicted(true)
    void client.invalidateQueries({
      queryKey: paperWorkspaceKeys.detail(workspace.id),
    })
  }

  const submit = async () => {
    if (saving || stale || !canSubmit) return
    setSaving(true)
    setError("")
    try {
      // The upload route merges by workspace ID. Check the saved base before sending files.
      const fresh = await papers.getWorkspace({
        workspaceId: workspace.id,
      })
      // A workspace switch can dismiss the dialog while the preflight is pending.
      if (!dialog.current?.isConnected) return
      const { source, version, supplements } = rebuttalMaterials(
        fresh,
        mainPath,
      )
      if (version !== selection.version || (kind !== "paper" && !source))
        return conflict()
      if (kind === "remove") {
        if (!source || !supplements.includes(operation.path)) return conflict()
        await remove.mutateAsync({
          sourceVersionId: source.id,
          path: operation.path,
        })
      } else {
        await upload.mutateAsync({
          files: kind === "paper" ? files : supplementalUploads(files),
        })
      }
      void client.invalidateQueries({
        queryKey: paperRegionKeys.snapshot(workspace.id),
      })
      close()
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) conflict()
      else setError(t(`${key}.failed`))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) close()
      }}
    >
      <DialogContent
        contentRef={dialog}
        className="ar-files-dialog"
        showCloseButton={!saving}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (selection.trigger.isConnected)
            selection.trigger.focus({ preventScroll: true })
        }}
      >
        <DialogHeader>
          <DialogTitle>{t(`${key}.${title}`)}</DialogTitle>
          <DialogDescription>{t(`${key}.${hint}`)}</DialogDescription>
        </DialogHeader>
        {kind === "remove" ? (
          <strong>{operation.path}</strong>
        ) : (
          <PaperSourceFilePicker
            purpose={kind === "paper" ? "source" : "project_context"}
            files={files}
            setFiles={setFiles}
            disabled={saving}
          />
        )}
        {!saving && (stale || error) && (
          <p role="alert">{stale ? t(`${key}.changed`) : error}</p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={close}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant={kind === "remove" ? "destructive" : "default"}
            disabled={saving || stale || !canSubmit}
            onClick={() => void submit()}
          >
            {saving
              ? t(`${key}.saving`)
              : kind === "remove"
                ? t(`${key}.confirmRemove`)
                : t("paper.source.uploadSelection")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function FileGroup({
  title,
  count,
  action,
  children,
}: {
  title: string
  count: number
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="ar-files-group">
      <div className="ar-files-group-heading">
        <h3>
          {title} <span className="ar-files-count">{count}</span>
        </h3>
        {action}
      </div>
      {children}
    </section>
  )
}

/** Anchor the shelf to the full header without taking space from React Flow. */
function MaterialsShelf({
  workspace,
  mainPath,
  onOpenSource,
  onReport,
  onHistory,
}: RebuttalMaterialsProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const { local } = usePaperServices()
  const [selection, setSelection] = useState<Selection | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const { source, main, originals, supplements, reviews, count, version } =
    rebuttalMaterials(workspace, mainPath)
  const start = (operation: Operation, button: HTMLButtonElement) =>
    setSelection({ operation, version, trigger: button })
  const leave = (action?: () => void) => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
    action?.()
  }
  const fileRow = (path: string, original: boolean) => (
    <div className="ar-files-row" key={path}>
      <button
        type="button"
        data-material-path={path}
        title={path}
        className="ar-files-name"
        onClick={() => leave(() => onOpenSource(path))}
      >
        <FileText aria-hidden="true" />
        <span>{path.split("/").pop()}</span>
      </button>
      {original || local ? (
        path === main && <small>{t(`${key}.current`)}</small>
      ) : (
        <button
          type="button"
          className="ar-files-remove"
          disabled={path !== path.trim() || !originals.length}
          aria-label={t(`${key}.remove`, { path })}
          onClick={(event) =>
            start({ kind: "remove", path }, event.currentTarget)
          }
        >
          <Trash2 aria-hidden="true" />
        </button>
      )}
    </div>
  )
  const uploadButton = (kind: "paper" | "supplement", label: string) =>
    !local && (
      <button
        type="button"
        aria-label={label}
        title={label}
        data-testid={`rebuttal-import-${kind}`}
        onClick={(event) => start({ kind }, event.currentTarget)}
      >
        <FileUp aria-hidden="true" />
        {t(`${key}.upload`)}
      </button>
    )
  const Folder = open ? FolderOpen : FolderClosed
  const Chevron = open ? ChevronUp : ChevronDown
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!selection) setOpen(next)
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="ar-files-toggle"
          ref={trigger}
          data-testid="rebuttal-materials"
          aria-label={`${t(`${key}.toggle`)} ${count}`}
        >
          <Folder aria-hidden="true" />
          <span>{t(`${key}.toggle`)}</span>
          <span className="ar-files-count">{count}</span>
          <Chevron aria-hidden="true" />
        </button>
      </PopoverTrigger>
      {/* Register the header anchor after Radix registers its default trigger anchor. */}
      <PopoverAnchor className="ar-files-anchor" aria-hidden="true" />
      <PopoverContent
        align="end"
        sideOffset={0}
        collisionPadding={4}
        className="ar-files-panel"
        data-testid="rebuttal-materials-panel"
        aria-label={t(`${key}.title`)}
        onCloseAutoFocus={(event) => {
          if (!open && document.activeElement !== document.body)
            event.preventDefault()
        }}
      >
        <div className="ar-files-head">
          <h2>{t(`${key}.title`)}</h2>
          <span>{t(`${key}.preview`)}</span>
          {onHistory && (
            <button type="button" onClick={() => leave(onHistory)}>
              <History aria-hidden="true" />
              {t(`${key}.history`)}
            </button>
          )}
          <button
            type="button"
            aria-label={t(`${key}.close`)}
            onClick={() => leave()}
          >
            <X aria-hidden="true" />
          </button>
        </div>
        {workspace.active_source_version_id && !source ? (
          <p role="alert">{t(`${key}.missingVersion`)}</p>
        ) : (
          <div className="ar-files-groups">
            <FileGroup
              title={t(`${key}.paper`)}
              count={originals.length}
              action={!source && uploadButton("paper", t(`${key}.addPaper`))}
            >
              {!source && <p>{t(`${key}.noPaper`)}</p>}
              {source && !main && <p>{t(`${key}.unknown`)}</p>}
              {originals.map((path) => fileRow(path, true))}
            </FileGroup>
            <FileGroup
              title={t(`${key}.supplements`)}
              count={supplements.length}
              action={
                source && uploadButton("supplement", t(`${key}.addSupplement`))
              }
            >
              {!supplements.length && <p>{t(`${key}.noSupplements`)}</p>}
              {supplements.map((path) => fileRow(path, false))}
            </FileGroup>
            <FileGroup title={t(`${key}.reports`)} count={reviews.length}>
              {!reviews.length && <p>{t(`${key}.noReports`)}</p>}
              {reviews.map((review) => {
                const name = [review.reviewer_label, review.title]
                  .filter(Boolean)
                  .join(" · ")
                return (
                  <div className="ar-files-row" key={review.id}>
                    <button
                      type="button"
                      data-material-review={review.id}
                      title={name}
                      className="ar-files-name"
                      onClick={() => leave(() => onReport(review.id))}
                    >
                      <FileText aria-hidden="true" />
                      <span>{name}</span>
                    </button>
                    <small>{t(`${key}.linked`)}</small>
                  </div>
                )
              })}
            </FileGroup>
          </div>
        )}
        {selection && (
          <MaterialDialog
            workspace={workspace}
            mainPath={mainPath}
            selection={selection}
            close={() => setSelection(null)}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

export default function RebuttalMaterials(props: RebuttalMaterialsProps) {
  return <MaterialsShelf key={props.workspace.id} {...props} />
}
