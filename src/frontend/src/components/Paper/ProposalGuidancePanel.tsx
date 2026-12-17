import {
  ArrowRight,
  BookOpenCheck,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Compass,
  FileCheck2,
  FilePenLine,
  FileText,
  FlaskConical,
  Focus,
  Loader2,
  MessageCircle,
  NotebookText,
  Settings2,
} from "lucide-react"
import { useId, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import type { ProposalGuidance } from "@/lib/proposalGuidance"
import { cn } from "@/lib/utils"

import "./ProposalGuidancePanel.css"

const key = "paper.proposalGuidance"
const milestones = [
  { step: "direction", Icon: Focus },
  { step: "evidence", Icon: BookOpenCheck },
  { step: "plan", Icon: FlaskConical },
  { step: "draft", Icon: FilePenLine },
  { step: "review", Icon: FileCheck2 },
] as const

/** Keep the overall route visible independently of the current stage's action card. */
export function ProposalRoadmap({ guidance }: { guidance: ProposalGuidance }) {
  const { t } = useTranslation()
  return (
    <div className="proposal-action-route">
      <div className="proposal-action-route-label">
        <span>{t(`${key}.routeLabel`)}</span>
        <span>{t(`${key}.routeHint`)}</span>
      </div>
      <ol
        aria-label={t(`${key}.roadmap`)}
        className="proposal-action-milestones"
      >
        {milestones.map(({ step, Icon: StageIcon }) => (
          <li
            key={step}
            data-completed={guidance.completedMilestones.includes(step)}
            title={
              guidance.completedMilestones.includes(step)
                ? t(`${key}.completedStage`, {
                    stage: t(`${key}.milestones.${step}`),
                  })
                : undefined
            }
            aria-current={
              guidance.currentPhase !== null && step === guidance.milestone
                ? "step"
                : undefined
            }
          >
            <span className="proposal-action-milestone-icon">
              {guidance.completedMilestones.includes(step) ? (
                <Check aria-hidden="true" />
              ) : (
                <StageIcon aria-hidden="true" />
              )}
            </span>
            <span>{t(`${key}.milestones.${step}`)}</span>
            {guidance.completedMilestones.includes(step) && (
              <span className="sr-only">{t(`${key}.completed`)}</span>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}

/** A focused action brief: where the author is, what needs attention, and one next action. */
export function ProposalGuidancePanel({
  guidance,
  modelReady,
  busy,
  hasDraft,
  onConfigure,
  onStart,
  onAsk,
  onOpenChapter,
  onReview,
}: {
  guidance: ProposalGuidance
  modelReady: boolean
  busy: boolean
  hasDraft: boolean
  onConfigure: () => void
  onStart: () => void
  onAsk: (prompt: string) => void
  onOpenChapter: (path: string) => void
  onReview: () => void
}) {
  const { t } = useTranslation()
  const { milestone, needsAuthor, primaryChapterPath } = guidance
  const waiting = needsAuthor
  const state = busy
    ? "working"
    : !modelReady
      ? "setup"
      : waiting
        ? "waiting"
        : "ready"
  const heading = busy
    ? "running"
    : !modelReady
      ? "model"
      : waiting
        ? "decision"
        : milestone
  const Icon = busy
    ? Loader2
    : !modelReady
      ? Settings2
      : waiting
        ? CircleHelp
        : Compass
  const chapterShortcut = !guidance.stage && primaryChapterPath
  const reviewAvailable = milestone === "review" && hasDraft && !waiting
  const primaryLabel = !modelReady
    ? "model"
    : waiting
      ? "clarify"
      : milestone === "new"
        ? "start"
        : reviewAvailable
          ? "review"
          : "continue"
  const PrimaryIcon = !modelReady
    ? Settings2
    : waiting
      ? MessageCircle
      : reviewAvailable
        ? FileCheck2
        : ArrowRight
  function act() {
    if (busy) return
    if (!modelReady) onConfigure()
    else if (waiting) onAsk(t(`${key}.prompts.clarify`))
    else if (milestone === "new") onStart()
    else if (reviewAvailable) onReview()
    else onAsk(t(`${key}.prompts.${milestone}`))
  }

  return (
    <section
      aria-label={t(`${key}.next`)}
      className="proposal-action-panel"
      data-testid="proposal-next-action"
      data-action-state={state}
    >
      <ProposalRoadmap guidance={guidance} />

      <div className="proposal-action-brief">
        <header className="proposal-action-eyebrow">
          <span className="proposal-action-label">
            <Icon
              aria-hidden="true"
              className={cn(busy && "animate-spin motion-reduce:animate-none")}
            />
            {t(`${key}.next`)}
          </span>
          <span className="proposal-action-state">
            {t(`${key}.state.${state}`)}
          </span>
        </header>
        <h2>{t(`${key}.nextSteps.${heading}.title`)}</h2>
        <p className="proposal-action-description">
          {t(`${key}.nextSteps.${heading}.description`)}
        </p>

        <ProposalDecision
          waiting={waiting}
          busy={busy}
          modelReady={modelReady}
          onAsk={onAsk}
        />

        {!busy && (
          <div className="proposal-action-primary">
            <Button
              type="button"
              size="sm"
              onClick={act}
              data-proposal-advance=""
              className="h-auto min-h-9 w-full justify-between gap-3 whitespace-normal px-3 py-2 text-left"
            >
              <span>
                {t(
                  primaryLabel === "continue" && milestone !== "review"
                    ? `${key}.advance.${milestone}`
                    : `${key}.actions.${primaryLabel}`,
                )}
              </span>
              <PrimaryIcon className="size-4 shrink-0" aria-hidden="true" />
            </Button>
            <p>
              {t(
                `${key}.${!modelReady ? "setupHint" : waiting || (!reviewAvailable && milestone !== "new") ? "sendHint" : "openHint"}`,
              )}
            </p>
          </div>
        )}

        {guidance.stage && (
          <StageWork
            key={milestone}
            milestone={milestone}
            work={guidance.stage}
            onOpenChapter={onOpenChapter}
          />
        )}

        {(chapterShortcut || (hasDraft && !reviewAvailable)) && (
          <footer className="proposal-action-secondary">
            {chapterShortcut && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onOpenChapter(chapterShortcut)}
                className="h-auto min-h-8 justify-start gap-1.5 whitespace-normal px-0 text-xs text-muted-foreground hover:bg-transparent hover:text-primary"
              >
                <FilePenLine className="size-3.5 shrink-0" aria-hidden="true" />
                {t(`${key}.actions.chapter`)}
              </Button>
            )}
            {hasDraft && !reviewAvailable && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={onReview}
                data-proposal-review=""
                className="h-auto min-h-8 justify-start gap-1.5 whitespace-normal px-0 text-xs text-muted-foreground hover:bg-transparent hover:text-primary"
              >
                <FileCheck2 className="size-3.5 shrink-0" aria-hidden="true" />
                {t(`${key}.actions.review`)}
              </Button>
            )}
          </footer>
        )}
      </div>
    </section>
  )
}

/** Keep actionable choices visible even when the saved review has no prose. */
export function ProposalDecision({
  waiting,
  busy,
  modelReady,
  onAsk,
}: {
  waiting: ProposalGuidance["needsAuthor"]
  busy: boolean
  modelReady: boolean
  onAsk: (prompt: string) => void
}) {
  const { t } = useTranslation()
  const question = waiting?.questions[0] ?? waiting?.summary
  const secondaryQuestions = waiting?.questions.slice(1) ?? []
  const showDetails = Boolean(
    waiting &&
      ((waiting.summary && waiting.summary !== question) ||
        secondaryQuestions.length ||
        waiting.options.length),
  )

  if (!waiting || (!question && !showDetails)) return null
  return (
    <div className="proposal-action-question">
      <span className="proposal-action-question-label">
        {t(`${key}.decisionLabel`)}
      </span>
      {question && <p>{question}</p>}
      {showDetails && (
        <div className="proposal-action-context">
          {question && (
            <p className="proposal-action-context-label">
              {t(`${key}.pending`)}
            </p>
          )}
          <div className="proposal-action-context-body">
            {waiting.summary && waiting.summary !== question && (
              <p>{waiting.summary}</p>
            )}
            {secondaryQuestions.length > 0 && (
              <ul>
                {secondaryQuestions.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
            {waiting.options.length > 0 && (
              <div className="proposal-action-options" data-proposal-options="">
                {waiting.options.map((option, index) => (
                  <Button
                    key={option}
                    data-proposal-option={index}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || !modelReady}
                    className="h-auto min-h-9 justify-between gap-2 whitespace-normal text-left"
                    onClick={() =>
                      onAsk(t(`${key}.prompts.choose`, { option }))
                    }
                  >
                    <span>{option}</span>
                    <ArrowRight
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                  </Button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** Keep author evidence and chapter availability separate from formal review. */
function StageWork({
  milestone,
  work,
  onOpenChapter,
}: {
  milestone: ProposalGuidance["milestone"]
  work: NonNullable<ProposalGuidance["stage"]>
  onOpenChapter: (path: string) => void
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const [showAllNotes, setShowAllNotes] = useState(false)
  const id = useId()
  const { chapters, topic, summary, evidence } = work
  const saved = chapters.filter((chapter) => chapter.has_content)
  const visible = expanded ? chapters : chapters.slice(0, 4)
  const moreNotes = (summary?.length ?? 0) > 140 || evidence.length > 2
  const showTopic = milestone === "direction" && topic
  return (
    <div className="proposal-stage-work" data-milestone={milestone}>
      {showTopic && (
        <p className="proposal-stage-topic">
          <Focus aria-hidden="true" />
          {topic}
        </p>
      )}
      {summary && summary !== showTopic && (
        <p className="proposal-stage-update">
          <span>{t(`${key}.work.last`)}</span>
          {!showAllNotes && summary.length > 140
            ? `${summary.slice(0, 140)}…`
            : summary}
        </p>
      )}
      {evidence.length > 0 && (
        <div className="proposal-stage-evidence">
          <span>
            <NotebookText aria-hidden="true" />
            {t(`${key}.work.evidenceSources`)}
          </span>
          <ul>
            {(showAllNotes ? evidence : evidence.slice(0, 2)).map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      )}
      {moreNotes && (
        <button
          type="button"
          className="proposal-stage-more"
          aria-expanded={showAllNotes}
          onClick={() => setShowAllNotes((value) => !value)}
        >
          {t(`${key}.work.${showAllNotes ? "lessNotes" : "moreNotes"}`)}
          <ChevronDown aria-hidden="true" />
        </button>
      )}
      {chapters.length > 0 && (
        <>
          <div className="proposal-stage-count">
            <span>{t(`${key}.work.${milestone}`)}</span>
            <span>
              {t(`${key}.work.count`, {
                count: saved.length,
                total: chapters.length,
              })}
            </span>
          </div>
          <ul id={id} className="proposal-stage-chapters">
            {visible.map((chapter) => {
              const inner = (
                <>
                  <FileText aria-hidden="true" />
                  <span>{chapter.title || chapter.path}</span>
                  {chapter.has_content ? (
                    <ChevronRight aria-hidden="true" />
                  ) : (
                    <small>{t(`${key}.work.empty`)}</small>
                  )}
                </>
              )
              return (
                <li key={chapter.path}>
                  {chapter.has_content ? (
                    <button
                      type="button"
                      data-proposal-chapter={chapter.id}
                      onClick={() => onOpenChapter(chapter.path)}
                    >
                      {inner}
                    </button>
                  ) : (
                    <div>{inner}</div>
                  )}
                </li>
              )
            })}
          </ul>
          {chapters.length > 4 && (
            <button
              type="button"
              aria-controls={id}
              data-proposal-expand=""
              aria-expanded={expanded}
              className="proposal-stage-more"
              onClick={() => setExpanded((value) => !value)}
            >
              {t(`${key}.work.${expanded ? "less" : "more"}`, {
                count: chapters.length - 4,
              })}
              <ChevronDown aria-hidden="true" />
            </button>
          )}
        </>
      )}
    </div>
  )
}
