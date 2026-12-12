import { Loader2, MessageSquare } from "lucide-react"
import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import type { PaperAnnotationBatch } from "@/client"
import PaperRegionDiff from "@/components/Paper/PaperRegionDiff"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { PaperRegionError } from "@/hooks/usePaperRegions"
import type { ProposalAnnotations } from "@/hooks/useProposalAnnotations"

type Props = {
  annotations: ProposalAnnotations
  disabled: boolean
  onApplied: () => void
  onFollowUp: (batch: PaperAnnotationBatch) => void
  onViewConversation: () => void
}

function AnnotationBatch({
  batch,
  annotations,
  disabled,
  onApplied,
  onFollowUp,
  onViewConversation,
}: Props & { batch: PaperAnnotationBatch }) {
  const { t } = useTranslation()
  const inputId = useId()
  const [selected, setSelected] = useState(
    () => new Set(batch.items.map((item) => item.id)),
  )
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submitting = useRef(false)
  const candidate = batch.state === "candidate"
  const active = ["queued", "dispatched", "processing"].includes(batch.state)
  const terminal = ["applied", "rejected"].includes(batch.state)
  const selectedItems = batch.items.filter((item) => selected.has(item.id))
  const current = selectedItems.every((item) => {
    const region = annotations.regions.find(
      (value) => value.id === item.region_id,
    )
    return (
      region?.kind === "proposal_section" &&
      region.title === item.title &&
      region.revision === item.base_revision &&
      (item.selection
        ? region.content.slice(item.selection.start, item.selection.end) ===
          item.original_text
        : region.content === item.original_text)
    )
  })
  const decide = async (action: "apply" | "reject") => {
    if (
      submitting.current ||
      (action === "apply" &&
        (disabled || !candidate || !current || !selectedItems.length))
    )
      return
    submitting.current = true
    setPending(true)
    setError(null)
    try {
      const result = await annotations.decide(
        batch,
        action,
        selectedItems.map((item) => item.id),
      )
      if (result && action === "apply") onApplied()
    } catch (cause) {
      setError(
        cause instanceof PaperRegionError && cause.status === 409
          ? "paper.annotations.applyConflict"
          : "paper.annotations.applyFailed",
      )
    } finally {
      submitting.current = false
      setPending(false)
    }
  }
  const groups = new Map<string, typeof batch.items>()
  for (const item of batch.items) {
    groups.set(item.title, [...(groups.get(item.title) ?? []), item])
  }

  return (
    <article
      data-annotation-batch-id={batch.id}
      className="min-w-0 flex flex-col gap-3 border-t pt-4"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-sm font-medium">
          {t("paper.annotations.batchTitle")}
        </h4>
        <span className="text-xs text-muted-foreground">
          {t(`paper.regions.states.${batch.state}`)}
        </span>
      </header>
      {batch.instruction && (
        <p className="whitespace-pre-wrap break-words text-sm leading-6">
          {batch.instruction}
        </p>
      )}
      {batch.message && (
        <p className="whitespace-pre-wrap break-words text-sm leading-6 text-muted-foreground">
          {batch.message}
        </p>
      )}
      {active && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="flex items-center gap-2 text-sm">
            <Loader2
              className="size-4 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            {t("paper.chapterEditing.waiting")}
          </p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onViewConversation}
          >
            <MessageSquare data-icon="inline-start" />
            {t("paper.chapterEditing.viewConversation")}
          </Button>
        </div>
      )}
      {Array.from(groups, ([path, items]) => (
        <section key={path} className="min-w-0 flex flex-col gap-3">
          <h5 className="break-words text-sm font-medium" title={path}>
            {path.split("/").pop()}
          </h5>
          <ol className="flex min-w-0 list-none flex-col gap-3">
            {items.map((item) => {
              const number = batch.items.indexOf(item) + 1
              const checkboxId = `${inputId}-${item.id}`
              return (
                <li
                  key={item.id}
                  value={number}
                  data-annotation-candidate-id={item.id}
                  className="min-w-0 flex flex-col gap-2"
                >
                  <div className="flex items-start gap-2">
                    {candidate && (
                      <Checkbox
                        id={checkboxId}
                        checked={selected.has(item.id)}
                        disabled={pending}
                        aria-label={t("paper.annotations.includeSuggestion", {
                          number,
                        })}
                        onCheckedChange={(checked) => {
                          setSelected((value) => {
                            const next = new Set(value)
                            if (checked === true) next.add(item.id)
                            else next.delete(item.id)
                            return next
                          })
                        }}
                        className="mt-1"
                      />
                    )}
                    <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm leading-6">
                      <span className="mr-2 tabular-nums text-muted-foreground">
                        {number}.
                      </span>
                      {item.instruction}
                    </p>
                  </div>
                  {item.message && (
                    <p className="whitespace-pre-wrap break-words text-sm leading-6 text-muted-foreground">
                      {item.message}
                    </p>
                  )}
                  {item.replacement_text != null && (
                    <PaperRegionDiff
                      original={item.original_text}
                      replacement={item.replacement_text}
                    />
                  )}
                </li>
              )
            })}
          </ol>
        </section>
      ))}
      {candidate && !current && (
        <p className="text-sm leading-6 text-muted-foreground">
          {t("paper.annotations.applyConflict")}
        </p>
      )}
      {batch.state === "applied" && (
        <p className="text-sm text-muted-foreground">
          {t("paper.annotations.appliedItems", {
            count: batch.applied_annotation_ids?.length ?? 0,
          })}
        </p>
      )}
      {!terminal && (
        <div className="flex flex-wrap gap-2">
          {candidate && (
            <>
              <Button
                data-testid="proposal-annotation-apply"
                type="button"
                size="sm"
                disabled={
                  disabled || pending || !current || !selectedItems.length
                }
                onClick={() => void decide("apply")}
              >
                {t(
                  pending
                    ? "paper.annotations.applying"
                    : "paper.annotations.applySelected",
                )}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled || pending || !current}
                onClick={() => onFollowUp(batch)}
              >
                {t("paper.annotations.followUp")}
              </Button>
            </>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => void decide("reject")}
          >
            {t(
              candidate
                ? "paper.regions.rejectSuggestion"
                : "paper.regions.cancelRequest",
            )}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t(error)}
        </p>
      )}
    </article>
  )
}

/** Review immutable batch results without starting another execution loop. */
export default function ProposalAnnotationRequests(props: Props) {
  const { t } = useTranslation()
  const history = props.annotations.batches.filter((batch) =>
    ["applied", "rejected", "stale"].includes(batch.state),
  )
  const active = props.annotations.batches.filter(
    (batch) => !history.includes(batch),
  )
  if (!active.length && !history.length) return null
  return (
    <section className="min-w-0 flex flex-col gap-4">
      <h3 className="text-sm font-medium">
        {t("paper.annotations.batchesTitle")}
      </h3>
      {active.map((batch) => (
        <AnnotationBatch key={batch.id} {...props} batch={batch} />
      ))}
      {history.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm text-muted-foreground">
            {t("paper.annotations.historyTitle")}
          </summary>
          <div className="flex flex-col gap-4 pt-3">
            {history.map((batch) => (
              <AnnotationBatch key={batch.id} {...props} batch={batch} />
            ))}
          </div>
        </details>
      )}
    </section>
  )
}
