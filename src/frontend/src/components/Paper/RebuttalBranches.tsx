import {
  ArrowUpRight,
  BookOpen,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  CornerDownRight,
  MessageCircleQuestion,
  MessageSquarePlus,
  MessagesSquare,
  UserRound,
  UsersRound,
} from "lucide-react"
import { useId } from "react"
import { useTranslation } from "react-i18next"
import PaperRegionEvidence from "@/components/Paper/PaperRegionEvidence"
import {
  RebuttalArchive,
  RebuttalCopy,
  RebuttalDeleteReport,
  RebuttalManualField,
  useRebuttalEditor,
} from "@/components/Paper/RebuttalEditing"
import type { RebuttalWorkbenchProps } from "@/components/Paper/RebuttalWorkbench"
import { usePaperReviewContent } from "@/hooks/usePapers"
import { paperRegionEvidenceStatus } from "@/lib/paperRegions"
import { isRebuttalResponse } from "@/lib/rebuttalAnnotations"
import type {
  RebuttalQuestion,
  RebuttalReply,
  RebuttalReport,
  RebuttalStep,
} from "@/lib/rebuttalTree"
import { CitationCards, CitedReply } from "./RebuttalCitationCards"
import { useRebuttalCitations } from "./RebuttalCitationContext"
import { RebuttalMarkdown, RebuttalReader } from "./RebuttalMarkdown"

const key = "paper.rebuttalTree"

export type RebuttalReading = {
  step: RebuttalStep
  expanded: (id: string, initial?: boolean) => boolean
  toggle: (id: string, open: boolean) => void
  jump: (id: string, reportId?: string) => void
  unseen: Set<string>
}

type BranchProps = {
  actions: RebuttalWorkbenchProps
  reading: RebuttalReading
}

export function RebuttalProse({
  content,
  plain = false,
}: {
  content: string
  plain?: boolean
}) {
  return (
    <div className="rb-prose" dir="auto">
      <RebuttalMarkdown content={content} plain={plain} />
    </div>
  )
}

export function needsRebuttalCheck(reply: RebuttalReply) {
  return (
    reply.stale ||
    reply.evidence === "placeholder" ||
    reply.evidence === "needs_author" ||
    reply.unresolved.length > 0
  )
}

/** Only discuss the saved body of an individual reply. */
function replyDiscussionTarget(reply?: RebuttalReply) {
  if (!reply?.region || reply.shared || reply.key !== `entry:${reply.id}`)
    return
  const region = reply.region
  if (
    region.id === `rebuttal:${reply.id}:response` &&
    region.content === reply.response &&
    isRebuttalResponse(region)
  )
    return region
}

export function ReplyAnnotationButton({
  reply,
  onAnnotate,
}: Pick<RebuttalWorkbenchProps, "onAnnotate"> & { reply: RebuttalReply }) {
  const { t } = useTranslation()
  const target = replyDiscussionTarget(reply)
  if (!target) return null
  const label = t("paper.reviewIO.discuss")
  return (
    <button
      type="button"
      className="rb-action rb-tinted rb-annotate"
      data-rebuttal-action="annotate"
      aria-haspopup="dialog"
      aria-label={label}
      title={label}
      onClick={() => onAnnotate(target)}
    >
      <MessageSquarePlus aria-hidden="true" />
      <span>{label}</span>
    </button>
  )
}

export function ReplyText({
  reply,
  actions,
  inlineAnnotation = false,
}: Pick<BranchProps, "actions"> & {
  reply: RebuttalReply
  inlineAnnotation?: boolean
}) {
  const { t } = useTranslation()
  const { workspace, onOpenSource, onDiscuss, onAnnotate } = actions
  const target = replyDiscussionTarget(reply)
  const sources = useRebuttalCitations()
  const citations = sources?.index.byNode.get(reply.key) ?? []
  const edit = useRebuttalEditor({
    workspace,
    id: reply.key,
    region: reply.region,
    current: reply.response,
  })
  const refs = [
    ...new Set([
      ...reply.refs,
      ...reply.questions.flatMap((question) => question.refs),
    ]),
  ]
  const files = workspace.source_versions?.find(
    (source) => source.id === workspace.active_source_version_id,
  )?.manifest
  const unmatched =
    reply.unresolved.length > 0 || (!reply.shared && !reply.questions.length)
  const evidence = reply.region?.source_refs?.some(
    (ref) => paperRegionEvidenceStatus(ref) === "verified",
  )
    ? "paper.regions.evidence.verified"
    : reply.evidence === "needs_author" || reply.evidence === "placeholder"
      ? `paper.rebuttal.evidence.${reply.evidence}`
      : "paper.regions.evidence.unverified"
  return (
    <div
      className="rb-reply-body"
      data-editing={!!edit.panel}
      data-region-id={reply.region?.id}
    >
      {sources && !edit.panel && (
        <CitationCards
          variant="review"
          citations={citations}
          onOpen={sources.open}
        />
      )}
      {reply.questions
        .filter(
          (question) =>
            !citations.some(
              (c) =>
                c.source === "review" &&
                c.status === "located" &&
                c.quote.trim() === question.text.trim(),
            ),
        )
        .map((question) => (
          <p key={question.id} className="rb-question">
            <MessageCircleQuestion aria-label={t(`${key}.reviewText`)} />
            {question.text}
          </p>
        ))}
      {unmatched && (
        <p className="rb-caution">
          {t(`${key}.unlinkedIssue`)} {reply.unresolved.join(" · ")}
        </p>
      )}
      {edit.panel ??
        (sources && citations.length ? (
          <CitedReply
            content={reply.response}
            citations={citations}
            onOpen={sources.open}
          />
        ) : (
          <RebuttalReader content={reply.response} />
        ))}
      {sources && !edit.panel && (
        <CitationCards
          variant="paper"
          citations={citations}
          onOpen={sources.open}
        />
      )}
      <div className="rb-actions rb-point-tools">
        <div className="rb-evidence">
          {refs.map((ref) => {
            const path = ref.split("#")[0]
            if (
              citations.some(
                (c) =>
                  c.path &&
                  (c.path === path || c.path === path.replace(/^source\//, "")),
              )
            )
              return null
            return files?.includes(path) ? (
              <button
                key={ref}
                type="button"
                className="rb-action"
                onClick={() => onOpenSource(path)}
              >
                <BookOpen aria-hidden="true" />
                {ref}
              </button>
            ) : (
              <span key={ref}>
                <BookOpen aria-hidden="true" />
                {ref}
              </span>
            )
          })}
          {!refs.length && !citations.length && (
            <span>
              <BookOpen aria-hidden="true" />
              {t(evidence)}
            </span>
          )}
        </div>
        <RebuttalCopy content={reply.response} />
        {edit.trigger}
        {target && !edit.panel && (
          <>
            <button
              type="button"
              className="rb-action"
              data-rebuttal-action="discuss"
              aria-label={t(`${key}.discuss`)}
              title={t(`${key}.discuss`)}
              onClick={() => onDiscuss(target)}
            >
              <MessagesSquare aria-hidden="true" />
            </button>
            {inlineAnnotation && (
              <ReplyAnnotationButton reply={reply} onAnnotate={onAnnotate} />
            )}
          </>
        )}
      </div>
      {!citations.length &&
        reply.region &&
        (reply.region.review_id ||
          Boolean(reply.region.source_refs?.length)) && (
          <PaperRegionEvidence
            region={reply.region}
            onOpenFile={onOpenSource}
          />
        )}
      {reply.titleRegion && (
        <details>
          <summary>
            {t("paper.regions.edit")} · {reply.title}
          </summary>
          <RebuttalManualField
            workspace={workspace}
            region={reply.titleRegion}
          />
        </details>
      )}
    </div>
  )
}

export function RebuttalPoint({
  reply,
  actions,
  reading,
  number,
}: BranchProps & { reply: RebuttalReply; number?: string }) {
  const { t } = useTranslation()
  const contentId = useId()
  const open = reading.expanded(reply.key)
  const Icon = reply.shared ? UsersRound : CornerDownRight
  return (
    <section
      className="rb-node rb-reply"
      data-rebuttal-reply-id={reply.id || reply.key}
      data-testid={reply.shared ? "rebuttal-shared" : undefined}
      data-reading-node={reply.key}
    >
      <button
        type="button"
        className="rb-row"
        aria-expanded={open}
        aria-controls={contentId}
        data-rebuttal-reply={reply.id || reply.key}
        onClick={() => reading.toggle(reply.key, !open)}
      >
        <span className="rb-icon">
          <Icon aria-hidden="true" />
        </span>
        <span className="rb-node-title">
          <span className="rb-point-number">
            {reply.shared ? t(`${key}.shared`) : number}
          </span>{" "}
          {reply.title || reply.response.slice(0, 80)}
        </span>
        {reading.unseen.has(reply.key) && (
          <span className="rb-new">{t(`${key}.new`)}</span>
        )}
        {reply.stale ? (
          <span className="rb-caution" data-testid="rebuttal-stale-reply">
            <CircleAlert aria-hidden="true" />
            {t(`${key}.versionChanged`)}
          </span>
        ) : (
          needsRebuttalCheck(reply) && (
            <span className="rb-caution">
              {t(
                reply.evidence === "needs_author" ||
                  reply.evidence === "placeholder"
                  ? "paper.rebuttal.authorActionLabel"
                  : `${key}.check`,
              )}
            </span>
          )
        )}
        <ChevronRight className="rb-caret" aria-hidden="true" />
      </button>
      <div hidden={!open} id={contentId}>
        {open && <ReplyText actions={actions} reply={reply} inlineAnnotation />}
      </div>
    </section>
  )
}

function QuestionList({
  report,
  reading,
  actions,
}: BranchProps & { report: RebuttalReport }) {
  const { t } = useTranslation()
  const { questions, analysis } = report
  return (
    <div className="rb-breakdown">
      {questions.map((question) => {
        const replies = report.replies.filter((reply) =>
          reply.questions.includes(question),
        )
        return (
          <section
            key={question.id}
            data-rebuttal-issue={question.id}
            className="rb-issue"
          >
            <p>
              <strong>
                {question.label} · {question.id}
              </strong>{" "}
              {question.text}
            </p>
            {(question.type || question.severity) && (
              <p className="rb-meta">
                {question.type}{" "}
                {question.severity &&
                  t(`paper.rebuttal.severity.${question.severity}`, {
                    defaultValue: question.severity,
                  })}
              </p>
            )}
            {question.evidence && (
              <p>
                {t("paper.rebuttal.answerSource")} · {question.evidence}
              </p>
            )}
            {question.move && (
              <p>
                {t("paper.rebuttal.draftMove")} · {question.move}
              </p>
            )}
            {question.refs.length > 0 && <p>{question.refs.join(" · ")}</p>}
            {question.regions.length > 0 && (
              <details>
                <summary>
                  {t("paper.regions.edit")} · {question.id}
                </summary>
                {question.regions.map((region) => (
                  <RebuttalManualField
                    key={region.id}
                    workspace={actions.workspace}
                    region={region}
                  />
                ))}
              </details>
            )}
            {replies.map((reply) => (
              <button
                key={reply.key}
                type="button"
                className="rb-action"
                onClick={() => reading.jump(reply.key, report.id)}
              >
                <CornerDownRight aria-hidden="true" />
                {t(`${key}.seeReply`)} · {reply.title}
              </button>
            ))}
          </section>
        )
      })}
      {analysis.length > 0 && (
        <details>
          <summary>{t("paper.regions.reviewerContext")}</summary>
          {analysis.map((region) => (
            <RebuttalManualField
              key={region.id}
              workspace={actions.workspace}
              region={region}
            />
          ))}
        </details>
      )}
    </div>
  )
}

export function ReportText({
  report,
  reading,
  actions,
}: BranchProps & { report: RebuttalReport }) {
  const { t } = useTranslation()
  const { workspace } = actions
  const originalId = `original:${report.id}`
  const original = reading.expanded(originalId, reading.step === "reports")
  const active = report.review
  const body = usePaperReviewContent(
    active && !report.region && original ? active.id : null,
  )
  const current =
    report.region?.content ??
    (body.isSuccess && !body.isFetching && body.data.review_id === active?.id
      ? body.data.content
      : undefined)
  const edit = useRebuttalEditor({
    workspace,
    id: `review:${report.id}`,
    region: report.region,
    current,
    review: active,
    affected: [
      ...report.replies.map((reply) => reply.title),
      ...(report.shared.length ? [t(`${key}.shared`)] : []),
    ],
  })
  const archived =
    report.region?.source_refs?.filter(
      (ref) =>
        ref.review_id === report.id &&
        ref.version &&
        (ref.status === "archived" || ref.status === "historical"),
    ) ?? []
  const brief =
    report.summary ||
    report.questions
      .slice(0, 3)
      .map((q) => q.text)
      .join(" · ") ||
    current?.slice(0, 160) ||
    t(`${key}.received`)
  return (
    <section className="rb-review-card" data-region-id={report.region?.id}>
      <div className="rb-actions">
        <strong className="rb-push">
          {t(`${key}.${original ? "working" : "reportSummary"}`)}
        </strong>
        <button
          type="button"
          className="rb-action"
          aria-expanded={original}
          data-rebuttal-action="original"
          onClick={() => reading.toggle(originalId, !original)}
        >
          <ChevronRight className="rb-caret" aria-hidden="true" />
          {t(`${key}.${original ? "hideOriginal" : "original"}`)}
        </button>
        {edit.trigger}
      </div>
      {!original && !edit.panel && <p className="rb-brief">{brief}</p>}
      {edit.panel}
      {original && (
        <div className="rb-original">
          {current !== undefined && !edit.panel && (
            <RebuttalReader content={current} />
          )}
          {body.isLoading && <p role="status">{t("paper.regions.loading")}</p>}
          {body.isError && (
            <p role="alert">
              {t("paper.rebuttal.reviewLoadFailed")}
              <button
                type="button"
                className="rb-action"
                onClick={() => void body.refetch()}
              >
                {t("paper.regions.retry")}
              </button>
            </p>
          )}
          {report.original && report.original !== current && (
            <div>
              <strong>{t(`${key}.intake`)}</strong>
              <RebuttalReader content={report.original} />
            </div>
          )}
          {!active && !report.original && (
            <p>{t("paper.rebuttal.baselineOnlySourceDescription")}</p>
          )}
          {archived.map((ref) => (
            <RebuttalArchive
              key={ref.version}
              workspaceId={workspace.id}
              reviewId={report.id}
              version={ref.version!}
            />
          ))}
          <div className="rb-actions">
            {report.url && (
              <a
                href={report.url}
                className="rb-action"
                target="_blank"
                rel="noreferrer"
              >
                {t("paper.rebuttal.viewReviewSource")}
                <ArrowUpRight aria-hidden="true" />
              </a>
            )}
            {current && <RebuttalCopy content={current} />}
            {report.replies.length > 0 && (
              <RebuttalCopy
                label={`${report.label} · ${t("paper.rebuttal.copy")}`}
                content={report.replies
                  .map((reply) => reply.response)
                  .join("\n\n")}
              />
            )}
            {active && !edit.panel && (
              <RebuttalDeleteReport
                workspaceId={workspace.id}
                review={active}
              />
            )}
          </div>
        </div>
      )}
      {reading.step === "reports" || !report.questions.length ? (
        <QuestionList actions={actions} reading={reading} report={report} />
      ) : (
        <details>
          <summary>
            {t(`${key}.breakdown`)} · {report.questions.length}
          </summary>
          <QuestionList actions={actions} reading={reading} report={report} />
        </details>
      )}
    </section>
  )
}

export function PendingQuestion({
  question,
}: {
  question: RebuttalQuestion
  report?: RebuttalReport
  actions?: RebuttalWorkbenchProps
}) {
  const { t } = useTranslation()
  const sources = useRebuttalCitations()
  const citations = sources?.index.byNode.get("pending:" + question.id) ?? []
  return (
    <div className="rf-pending-sources">
      <div
        className="rb-pending"
        data-rebuttal-pending={question.id}
        data-reading-node={`question:${question.id}`}
      >
        <CircleDashed aria-hidden="true" />
        <span>
          {t(`${key}.pending`)} · {question.text}
        </span>
      </div>
      {sources && <CitationCards citations={citations} onOpen={sources.open} />}
    </div>
  )
}

/** Keep question order stable when a pending item is replaced by one or more saved replies. */
export function RebuttalBranch({
  actions,
  reading,
  report,
  number,
}: BranchProps & { report: RebuttalReport; number: number }) {
  const { t } = useTranslation()
  const contentId = useId()
  const id = `report:${report.id}`
  const open = reading.expanded(id, reading.step === "reports")
  const fresh =
    reading.unseen.has(id) ||
    report.replies.some((reply) => reading.unseen.has(reply.key))
  const rows = report.questions.flatMap((question) => {
    const points = report.replies.filter(
      (reply) => reply.questions[0] === question,
    )
    return [
      ...points,
      ...(report.pending.includes(question) || report.shared.includes(question)
        ? [question]
        : []),
    ]
  })
  rows.push(...report.replies.filter((reply) => !reply.questions.length))
  return (
    <section
      className="rb-node rb-report"
      data-rebuttal-report-id={report.id}
      data-reading-node={id}
    >
      <button
        type="button"
        className="rb-row"
        aria-expanded={open}
        aria-controls={contentId}
        data-rebuttal-report={report.id}
        onClick={() => reading.toggle(id, !open)}
      >
        <span className="rb-icon">
          <UserRound aria-hidden="true" />
        </span>
        <span className="rb-node-title">
          {report.label}
          {report.title && <small> · {report.title}</small>}
        </span>
        {fresh && <span className="rb-new">{t(`${key}.new`)}</span>}
        <span className="rb-meta">
          {report.questions.length
            ? t(`${key}.drafted`, {
                covered: report.covered,
                total: report.questions.length,
              })
            : t(`${key}.received`)}
        </span>
        <ChevronRight className="rb-caret" aria-hidden="true" />
      </button>
      <div id={contentId} hidden={!open}>
        {" "}
        {open && (
          <>
            <ReportText actions={actions} reading={reading} report={report} />
            {reading.step === "replies" && rows.length > 0 && (
              <div className="rb-children">
                {rows.map((row) => {
                  if ("key" in row)
                    return (
                      <RebuttalPoint
                        key={row.key}
                        actions={actions}
                        reading={reading}
                        reply={row}
                        number={`R${number}.${report.replies.indexOf(row) + 1}`}
                      />
                    )
                  if (report.shared.includes(row))
                    return (
                      <button
                        key={`shared:${row.id}`}
                        type="button"
                        className="rb-action rb-backlink"
                        onClick={() => reading.jump("shared")}
                      >
                        <UsersRound aria-hidden="true" />
                        {t(`${key}.seeShared`)} · {row.text}
                      </button>
                    )
                  return (
                    <PendingQuestion
                      key={`pending:${row.id}`}
                      question={row}
                      report={report}
                      actions={actions}
                    />
                  )
                })}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}
