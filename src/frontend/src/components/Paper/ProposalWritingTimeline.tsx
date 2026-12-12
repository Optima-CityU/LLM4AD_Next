import {
  BookOpen,
  ChevronDown,
  FileCheck2,
  GitBranch,
  History,
  ListOrdered,
  Maximize2,
  Minimize2,
  RotateCcw,
} from "lucide-react"
import { useId, useMemo } from "react"
import { useTranslation } from "react-i18next"

import { ArtifactIconButton } from "@/components/AutoResearch/ArtifactTree"
import { ResearchRailDisclosure } from "@/components/AutoResearch/ResearchRailSection"
import ReportMarkdown from "@/components/Evolution/TaskDetail/ReportMarkdown"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { usePaperSourceFile } from "@/hooks/usePapers"
import {
  LEGACY_PROPOSAL_WRITING_LOG_PATH,
  PROPOSAL_WRITING_LOG_PATH,
  type ProposalWritingEvent,
  type ProposalWritingLogFieldName,
  parseProposalWritingLedger,
  parseProposalWritingLog,
} from "@/lib/proposalWritingLog"

import "./ProposalWritingTimeline.css"

const timelineLabel = "paper.proposalWorkspace.timeline"

type FieldName = ProposalWritingLogFieldName | "step" | "evidence"
type ProgressField = { name: FieldName; value: string }

/** Keep recorded text verbatim and omit absent fields. */
function field(
  name: FieldName,
  value: string | readonly string[] | undefined,
): ProgressField[] {
  const text =
    typeof value === "string" ? value : value?.filter(Boolean).join("\n")
  return text ? [{ name, value: text }] : []
}

type ProgressEvent = {
  id: string
  title?: string
  kind: ProposalWritingEvent["kind"] | "legacy"
  fields: ProgressField[]
  body?: string
}

const eventIcons = {
  checkpoint: FileCheck2,
  status_change: GitBranch,
  author_decision: BookOpen,
  recovery: RotateCcw,
  legacy: History,
}

/** Present the recorded date without changing its calendar day or inventing a time. */
function ProgressDate({ value }: { value?: string }) {
  const { t, i18n } = useTranslation()
  const parts = value
    ?.trim()
    .match(
      /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/,
    )
  const localized =
    parts && new Date(`${parts[1]}-${parts[2]}-${parts[3]}T12:00:00Z`)
  const date =
    localized &&
    !Number.isNaN(localized.getTime()) &&
    localized.toISOString().slice(0, 10) === parts?.[0].slice(0, 10)
      ? localized
      : null
  if (!parts || !date) {
    return (
      <div className="proposal-progress-date proposal-progress-date--plain">
        {value || t(`${timelineLabel}.undated`)}
      </div>
    )
  }
  const month = date.toLocaleDateString(
    i18n.resolvedLanguage || i18n.language,
    { month: "short", timeZone: "UTC" },
  )
  return (
    <time className="proposal-progress-date" dateTime={value} title={value}>
      <span className="sr-only">{value}</span>
      <span className="proposal-progress-month" aria-hidden="true">
        {month}
      </span>
      <span className="proposal-progress-day" aria-hidden="true">
        {parts[3]}
      </span>
      <span className="proposal-progress-year" aria-hidden="true">
        {parts[1]}
      </span>
      {parts[4] && (
        <span className="proposal-progress-clock" aria-hidden="true">
          {parts[4]}
        </span>
      )}
    </time>
  )
}

/** Split long records only on a paragraph or a simple list boundary. */
function splitProgressText(text: string): [string, string] {
  if (text.length < 220) return [text, ""]
  const bullet = text.match(/^([-*+] .+)\n(?=[-*+] )/)
  if (bullet) return [bullet[1], text.slice(bullet[0].length)]
  const boundary = text.indexOf("\n\n")
  const lead = text.slice(0, boundary)
  return boundary > 24 && !/^(?:#|[ \t]|[|>]|```|~~~)/m.test(lead)
    ? [lead, text.slice(boundary + 2)]
    : [text, ""]
}

/** Research events read left to right: recorded date, type marker, then the entry. */
function ProgressCard({
  event,
  last,
  expanded,
}: {
  event: ProgressEvent
  last: boolean
  expanded: boolean
}) {
  const { t } = useTranslation()
  const headingId = useId()
  const { kind, title, fields, body } = event
  const Icon = eventIcons[kind]
  const get = (name: FieldName) =>
    fields.filter((field) => field.name === name).map(({ value }) => value)
  const [date, ...otherTimes] = get("time")
  const leadPhase = get("phase")[0]
  const statuses = get("status")
  const blocks = [...get("summary"), ...(body ? [body] : [])]
  const [lead, remainder] =
    kind === "legacy" || !blocks[0]
      ? [blocks[0], ""]
      : splitProgressText(blocks[0])
  const moreBlocks = [...(remainder ? [remainder] : []), ...blocks.slice(1)]
  const related = fields.filter(
    ({ name, value }) =>
      !["summary", "status", "time"].includes(name) &&
      (name !== "phase" || value !== leadPhase),
  )
  const typeLabel = t(
    `${timelineLabel}.${kind === "legacy" ? "legacy" : `kind.${kind}`}`,
  )
  return (
    <li className="proposal-progress-event" data-latest={last || undefined}>
      <ProgressDate value={date} />
      <div className="proposal-progress-spine" aria-hidden="true">
        <Icon className="proposal-progress-symbol" />
      </div>
      <article
        className="proposal-progress-entry"
        data-testid="proposal-progress-entry"
        aria-labelledby={headingId}
      >
        <div className="proposal-progress-kicker">
          <span className="proposal-progress-kind">{typeLabel}</span>
          {leadPhase && (
            <span className="proposal-progress-phase">{leadPhase}</span>
          )}
          {last && (
            <span className="proposal-progress-latest">
              {t(`${timelineLabel}.latest`)}
            </span>
          )}
        </div>
        <h3 id={headingId}>{title ?? t(`${timelineLabel}.legacyText`)}</h3>
        {statuses.length > 0 && (
          <ul className="proposal-progress-statuses">
            {statuses.map((status, index) => (
              <li key={index}>
                <span className="sr-only">
                  {t(`${timelineLabel}.status`)}:{" "}
                </span>
                {status}
              </li>
            ))}
          </ul>
        )}
        {lead && (
          <ReportMarkdown content={lead} className="proposal-progress-prose" />
        )}
        {moreBlocks.length > 0 && (
          <details
            className="proposal-progress-more"
            open={expanded || undefined}
          >
            <summary>
              <ChevronDown aria-hidden="true" />
              {t(`${timelineLabel}.details`)}
            </summary>
            {moreBlocks.map((text, index) => (
              <ReportMarkdown
                key={index}
                content={text}
                className="proposal-progress-prose"
              />
            ))}
          </details>
        )}
        {(related.length > 0 || otherTimes.length > 0) && (
          <dl className="proposal-progress-support">
            {[
              ...otherTimes.flatMap((value) => field("time", value)),
              ...related,
            ].map(({ name, value }, index) => (
              <div key={index}>
                <dt>{t(`${timelineLabel}.${name}`)}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </article>
    </li>
  )
}

/** Shows only records in the current saved proposal revision, never live steps. */
export default function ProposalWritingTimeline({
  sourceVersionId,
  sourceHash,
  manifest,
}: {
  sourceVersionId?: string
  sourceHash?: string
  manifest?: readonly string[]
}) {
  const { t } = useTranslation()
  const title = t(`${timelineLabel}.title`)

  const jsonVersion = manifest?.includes(PROPOSAL_WRITING_LOG_PATH)
    ? (sourceVersionId ?? null)
    : null
  const legacyVersion = manifest?.includes(LEGACY_PROPOSAL_WRITING_LOG_PATH)
    ? (sourceVersionId ?? null)
    : null
  const ledger = usePaperSourceFile(
    jsonVersion,
    PROPOSAL_WRITING_LOG_PATH,
    sourceHash,
  )
  const legacy = usePaperSourceFile(
    legacyVersion,
    LEGACY_PROPOSAL_WRITING_LOG_PATH,
    sourceHash,
  )
  const jsonText = jsonVersion ? ledger.data?.content : undefined
  const legacyText = legacyVersion ? legacy.data?.content : undefined
  const saved = useMemo(
    () =>
      jsonText === undefined ? undefined : parseProposalWritingLedger(jsonText),
    [jsonText],
  )
  const items = useMemo<ProgressEvent[]>(() => {
    const legacyItems = parseProposalWritingLog(legacyText ?? "").map(
      (item): ProgressEvent => ({
        id: `legacy:${item.line}`,
        kind: "legacy",
        title: item.kind === "entry" ? item.title : undefined,
        fields:
          item.kind === "entry"
            ? [...field("time", item.headingTime), ...item.fields]
            : [],
        body: item.kind === "entry" ? item.body : item.text,
      }),
    )
    const savedItems = saved?.ok
      ? saved.entries.map(
          (entry): ProgressEvent => ({
            id: `saved:${entry.id}`,
            title: entry.title,
            kind: entry.kind,
            fields: [
              ...field("time", entry.recordedAt),
              ...field("step", entry.stepId),
              ...field("phase", entry.phase),
              ...field("method", entry.method),
              ...field("status", entry.status),
              ...field("summary", entry.summary),
              ...field("chapters", entry.affectedChapters),
              ...field("evidence", entry.evidence),
              ...field("pending", entry.openQuestions),
            ],
          }),
        )
      : []
    return [...legacyItems, ...savedItems]
  }, [legacyText, saved])

  const loading =
    (jsonVersion && ledger.isLoading) || (legacyVersion && legacy.isLoading)
  const failure =
    (jsonVersion && ledger.isError) || (legacyVersion && legacy.isError)
  const invalid = saved?.ok === false
  const recordCount = items.length > 0 && (
    <span
      className="rounded-md border border-border/50 bg-muted/45 px-1.5 text-[11px] leading-5 text-muted-foreground tabular-nums"
      title={t(`${timelineLabel}.records`, { count: items.length })}
    >
      <span aria-hidden="true">{items.length}</span>
      <span className="sr-only">
        {t(`${timelineLabel}.records`, { count: items.length })}
      </span>
    </span>
  )
  const timeline = (expanded = false) => (
    <>
      {(failure || invalid) && (
        <div className="m-3 flex flex-wrap items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2">
          <p
            role="alert"
            className="flex-1 text-xs leading-relaxed text-destructive"
          >
            {t(`${timelineLabel}.${invalid ? "invalid" : "error"}`)}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              if (jsonVersion) void ledger.refetch()
              if (legacyVersion) void legacy.refetch()
            }}
          >
            {t(`${timelineLabel}.retry`)}
          </Button>
        </div>
      )}
      {loading && (
        <p role="status" className="px-3 py-3 text-xs text-muted-foreground">
          {t(`${timelineLabel}.loading`)}
        </p>
      )}
      {items.length > 0 ? (
        <div
          className={
            expanded
              ? "proposal-progress proposal-progress--reading"
              : "proposal-progress"
          }
        >
          <ol className="proposal-progress-list">
            {items.map((event, index) => (
              <ProgressCard
                key={event.id}
                event={event}
                expanded={expanded}
                last={index === items.length - 1}
              />
            ))}
          </ol>
        </div>
      ) : (
        !loading &&
        !failure &&
        !invalid && (
          <p className="px-3 py-3 text-xs text-muted-foreground">
            {t(`${timelineLabel}.empty`)}
          </p>
        )
      )}
    </>
  )

  return (
    <Dialog>
      <ResearchRailDisclosure
        icon={ListOrdered}
        title={title}
        defaultOpen={false}
        keepMounted
        showActionsWhenClosed
        testId="proposal-writing-timeline"
        className="proposal-writing-timeline"
        bodyClassName="max-h-none overflow-visible px-0 pb-0"
        right={
          <>
            {recordCount}
            <DialogTrigger asChild>
              <ArtifactIconButton
                icon={Maximize2}
                title={t(`${timelineLabel}.openExpanded`)}
              />
            </DialogTrigger>
          </>
        }
      >
        {timeline()}
      </ResearchRailDisclosure>
      <DialogContent
        showCloseButton={false}
        data-testid="proposal-progress-fullscreen"
        className="arc-shell proposal-writing-timeline top-0 left-0 flex h-dvh w-screen max-w-none min-w-0 translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:max-w-none"
      >
        <DialogHeader className="flex shrink-0 flex-row items-center justify-between gap-3 border-b border-border/40 bg-card px-4 py-2.5 text-left sm:px-5">
          <DialogTitle className="flex min-w-0 items-center gap-2 text-base">
            <ListOrdered
              className="size-4 shrink-0 text-primary"
              aria-hidden="true"
            />
            {title}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t(`${timelineLabel}.expandedDescription`)}
          </DialogDescription>
          <div className="flex shrink-0 items-center gap-2">
            {recordCount}
            <DialogClose asChild>
              <ArtifactIconButton
                icon={Minimize2}
                title={t(`${timelineLabel}.closeExpanded`)}
              />
            </DialogClose>
          </div>
        </DialogHeader>
        <div
          // biome-ignore lint/a11y/noNoninteractiveTabindex: The expanded timeline needs a keyboard scroll target.
          tabIndex={0}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <div className="mx-auto w-full max-w-5xl py-4 sm:px-6 sm:py-7">
            {timeline(true)}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
