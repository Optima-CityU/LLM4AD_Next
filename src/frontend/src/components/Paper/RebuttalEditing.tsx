import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, Copy, PencilLine, Plus, Trash2 } from "lucide-react"
import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
  ApiError,
  type PaperRegion,
  type PaperReviewResponse,
  type PaperWorkspaceDetail,
} from "@/client"
import PaperRegionDiff from "@/components/Paper/PaperRegionDiff"
import PaperRegionEvidence from "@/components/Paper/PaperRegionEvidence"
import { usePaperRegionWorkbench } from "@/components/Paper/PaperRegionWorkbench"
import {
  type PaperReviewDraft,
  PaperReviewFields,
} from "@/components/Paper/PaperReviewFields"
import {
  RebuttalLiveEditor,
  RebuttalMarkdown,
} from "@/components/Paper/RebuttalMarkdown"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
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
import { Textarea } from "@/components/ui/textarea"
import { usePaperServices } from "@/hooks/paperServices"
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard"
import {
  paperWorkspaceKeys,
  useAttachReviewerFeedback,
  useDeleteReviewerFeedback,
  useUpdateReviewerFeedback,
} from "@/hooks/usePapers"
import { rebuttalMaterials } from "@/lib/rebuttalMaterials"

const key = "paper.rebuttalTree"

type Edit = PaperReviewDraft & {
  revision: string
  metadata: boolean
  original: string
}

/** Keep the author's local copy and original revision together across branch changes. */
function useDraft<T>(workspace: PaperWorkspaceDetail, target: string) {
  const name = JSON.stringify([
    "rebuttal",
    workspace.id,
    workspace.active_source_version_id,
    target,
  ])
  const { local } = usePaperServices()
  const [draft, set] = useState<T | null>(() => {
    if (local) return null
    try {
      return JSON.parse(sessionStorage.getItem(name) ?? "null")
    } catch {
      return null
    }
  })
  const setDraft = (next: T | null) => {
    set(next)
    if (local) return
    try {
      if (next) sessionStorage.setItem(name, JSON.stringify(next))
      else sessionStorage.removeItem(name)
    } catch {
      // The editing session is still usable with storage disabled.
    }
  }
  return [draft, setDraft] as const
}

export function RebuttalCopy({
  content,
  label,
}: {
  content: string
  label?: string
}) {
  const { t } = useTranslation()
  const [copied, copy] = useCopyToClipboard()
  const Icon = copied === content ? Check : Copy
  return (
    <button
      type="button"
      className="rb-action"
      aria-label={label ?? t("paper.regions.copy")}
      title={label ?? t("paper.regions.copy")}
      onClick={async () => {
        if (!(await copy(content))) toast.error(t("paper.regions.copyFailed"))
      }}
    >
      <Icon aria-hidden="true" />
    </button>
  )
}

/** Use the actual region revision, or a report revision that also covers label and title. */
export function useRebuttalEditor({
  workspace,
  id,
  region,
  current,
  plain,
  review,
  affected,
}: {
  workspace: PaperWorkspaceDetail
  id: string
  region?: PaperRegion
  current?: string
  plain?: boolean
  review?: PaperReviewResponse
  affected?: string[]
}) {
  const { t } = useTranslation()
  const context = usePaperRegionWorkbench()
  const { local } = usePaperServices()
  const update = useUpdateReviewerFeedback(workspace.id)
  const [draft, setDraft] = useDraft<Edit>(workspace, `edit:${id}`)
  const [error, setError] = useState<"conflict" | "actionFailed" | null>(null)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const metadata = draft?.metadata ?? Boolean(review?.revision)
  const revision = metadata ? review?.revision : region?.revision
  const conflict = Boolean(
    draft && (revision !== draft.revision || error === "conflict"),
  )
  const canEdit = Boolean(
    revision &&
      current !== undefined &&
      (metadata || context) &&
      (!local || region?.kind === "rebuttal_entry"),
  )
  const changed =
    draft &&
    (draft.content !== draft.original ||
      (metadata &&
        (draft.label !== review?.reviewer_label ||
          draft.title !== (review?.title ?? ""))))
  const save = async () => {
    if (!draft || !canEdit || !changed || conflict || lock.current) return
    lock.current = true
    setBusy(true)
    setError(null)
    try {
      if (draft.metadata && review) {
        const body = {
          reviewer_label: draft.label.trim(),
          title: draft.title.trim() || null,
          content: draft.content,
          base_revision: draft.revision,
        }
        await update.mutateAsync({ reviewId: review.id, body })
        await context?.actions.refresh()
      } else if (context && region && !draft.metadata) {
        await context.actions.save.mutateAsync({
          region: { ...region, revision: draft.revision },
          content: draft.content,
        })
      } else return
      setDraft(null)
      if (review) toast.success(t("paper.rebuttal.reviewUpdated"))
    } catch (failure) {
      const stale =
        typeof failure === "object" &&
        failure !== null &&
        "status" in failure &&
        failure.status === 409
      setError(stale ? "conflict" : "actionFailed")
      if (metadata) void context?.actions.refresh()
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const field = id.startsWith("field:")
  const document = id === "submission" || id === "chair"
  const action = review
    ? "edit-report"
    : field
      ? "edit-field"
      : document
        ? `edit-${id}`
        : "edit-reply"
  const label = t(
    review
      ? "paper.rebuttal.editReviewTitle"
      : document || field
        ? "paper.regions.edit"
        : `${key}.editReply`,
  )
  return {
    trigger: canEdit && !draft && (
      <button
        type="button"
        className="rb-action"
        data-rebuttal-action={action}
        aria-label={label}
        title={label}
        onClick={() => {
          if (!revision || current === undefined) return
          setError(null)
          setDraft({
            label: review?.reviewer_label ?? "",
            title: review?.title ?? "",
            content: current,
            original: current,
            revision,
            metadata,
          })
        }}
      >
        <PencilLine aria-hidden="true" />
        {review && t(`${key}.correct`)}
        {field && label}
      </button>
    ),
    panel: draft && (
      <div className="rb-editor" data-testid="rebuttal-region-editor">
        {review && <p>{t(`${key}.checkChanges`)}</p>}
        {affected && affected.length > 0 && (
          <p>
            {t(`${key}.affected`)} · {affected.join(" · ")}
          </p>
        )}
        <RebuttalLiveEditor content={draft.content} plain={plain}>
          {draft.metadata ? (
            <PaperReviewFields
              value={draft}
              disabled={busy}
              onChange={(value) => setDraft({ ...draft, ...value })}
              contentClassName="min-h-44"
            />
          ) : (
            <Textarea
              aria-label={label}
              value={draft.content}
              disabled={busy}
              className="min-h-36 resize-y"
              onChange={(event) =>
                setDraft({ ...draft, content: event.target.value })
              }
            />
          )}
        </RebuttalLiveEditor>
        {conflict ? (
          <div role="alert" className="rb-notice">
            <p>{t("paper.regions.conflict")}</p>
            <strong>{t(`${key}.current`)}</strong>
            {metadata && (
              <p>
                {review?.reviewer_label} · {review?.title}
              </p>
            )}
            <pre>{current ?? t("paper.regions.sourceUnavailable")}</pre>
          </div>
        ) : (
          error && <p role="alert">{t("paper.regions.actionFailed")}</p>
        )}
        {draft.content !== draft.original && (
          <details>
            <summary>{t("paper.regions.reviewEdit")}</summary>
            <PaperRegionDiff
              original={draft.original}
              replacement={draft.content}
            />
          </details>
        )}
        <div className="rb-actions">
          <button
            className="rb-action"
            type="button"
            data-rebuttal-action="cancel"
            disabled={busy}
            onClick={() => {
              setDraft(null)
              setError(null)
            }}
          >
            {t("common.cancel")}
          </button>
          <button
            className="rb-action rb-primary"
            type="button"
            data-rebuttal-action="save"
            disabled={
              !canEdit ||
              busy ||
              conflict ||
              !changed ||
              (!field && !draft.content.trim()) ||
              (metadata && !draft.label.trim())
            }
            onClick={() => void save()}
          >
            <Check aria-hidden="true" />
            {t(`${key}.save`)}
          </button>
        </div>
      </div>
    ),
  }
}

/** Retrieve only versions of this review through the authenticated workspace endpoint. */
export function RebuttalArchive({
  workspaceId,
  reviewId,
  version,
}: {
  workspaceId: string
  reviewId: string
  version: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const { regions } = usePaperServices()
  const query = useQuery({
    queryKey: ["rebuttal-review-source", workspaceId, reviewId, version],
    queryFn: () => regions.getReviewSource({ workspaceId, reviewId, version }),
    enabled: open,
    staleTime: Infinity,
    retry: false,
  })
  return (
    <div>
      <button
        type="button"
        className="rb-action rb-outline"
        data-rebuttal-archive={version}
        aria-expanded={open}
        title={version}
        onClick={() => setOpen(!open)}
      >
        {t(`${key}.archived`, { version: version.slice(0, 10) })}
      </button>
      {open &&
        (query.isError ? (
          <p role="alert">
            {t("paper.regions.sourceUnavailable")}
            <button
              type="button"
              className="rb-action"
              onClick={() => void query.refetch()}
            >
              {t("paper.regions.retry")}
            </button>
          </p>
        ) : query.isLoading ? (
          <p role="status">{t("paper.regions.loading")}</p>
        ) : (
          <pre>{query.data}</pre>
        ))}
    </div>
  )
}

/** Keep manuscript fields editable without exposing the proposal agent request form. */
export function RebuttalManualField({
  workspace,
  region,
}: {
  workspace: PaperWorkspaceDetail
  region: PaperRegion
}) {
  const context = usePaperRegionWorkbench()
  const edit = useRebuttalEditor({
    workspace,
    id: `field:${region.id}`,
    region,
    current: region.content,
  })
  return (
    <article data-region-id={region.id} data-testid="paper-region-editor">
      <div className="rb-actions">
        <h4 className="rb-push">{region.title}</h4>
        <RebuttalCopy content={region.content} />
        {edit.trigger}
      </div>
      {edit.panel ?? <RebuttalMarkdown content={region.content} compact />}
      <PaperRegionEvidence region={region} onOpenFile={context?.onOpenFile} />
    </article>
  )
}

export type ReviewTemplate = {
  draft: PaperReviewDraft
  restoreLabel: string
  hint: string
  valid: (draft: PaperReviewDraft) => boolean
}

export function RebuttalAddReport({
  workspace,
  template,
  disabledReason,
}: {
  workspace: PaperWorkspaceDetail
  template?: ReviewTemplate
  disabledReason?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!saving) setOpen(value)
      }}
    >
      <DialogTrigger asChild>
        <button
          type="button"
          data-testid="rebuttal-add-review"
          disabled={!workspace.active_source_version_id || !!disabledReason}
          title={disabledReason}
          className="rb-action rb-outline rb-add"
        >
          <Plus aria-hidden="true" />
          {t("paper.reviewIO.add")}
        </button>
      </DialogTrigger>
      {open && (
        <ReviewForm
          template={template}
          workspace={workspace}
          saving={saving}
          setSaving={setSaving}
          close={() => setOpen(false)}
        />
      )}
    </Dialog>
  )
}

/** Pin the draft and the confirmation to the source the author saw on opening. */
function ReviewForm({
  template,
  workspace,
  saving,
  setSaving,
  close,
}: {
  workspace: PaperWorkspaceDetail
  template?: ReviewTemplate
  saving: boolean
  setSaving: (value: boolean) => void
  close: () => void
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const context = usePaperRegionWorkbench()
  const [basis] = useState(workspace)
  const { papers } = usePaperServices()
  const [saved, setDraft] = useDraft<PaperReviewDraft>(basis, "add-review")
  const draft = saved ?? template?.draft
  const invalid = !!(draft && template && !template.valid(draft))
  const create = useAttachReviewerFeedback(basis.id)
  const dialog = useRef<HTMLDivElement>(null)
  const lock = useRef(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [conflicted, setConflicted] = useState(false)
  const { source, version } = rebuttalMaterials(basis)
  const stale = conflicted || version !== rebuttalMaterials(workspace).version
  const disabled =
    invalid || saving || stale || !draft?.label.trim() || !draft.content.trim()

  const conflict = () => {
    setConflicted(true)
    void client.invalidateQueries({
      queryKey: paperWorkspaceKeys.detail(basis.id),
    })
  }
  const save = async () => {
    const sourceVersionId = basis.active_source_version_id
    if (!sourceVersionId || !draft || disabled || lock.current) return
    lock.current = true
    setSaving(true)
    setSaveFailed(false)
    try {
      // Versioned workspaces can change in another tab between opening and confirming.
      if (basis.source_versions) {
        const fresh = await papers.getWorkspace({
          workspaceId: basis.id,
        })
        if (!dialog.current?.isConnected) return
        if (!source || rebuttalMaterials(fresh).version !== version)
          return conflict()
      }
      await create.mutateAsync({
        sourceVersionId,
        body: {
          reviewer_label: draft.label.trim(),
          title: draft.title.trim() || null,
          content: draft.content,
          source_system: "manual",
        },
      })
      setDraft(null)
      close()
      void context?.actions.refresh()
      toast.success(t("paper.rebuttal.reviewAdded"))
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) conflict()
      else setSaveFailed(true)
    } finally {
      lock.current = false
      setSaving(false)
    }
  }
  return (
    <DialogContent
      contentRef={dialog}
      data-testid="rebuttal-review-form"
      showCloseButton={!saving}
      className="max-h-[92dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-4xl"
    >
      <DialogHeader>
        <DialogTitle>{t("paper.rebuttal.addReviewTitle")}</DialogTitle>
        <DialogDescription>
          {t("paper.rebuttal.addReviewDescription")}
        </DialogDescription>
      </DialogHeader>
      {template && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground text-sm">
          <span className={invalid ? "text-destructive" : undefined}>
            {template.hint}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={saving}
            data-testid="rebuttal-insert-review"
            onClick={() => setDraft(template.draft)}
          >
            {template.restoreLabel}
          </Button>
        </div>
      )}
      <RebuttalLiveEditor content={draft?.content ?? ""}>
        <PaperReviewFields
          value={draft ?? { label: "", title: "", content: "" }}
          onChange={(next) => {
            setSaveFailed(false)
            setDraft(next)
          }}
          disabled={saving}
          contentClassName="min-h-48"
        />
      </RebuttalLiveEditor>
      {(stale || saveFailed) && (
        <p role="alert" className="text-sm text-destructive">
          {stale
            ? t("paper.reviewIO.changed")
            : t("paper.rebuttal.reviewAddFailed")}
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" disabled={saving} onClick={close}>
          {t("common.cancel")}
        </Button>
        <Button
          data-testid="rebuttal-save-review"
          disabled={disabled}
          onClick={() => void save()}
        >
          {saving
            ? t("paper.flowFiles.saving")
            : t("paper.rebuttal.saveReview")}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

export function RebuttalDeleteReport({
  workspaceId,
  review,
}: {
  workspaceId: string
  review: PaperReviewResponse
}) {
  const { t } = useTranslation()
  const context = usePaperRegionWorkbench()
  const remove = useDeleteReviewerFeedback(workspaceId)
  const [open, setOpen] = useState(false)
  const { local } = usePaperServices()
  if (local) return null
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <button type="button" className="rb-action rb-danger">
          <Trash2 aria-hidden="true" />
          {t("paper.rebuttal.deleteReviewConfirm")}
        </button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("paper.rebuttal.deleteReviewTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("paper.rebuttal.deleteReviewDescription", {
              reviewer: review.reviewer_label,
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>
            {t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={remove.isPending}
            onClick={async (event) => {
              event.preventDefault()
              try {
                await remove.mutateAsync(review.id)
                setOpen(false)
                void context?.actions.refresh()
                toast.success(t("paper.rebuttal.reviewDeleted"))
              } catch {
                toast.error(t("paper.rebuttal.reviewDeleteFailed"))
              }
            }}
          >
            {t("paper.rebuttal.deleteReviewConfirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
