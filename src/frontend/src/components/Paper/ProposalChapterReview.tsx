import {
  ArrowRight,
  Check,
  ChevronDown,
  Loader2,
  Square,
  SquareCheck,
} from "lucide-react"
import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import type { ProposalChapter } from "@/lib/proposalDocument"
import "./ProposalFinalization.css"

const key = "paper.finalization"

export type ChapterReviewProps = {
  chapters: readonly ProposalChapter[]
  reviewStatus: Readonly<Record<string, boolean>>
  onReviewChapter?: (path: string, reviewed: boolean) => Promise<void>
  reviewPending?: boolean
}

type ReviewAction = Pick<
  ChapterReviewProps,
  "onReviewChapter" | "reviewPending"
>

/** Acknowledgements stay bound to the saved file, including in the reader. */
function ReviewMark({
  chapter,
  marked,
  onReviewChapter,
  reviewPending,
  compact = false,
}: ReviewAction & {
  chapter: ProposalChapter
  marked?: boolean
  compact?: boolean
}) {
  const { t } = useTranslation()
  const submitting = useRef(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const label = t(
    saving
      ? `${key}.savingReview`
      : marked
        ? `${key}.reviewed`
        : `${key}.markReviewed`,
  )
  const Icon = saving
    ? Loader2
    : marked
      ? compact
        ? SquareCheck
        : Check
      : Square
  const toggle = async () => {
    if (submitting.current || !onReviewChapter || marked == null) return
    submitting.current = true
    setSaving(true)
    setFailed(false)
    try {
      await onReviewChapter(chapter.path, !marked)
    } catch {
      setFailed(true)
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }
  return (
    <>
      <Button
        type="button"
        variant={compact || marked ? "ghost" : "outline"}
        size="sm"
        className={
          compact ? "proposal-review-mark" : "h-auto min-h-8 whitespace-normal"
        }
        aria-pressed={Boolean(marked)}
        aria-busy={saving}
        aria-description={chapter.title}
        title={t(marked ? `${key}.undoReview` : `${key}.markReviewed`)}
        disabled={
          !chapter.has_content ||
          marked == null ||
          !onReviewChapter ||
          reviewPending ||
          saving
        }
        onClick={() => void toggle()}
      >
        <Icon
          className={saving ? "size-4 motion-safe:animate-spin" : "size-4"}
          aria-hidden="true"
        />
        <span className={compact ? "sr-only" : undefined}>{label}</span>
      </Button>
      {failed && (
        <span role="alert" className="basis-full text-xs text-destructive">
          {t(`${key}.reviewFailed`)}
        </span>
      )}
    </>
  )
}

/** Present the same ordered, explicit review controls in the rail and review dialog. */
export function ProposalChapterChecklist({
  chapters,
  reviewStatus,
  onOpenChapter,
  collapsible = false,
  ...action
}: ChapterReviewProps & {
  onOpenChapter: (path: string) => void
  collapsible?: boolean
}) {
  const { t } = useTranslation()
  const listId = useId()
  const [override, setOverride] = useState<boolean>()
  const [onlyPending, setOnlyPending] = useState(false)
  const total = chapters.length
  const reviewed = chapters.filter((c) => reviewStatus[c.path]).length
  const complete = total > 0 && reviewed === total
  const open = !collapsible || (override ?? !complete)
  const filterable = total > 3 && reviewed > 0 && !complete
  const status = t(`${key}.reviewCount`, { reviewed, total })
  const heading = (
    <>
      <span className="proposal-proof-heading">
        {collapsible && (
          <span className="proposal-proof-number" aria-hidden="true">
            1
          </span>
        )}
        {t(`${key}.reviewTitle`)}
      </span>
      <span className="proposal-review-meter" aria-hidden="true">
        {chapters.map((c) => (
          <i key={c.path} data-reviewed={Boolean(reviewStatus[c.path])} />
        ))}
      </span>
      <span className="proposal-review-count" aria-live="polite">
        {status}
      </span>
      {collapsible && (
        <ChevronDown
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
      )}
    </>
  )
  return (
    <section
      className="proposal-checklist"
      data-finalization-step="review"
      data-complete={complete}
    >
      <h3
        aria-label={collapsible ? `1. ${t(`${key}.reviewTitle`)}` : undefined}
      >
        {collapsible ? (
          <button
            className="proposal-checklist-summary"
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOverride(!open)}
          >
            {heading}
          </button>
        ) : (
          <div className="proposal-checklist-summary">{heading}</div>
        )}
      </h3>
      <div id={listId} hidden={!open}>
        <div className="proposal-checklist-options">
          <p>{t(`${key}.reviewHint`)}</p>
          {filterable && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={onlyPending}
              onClick={() => setOnlyPending(!onlyPending)}
            >
              {t(onlyPending ? `${key}.showAll` : `${key}.pendingOnly`)}
            </Button>
          )}
        </div>
        <ol className="proposal-checklist-grid">
          {chapters.map((chapter, index) => {
            const marked = reviewStatus[chapter.path]
            if (filterable && onlyPending && marked) return null
            return (
              <li
                key={chapter.path}
                data-finalization-chapter={chapter.path}
                data-chapter-reviewed={Boolean(marked)}
              >
                <button
                  className="proposal-checklist-file"
                  type="button"
                  title={chapter.path}
                  onClick={() => onOpenChapter(chapter.path)}
                >
                  <span aria-hidden="true">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <span>
                    {chapter.title}
                    {!chapter.has_content && (
                      <small className="block text-muted-foreground">
                        {t("paper.proposalGuidance.review.notDrafted")}
                      </small>
                    )}
                  </span>
                </button>
                <ReviewMark
                  {...action}
                  compact
                  chapter={chapter}
                  marked={marked}
                  onReviewChapter={
                    action.onReviewChapter &&
                    (async (path, value) => {
                      if (collapsible) setOverride(true)
                      await action.onReviewChapter?.(path, value)
                    })
                  }
                />
              </li>
            )
          })}
        </ol>
      </div>
    </section>
  )
}

/** Navigation is independent from approval and follows the stored chapter order. */
export function ProposalReaderReview({
  path,
  chapters,
  reviewStatus,
  onOpenFile,
  ...action
}: ChapterReviewProps & { path: string; onOpenFile: (path: string) => void }) {
  const { t } = useTranslation()
  const index = chapters.findIndex((c) => c.path === path)
  if (index < 0) return null
  const current = chapters[index]
  const next = [...chapters.slice(index + 1), ...chapters.slice(0, index)].find(
    (item) => item.has_content && reviewStatus[item.path] === false,
  )
  return (
    <footer
      className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t pt-2"
      data-testid="proposal-reader-review"
    >
      <span className="mr-auto min-w-0 text-sm font-medium wrap-anywhere">
        {t(`${key}.reviewCount`, {
          reviewed: chapters.filter((item) => reviewStatus[item.path]).length,
          total: chapters.length,
        })}
      </span>
      <ReviewMark {...action} chapter={current} marked={reviewStatus[path]} />
      {next && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          title={next.title}
          disabled={action.reviewPending}
          onClick={() => onOpenFile(next.path)}
        >
          {t(`${key}.nextPending`)}
          <ArrowRight aria-hidden="true" />
        </Button>
      )}
    </footer>
  )
}
