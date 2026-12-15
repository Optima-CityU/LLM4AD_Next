import { History, LoaderCircle, RotateCcw } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { ApiError, type PaperRegenerationResult } from "@/client"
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
import { usePaperServices } from "@/hooks/paperServices"
import type { RebuttalTree } from "@/lib/rebuttalTree"
import { usePaperRegionWorkbench } from "./PaperRegionWorkbench"
import type { useRebuttalStance } from "./RebuttalStance"
import type { RebuttalWorkbenchProps } from "./RebuttalWorkbench"

type Props = {
  tree: RebuttalTree
  actions: RebuttalWorkbenchProps
  stance: ReturnType<typeof useRebuttalStance>
}

const key = "paper.regeneration."

/** Preview by stable report ID. Only an explicit confirmation may mutate and dispatch. */
export function RebuttalRegeneration({ tree, actions, stance }: Props) {
  const { t } = useTranslation()
  const { regions } = usePaperServices()
  const context = usePaperRegionWorkbench()
  const { workspace, assistantBusy } = actions
  const source = workspace.active_source_version_id
  const reports = tree.reports.filter((r) => r.review)
  const [selection, setSelection] = useState<{ scope: string } | null>(null)
  const scope = selection?.scope ?? null
  const [preview, setPreview] = useState<PaperRegenerationResult>()
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  const locked = useRef(false)
  const live = useRef<RebuttalWorkbenchProps | null>(null)
  useLayoutEffect(() => {
    live.current = actions
    return () => {
      live.current = null
    }
  }, [actions])

  const select = (next: string | null) => {
    if (locked.current) return
    setPreview(undefined)
    setError("")
    setSelection(next === null ? null : { scope: next })
  }
  useEffect(() => {
    if (!source || !selection) return
    let current = true
    const request = regions.regenerateRebuttal({
      workspaceId: workspace.id,
      requestBody: {
        source_version_id: source,
        review_id: selection.scope || null,
        base_revision: null,
      },
    })
    request
      .then((plan) => {
        if (current) setPreview(plan)
      })
      .catch((e) => {
        if (current)
          setError(
            e instanceof ApiError && e.status === 409 ? "changed" : "failed",
          )
      })
    return () => {
      current = false
      if ("cancel" in request && typeof request.cancel === "function")
        request.cancel()
    }
  }, [workspace.id, source, selection, regions])

  const checkScope = (plan: PaperRegenerationResult) =>
    scope
      ? plan.review_ids.length === 1 && plan.review_ids[0] === scope
      : plan.review_ids.length === reports.length &&
        reports.every((r) => plan.review_ids.includes(r.id))
  const issue = error || (preview && !checkScope(preview) ? "changed" : "")
  const confirm = async () => {
    if (
      !source ||
      scope === null ||
      !preview?.has_work ||
      issue ||
      locked.current ||
      assistantBusy
    )
      return
    if (actions.canRegenerate && !actions.canRegenerate()) return
    locked.current = true
    setPending(true)
    try {
      const receipt = await regions.regenerateRebuttal({
        workspaceId: workspace.id,
        requestBody: {
          source_version_id: source,
          review_id: scope || null,
          base_revision: preview.revision,
        },
      })
      if (
        !receipt.checkpoint_id ||
        receipt.revision !== preview.revision ||
        !checkScope(receipt)
      ) {
        setError("changed")
        return
      }
      // The history transaction is complete. Never replay it on a chat failure.
      setSelection(null)
      const prompt = stance.prompt(
        t(key + "prompt", { ids: receipt.review_ids.join(", ") }),
        true,
      )
      if (
        !live.current ||
        live.current.workspace.active_source_version_id !== source ||
        live.current.assistantBusy ||
        !live.current.onAsk(prompt)
      ) {
        toast.info(t(key + "resume"))
      }
    } catch (e) {
      if (live.current)
        setError(
          e instanceof ApiError && e.status === 409 ? "changed" : "uncertain",
        )
    } finally {
      locked.current = false
      setPending(false)
      void context?.actions.refresh()
    }
  }
  if (scope === null && (!source || !reports.length)) return null
  return (
    <Dialog
      open={scope !== null}
      onOpenChange={(open) => select(open ? "" : null)}
    >
      <DialogTrigger asChild>
        <button
          type="button"
          className="rf-icon rf-regenerate"
          data-testid="rebuttal-regenerate"
          aria-label={t(key + "title")}
          title={actions.readOnlyHint ?? t(key + "title")}
          disabled={
            !!actions.readOnlyHint || assistantBusy || !context?.query.data
          }
        >
          <RotateCcw aria-hidden="true" />
          <span>{t(key + "short")}</span>
        </button>
      </DialogTrigger>
      <DialogContent
        className="rf-redraft max-h-[90dvh] overflow-y-auto sm:max-w-md"
        showCloseButton={!pending}
      >
        <DialogHeader>
          <DialogTitle>{t(key + "title")}</DialogTitle>
          <DialogDescription>{t(key + "keep")}</DialogDescription>
        </DialogHeader>
        <label className="grid min-w-0 gap-2 text-sm font-medium">
          {t(key + "scope")}
          <select
            className="h-10 w-full min-w-0 rounded-md border bg-background px-2 font-normal"
            data-testid="regenerate-scope"
            value={scope ?? ""}
            disabled={pending}
            onChange={(e) => select(e.target.value)}
          >
            <option value="">
              {t(key + "all", { count: reports.length })}
            </option>
            {reports.map((r, index) => (
              <option key={r.id} value={r.id}>
                {[
                  `R${index + 1}`,
                  r.label,
                  r.title || r.region?.content.slice(0, 56),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="min-w-0" disabled={pending}>
          {stance.control}
        </fieldset>
        <div
          className="rounded-lg border bg-muted/40 p-3 text-sm leading-relaxed"
          aria-live="polite"
        >
          {issue ? (
            <div className="grid justify-items-start gap-2" role="alert">
              {t(key + issue)}
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={() => {
                  select(scope)
                }}
              >
                {t(key + "reload")}
              </Button>
            </div>
          ) : !preview ? (
            <span className="flex items-center gap-2">
              <LoaderCircle className="size-4 animate-spin" />
              {t(key + "loading")}
            </span>
          ) : !preview.has_work ? (
            t(key + "empty")
          ) : (
            <>
              <dl className="mb-3 grid grid-cols-3 gap-1 border-b pb-3 text-center">
                {[
                  ["questions", preview.concern_count],
                  ["replies", preview.reply_count],
                  ["summaries", preview.summary_count],
                ].map(([name, count]) => (
                  <div key={name} className="flex flex-col-reverse">
                    <dt className="text-xs text-muted-foreground">
                      {t(key + name)}
                    </dt>
                    <dd className="text-lg font-semibold tabular-nums">
                      {count}
                    </dd>
                  </div>
                ))}
              </dl>
              <p>{t(key + "replace")}</p>
              {preview.shared_changed && <p>{t(key + "shared")}</p>}
              {(preview.clears_full || preview.clears_chair) && (
                <p>
                  {t(key + "dependent", {
                    items: [
                      preview.clears_full && t(key + "full"),
                      preview.clears_chair && t(key + "chair"),
                    ]
                      .filter(Boolean)
                      .join(" / "),
                  })}
                </p>
              )}
              {!!scope && <p>{t(key + "independent")}</p>}
            </>
          )}
        </div>
        <p className="flex items-start gap-2 text-sm text-muted-foreground">
          <History className="mt-0.5 size-4 shrink-0" />
          {t(key + "history")}
        </p>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => select(null)}
          >
            {t(key + "cancel")}
          </Button>
          <Button
            type="button"
            data-testid="regenerate-confirm"
            onClick={confirm}
            disabled={pending || assistantBusy || !!issue || !preview?.has_work}
          >
            {pending && <LoaderCircle className="animate-spin" />}
            {t(key + (pending ? "working" : "confirm"))}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
