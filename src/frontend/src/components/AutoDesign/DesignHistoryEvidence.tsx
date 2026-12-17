import { useQuery } from "@tanstack/react-query"
import {
  ArrowUpRight,
  Braces,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Files,
  ListChecks,
} from "lucide-react"
import { type ReactNode, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { sanitizeAgentErrorText as safeText } from "@/components/AgentBridge/agentPresentation"
import { Button } from "@/components/ui/button"
import {
  type DesignHistoryProps,
  type DesignJournal,
  type DesignJournalEvent,
  type DesignJournalFile,
  getDesignSnapshot,
} from "@/lib/autoDesignStudio"
import {
  type HistoricalFile,
  historyDate,
  historyDiff,
  historyFiles,
  historyParameters,
  isHistoryBaseline,
  historyKey as k,
  parentComparison,
  verifiedText,
} from "./DesignHistoryModel"

type Scope = Pick<DesignHistoryProps, "taskId" | "sessionId">

function useSnapshot(scope: Scope, id?: string, file?: DesignJournalFile) {
  const { taskId, sessionId } = scope
  return useQuery({
    queryKey: [
      "design-snapshot",
      taskId,
      sessionId,
      id,
      file?.path,
      file?.sha256,
    ],
    enabled: !!file && !!id,
    queryFn: async () => {
      if (!file || !id) throw new Error("Missing snapshot reference")
      const response = await getDesignSnapshot(taskId, sessionId, id, file.path)
      return verifiedText(response, id, file)
    },
    retry: false,
    staleTime: Infinity,
  })
}

type EvidenceScope = {
  scope: Scope
  event: DesignJournalEvent
  previous?: DesignJournalEvent
  beforeScope?: Scope
}

function SnapshotBody({
  row,
  scope,
  event,
  previous,
  beforeScope,
}: EvidenceScope & { row: HistoricalFile }) {
  const { t } = useTranslation()
  const compare = row.status === "modified"
  const readOld = compare || row.status === "removed"
  const old = useSnapshot(
    beforeScope ?? scope,
    previous?.id,
    readOld ? row.before : undefined,
  )
  const next = useSnapshot(scope, event.id, row.after)
  const diff = useMemo(
    () =>
      old.data !== undefined && next.data !== undefined
        ? historyDiff(old.data, next.data)
        : undefined,
    [old.data, next.data],
  )
  const needed = compare ? [old, next] : readOld ? [old] : [next]
  return (
    <div className="dh-snapshot" data-testid="history-snapshot">
      <div className="dh-flex">
        {compare && <strong>{t(`${k}.diff`)}</strong>}
        {readOld && row.before && (
          <code title={row.before.sha256}>
            {row.before.sha256.slice(0, 10)}
          </code>
        )}
        {compare && <span>→</span>}
        {row.after && (
          <code title={row.after.sha256}>{row.after.sha256.slice(0, 10)}</code>
        )}
      </div>
      {needed.some((q) => q.isError) ? (
        <div className="dh-info" role="alert">
          {t(`${k}.snapshotError`)}
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              for (const query of needed)
                if (query.isError) void query.refetch()
            }}
          >
            {t(`${k}.retry`)}
          </Button>
        </div>
      ) : needed.some((q) => q.isPending) ? (
        <p className="dh-info" role="status">
          {t(`${k}.loading`)}
        </p>
      ) : diff === null ? (
        <p className="dh-info">{t(`${k}.largeDiff`)}</p>
      ) : diff !== undefined ? (
        <pre className="dh-code">
          {diff.split("\n").map((line, index) => (
            <span data-sign={line[0]} key={index}>
              {line}
              {"\n"}
            </span>
          ))}
        </pre>
      ) : (
        <pre>{(readOld ? old.data : next.data) || t(`${k}.emptyFile`)}</pre>
      )}
      {compare &&
        (["before", "after"] as const).map((label) => {
          const snapshot = label === "before" ? old : next
          return (
            snapshot.data !== undefined && (
              <details key={label} data-history-source={label}>
                <summary>{t(`${k}.${label}`)}</summary>
                <pre>{snapshot.data || t(`${k}.emptyFile`)}</pre>
              </details>
            )
          )
        })}
    </div>
  )
}

function FileEvidence({
  rows,
  ...source
}: EvidenceScope & { rows: HistoricalFile[] }) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<string>()
  const { event, previous } = source
  const changes = rows.filter(
    (row) => !["recorded", "unchanged"].includes(row.status),
  ).length
  if (!event.revision && !event.truncated && !rows.length) return null
  return (
    <section className="dh-section">
      <h4>
        <Files />
        {t(`${k}.files`)} <small>{rows.length}</small>
        {changes > 0 && (
          <span className="dh-meta">
            {t(`${k}.fileCount`, { count: changes })}
          </span>
        )}
      </h4>
      {(event.truncated || previous?.truncated) && (
        <p className="dh-info">{t(`${k}.partial`)}</p>
      )}
      {!rows.length && <p className="dh-info">{t(`${k}.noFiles`)}</p>}
      {rows.map((row) => {
        const open = selected === row.path
        const file = row.after ?? row.before
        return (
          <div key={row.path} className="dh-file">
            <button
              type="button"
              data-history-file={row.path}
              aria-expanded={open}
              onClick={() => setSelected(open ? undefined : row.path)}
            >
              <ChevronRight size={14} />
              <FileCode2 size={16} />
              <code>{row.path}</code>
              <small>{file?.size} B</small>
              <span data-status={row.status}>
                {t(`${k}.fileStatus.${row.status}`)}
              </span>
            </button>
            {open && <SnapshotBody {...source} row={row} />}
          </div>
        )
      })}
    </section>
  )
}

function ParameterEvidence({
  rows,
  compared,
  preview = false,
}: ReturnType<typeof historyParameters> & { preview?: boolean }) {
  const { t } = useTranslation()
  function format(key: string, value: unknown) {
    if (value === undefined) return <em>{t(`${k}.absent`)}</em>
    if (
      /(^|[._-])(api[_-]?key|secret|password|authorization|token|credential)s?$/i.test(
        key,
      )
    )
      return "••••"
    return safeText(JSON.stringify(value, null, 2))
  }
  if (preview) {
    const first = rows[0]
    if (
      !compared ||
      !first ||
      first.key.length > 60 ||
      [first.before, first.after].some(
        (v) =>
          v === undefined ||
          (v !== null && typeof v === "object") ||
          String(v).length > 72,
      )
    )
      return null
    return (
      <pre className="dh-code dh-preview">
        <span data-sign="-">
          - {first.key}: {format(first.key, first.before)}
        </span>
        <span data-sign="+">
          + {first.key}: {format(first.key, first.after)}
        </span>
      </pre>
    )
  }
  if (!rows.length && !compared) return null
  return (
    <section className="dh-section">
      <h4>
        <Braces />
        {t(`${k}.parameters`)}
        {rows.length > 0 && <small>{rows.length}</small>}
      </h4>
      {!rows.length ? (
        <p className="dh-info">{t(`${k}.noParameters`)}</p>
      ) : (
        <table className="dh-params">
          <thead>
            <tr>
              <th>{t(`${k}.key`)}</th>
              {compared && <th>{t(`${k}.before`)}</th>}
              <th>{t(`${k}.${compared ? "after" : "value"}`)}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ key, before, after }, index) => (
              <tr key={index}>
                <th scope="row">{key}</th>
                {compared && (
                  <td>
                    <pre>{format(key, before)}</pre>
                  </td>
                )}
                <td>
                  <pre>{format(key, after)}</pre>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

function Validation({
  report,
}: {
  report: NonNullable<DesignJournalEvent["validation"]>
}) {
  const { t } = useTranslation()
  return (
    <section className="dh-section">
      <h4>
        <ListChecks />
        {t(`${k}.validation`)}
        <span data-status={report.status}>
          {t(`${k}.status.${report.status}`, { defaultValue: report.status })}
        </span>
      </h4>
      {report.project_revision && (
        <p className="dh-meta">
          {t(`${k}.validated`)}{" "}
          <code title={report.project_revision}>
            {report.project_revision.slice(0, 12)}
          </code>
        </p>
      )}
      {report.checks.map((check, i) => {
        const name =
          typeof check.id === "string"
            ? check.id
            : typeof check.name === "string"
              ? check.name
              : undefined
        const status =
          typeof check.status === "string" ? check.status : "unknown"
        return (
          <div className="dh-check" key={i}>
            <div className="dh-flex">
              <i data-status={status} />
              {name
                ? t(`${k}.check.${name}`, { defaultValue: name })
                : t(`${k}.checkItem`, { number: i + 1 })}
              <span data-status={status}>
                {t(`${k}.status.${status}`, { defaultValue: status })}
              </span>
            </div>
            {typeof check.message === "string" &&
              check.message !== check.error && (
                <p className="dh-meta">{safeText(check.message)}</p>
              )}
            {typeof check.error === "string" &&
              check.error !== report.error && (
                <pre>{safeText(check.error)}</pre>
              )}
          </div>
        )
      })}
      {report.error && <pre className="dh-error">{safeText(report.error)}</pre>}
    </section>
  )
}

export function ParentEvidence({
  journal,
  parent,
}: {
  journal: DesignJournal
  parent: DesignJournal
}) {
  const { t, i18n } = useTranslation()
  const comparison = useMemo(
    () => parentComparison(journal, parent),
    [journal, parent],
  )
  if (!comparison || !journal.task_id || !parent.task_id)
    return <p className="dh-meta">{t(`${k}.noBaseline`)}</p>
  const { files, parameters, before, after } = comparison
  return (
    <details className="dh-parent" data-testid="history-parent">
      <summary>
        <ChevronRight size={14} />
        <span>{t(`${k}.comparison`)}</span>
        <span>{t(`${k}.fileDelta`, { count: files.length })}</span>
        {parameters.compared && (
          <span>{t(`${k}.paramDelta`, { count: parameters.rows.length })}</span>
        )}
      </summary>
      <div className="dh-meta dh-flex">
        {t(`${k}.parentRevision`)}
        <code title={before.revision ?? undefined}>
          {before.revision?.slice(0, 12)}
        </code>
        <time dateTime={before.created_at}>
          {historyDate(before.created_at, i18n.language)}
        </time>
        <span>→</span>
        <code title={after.revision ?? undefined}>
          {after.revision?.slice(0, 12)}
        </code>
        <time dateTime={after.created_at}>
          {historyDate(after.created_at, i18n.language)}
        </time>
      </div>
      {!!parameters.rows.length && <ParameterEvidence {...parameters} />}
      {!!files.length && (
        <FileEvidence
          rows={files}
          event={after}
          previous={before}
          scope={{ taskId: journal.task_id }}
          beforeScope={{ taskId: parent.task_id }}
        />
      )}
      {!files.length && parameters.compared && !parameters.rows.length && (
        <p className="dh-info">{t(`${k}.unchanged`)}</p>
      )}
    </details>
  )
}

export default function DesignHistoryEvidence({
  scope,
  journal,
  event,
  expanded,
  onToggle,
  onPrevious,
  children,
  sourceName,
}: {
  scope: Scope
  journal: DesignJournal
  event: DesignJournalEvent
  expanded: boolean
  onToggle: () => void
  onPrevious: (id: string) => void
  children?: ReactNode
  sourceName: (id: string) => string
}) {
  const { t, i18n } = useTranslation()
  const previous = journal.events.find((item) => isHistoryBaseline(event, item))
  const { details, validation } = event
  const label = t(`${k}.kind.${event.kind}`)
  const seed =
    details.seed === "best"
      ? t(`${k}.seedBest`)
      : details.seed === "input"
        ? t(`${k}.seedInput`)
        : details.seed
  const files = useMemo(() => historyFiles(event, previous), [event, previous])
  const parameters = useMemo(
    () => historyParameters(event, previous),
    [event, previous],
  )
  const modified = files.filter(
    (f) => !["recorded", "unchanged"].includes(f.status),
  ).length
  const count = validation?.checks.length ?? 0
  const error =
    validation?.error ??
    validation?.checks.find((check) => typeof check.error === "string")?.error
  return (
    <article className="dh-entry-event" data-expanded={expanded}>
      <h3>
        <button
          type="button"
          data-history-event={event.id}
          aria-expanded={expanded}
          onClick={onToggle}
          title={expanded ? undefined : t(`${k}.reveal`)}
        >
          <span className="dh-dot" data-status={validation?.status} />
          <strong>{details.title ? safeText(details.title) : label}</strong>
          {validation && (
            <span data-status={validation.status}>
              {t(`${k}.status.${validation.status}`, {
                defaultValue: validation.status,
              })}
            </span>
          )}
          <time dateTime={event.created_at}>
            {historyDate(event.created_at, i18n.language)}
          </time>
          <ChevronDown size={16} />
        </button>
      </h3>
      <div className="dh-facet">
        {details.title && <span>{label}</span>}
        {details.path && <code>{details.path}</code>}
        {!expanded && seed && (
          <span>
            {t(`${k}.seed`)} · {seed}
          </span>
        )}
        {count > 0 && (
          <span>
            {t(`${k}.passedCount`, {
              passed: validation?.checks.filter(
                (check) => check.status === "passed",
              ).length,
              total: count,
            })}
          </span>
        )}
        {modified > 0 && (
          <span>{t(`${k}.fileDelta`, { count: modified })}</span>
        )}
        {parameters.compared && parameters.rows.length > 0 && (
          <span>{t(`${k}.paramDelta`, { count: parameters.rows.length })}</span>
        )}
      </div>
      {!expanded && typeof error === "string" && (
        <p className="dh-preview-error">{safeText(error)}</p>
      )}
      {(expanded || details.summary || (!validation && !details.path)) && (
        <p className="dh-description">
          {details.summary
            ? safeText(details.summary)
            : t(`${k}.explain.${event.kind}`)}
        </p>
      )}
      {!expanded && <ParameterEvidence {...parameters} preview />}
      {expanded && (
        <div className="dh-evidence" data-history-evidence={event.id}>
          {validation && <Validation report={validation} />}
          <ParameterEvidence {...parameters} />
          <FileEvidence
            rows={files}
            scope={scope}
            event={event}
            previous={previous}
          />
          <div className="dh-meta dh-flex dh-origin">
            {event.task_id
              ? t(`${k}.origin`, { source: sourceName(event.task_id) })
              : t(`${k}.draft`)}
          </div>
          <dl className="dh-facts">
            {details.parent_id && (
              <>
                <dt>{t(`${k}.parent`)}</dt>
                <dd>{sourceName(details.parent_id)}</dd>
              </>
            )}
            {details.seed && (
              <>
                <dt>{t(`${k}.seed`)}</dt>
                <dd>{seed}</dd>
              </>
            )}
            {details.resolution && (
              <>
                <dt>{t(`${k}.resolution`)}</dt>
                <dd>
                  {details.resolution === "keep_draft"
                    ? t("autodesign.area.draft")
                    : details.resolution === "use_task"
                      ? t(`${k}.seedInput`)
                      : details.resolution}
                </dd>
              </>
            )}
            {event.project_path && (
              <>
                <dt>{t(`${k}.project`)}</dt>
                <dd>
                  <code>{event.project_path}</code>
                </dd>
              </>
            )}
            {details.path && (
              <>
                <dt>{t(`${k}.path`)}</dt>
                <dd>
                  <code>{details.path}</code>
                </dd>
              </>
            )}
            {event.revision && (
              <>
                <dt>{t(`${k}.revision`)}</dt>
                <dd>
                  <code title={event.revision}>
                    {event.revision.slice(0, 12)}
                  </code>
                </dd>
              </>
            )}
          </dl>

          {previous && (
            <Button
              type="button"
              variant="link"
              className="dh-previous"
              size="sm"
              onClick={() => onPrevious(previous.id)}
            >
              {t(`${k}.previous`)}
              <ArrowUpRight />
            </Button>
          )}
          {event.previous_event_id && !previous && (
            <span className="dh-meta">{t(`${k}.missingPrevious`)}</span>
          )}
        </div>
      )}
      {children}
    </article>
  )
}
