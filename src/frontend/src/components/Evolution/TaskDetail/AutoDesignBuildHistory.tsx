import { useQuery } from "@tanstack/react-query"
import {
  ChevronDown,
  GitBranch,
  GitFork,
  History,
  LockKeyhole,
  MessagesSquare,
  X,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Llm4AdTasksService } from "@/client"
import DesignHistoryConversation from "@/components/AutoDesign/DesignHistoryConversation"
import DesignHistoryEvidence, {
  ParentEvidence,
} from "@/components/AutoDesign/DesignHistoryEvidence"
import DesignHistoryGraph from "@/components/AutoDesign/DesignHistoryGraph"
import {
  hasTrace,
  historyDate,
  historyKey as k,
  latestVersionSnapshot,
  versionLabel,
} from "@/components/AutoDesign/DesignHistoryModel"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  type DesignHistoryProps,
  type DesignJournal,
  type DesignJournalEvent,
  type DesignJournalVariant,
  getDesignJournal,
} from "@/lib/autoDesignStudio"
import "@/components/AutoDesign/DesignHistory.css"

const noVersions: DesignJournalVariant[] = []

function useJournal(taskId: string, sessionId?: string) {
  return useQuery({
    queryKey: ["design-journal", taskId, sessionId],
    queryFn: async () => {
      const journal = await getDesignJournal(taskId, sessionId)
      if (
        taskId ? journal.task_id !== taskId : journal.workspace_id !== sessionId
      )
        throw new Error("Mismatched history selection")
      return journal
    },
    enabled: !!(taskId || sessionId),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 0,
  })
}

function BranchButton({
  taskId,
  onBranch,
}: Required<Pick<DesignHistoryProps, "taskId" | "onBranch">>) {
  const { t } = useTranslation()
  const [state, setState] = useState<"idle" | "loading" | "error">("idle")
  const pending = useRef<ReturnType<typeof Llm4AdTasksService.getTask> | null>(
    null,
  )
  useEffect(
    () => () => {
      pending.current?.cancel()
      pending.current = null
    },
    [],
  )
  async function branch() {
    if (pending.current) return
    setState("loading")
    const read = Llm4AdTasksService.getTask({ taskId })
    pending.current = read
    try {
      const task = await read
      if (pending.current !== read) return
      if (task.id !== taskId) throw new Error("Mismatched branch source")
      setState("idle")
      onBranch(task)
    } catch {
      if (pending.current === read) setState("error")
    } finally {
      if (pending.current === read) pending.current = null
    }
  }
  return (
    <>
      {state === "error" && <small role="alert">{t(`${k}.branchError`)}</small>}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={state === "loading"}
        onClick={() => void branch()}
      >
        <GitFork />
        {t(`${k}.branch`)}
      </Button>
    </>
  )
}

function VersionDifference({
  journal,
  parentId,
}: {
  journal: DesignJournal
  parentId: string
}) {
  const { t } = useTranslation()
  const latest = latestVersionSnapshot(journal)
  const parent = useJournal(
    latest && !latest.truncated && parentId !== journal.task_id ? parentId : "",
  )
  if (parent.isLoading)
    return (
      <p role="status" className="dh-meta">
        {t(`${k}.loading`)}
      </p>
    )
  if (!parent.data || parent.isError)
    return (
      <p className="dh-meta">
        {t(`${k}.noBaseline`)}
        {parent.isError && (
          <Button
            variant="link"
            size="sm"
            onClick={() => void parent.refetch()}
          >
            {t(`${k}.retry`)}
          </Button>
        )}
      </p>
    )
  return <ParentEvidence journal={journal} parent={parent.data} />
}

function ConversationDisclosure({
  taskId,
  event,
  open,
  onToggle,
  sourceName,
}: {
  taskId: string
  event?: DesignJournalEvent
  open: boolean
  onToggle: () => void
  sourceName: (id: string) => string
}) {
  const { t } = useTranslation()
  const linked = event && hasTrace(event)
  return (
    <div className="dh-trace">
      <button
        type="button"
        data-history-conversation={event?.id ?? "version"}
        data-history-trace={
          event ? (linked ? "linked" : "unlinked") : undefined
        }
        aria-expanded={open}
        onClick={onToggle}
      >
        <MessagesSquare size={15} />
        {t(`${k}.${linked ? "trace" : "openConversation"}`)}
        <ChevronDown size={15} />
      </button>
      {event && !linked && (
        <p className="dh-meta dh-unlinked">{t(`${k}.unlinked`)}</p>
      )}
      {open && (
        <DesignHistoryConversation
          taskId={taskId}
          trace={linked ? event : undefined}
          sourceName={sourceName}
        />
      )}
    </div>
  )
}

function JournalBody({
  journal,
  taskId,
  sessionId,
  versions,
  select,
  retry,
  pending,
  onBranch,
}: {
  journal?: DesignJournal
  versions: DesignJournalVariant[]
  select: (id: string) => void
  retry: () => void
  pending: boolean
} & Pick<DesignHistoryProps, "taskId" | "sessionId" | "onBranch">) {
  const { t, i18n } = useTranslation()
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [conversation, setConversation] = useState<string>()
  const [showMap, setShowMap] = useState(true)
  const list = useRef<HTMLOListElement>(null)
  const selected = versions.find((v) => v.id === taskId)
  const events = journal?.events ?? []
  const sourceName = (id: string) => {
    const version = versions.find((v) => v.id === id)
    return version ? versionLabel(version) : id
  }
  function toggle(id: string) {
    const next = new Set(expanded)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setExpanded(next)
  }
  function openPrevious(id: string) {
    setExpanded((current) => new Set(current).add(id))
    const target = Array.from(
      list.current?.querySelectorAll<HTMLButtonElement>(
        "[data-history-event]",
      ) ?? [],
    ).find((el) => el.dataset.historyEvent === id)
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: "start" })
  }
  function discussion(event?: DesignJournalEvent) {
    const key = event?.id ?? "version"
    return taskId ? (
      <ConversationDisclosure
        taskId={taskId}
        event={event}
        open={conversation === key}
        onToggle={() => setConversation(conversation === key ? undefined : key)}
        sourceName={sourceName}
      />
    ) : null
  }
  const hasMap = !!taskId && versions.length > 0
  return (
    <div className="dh-body" data-task-id={taskId}>
      {hasMap && (
        <aside
          className="dh-aside"
          data-large={versions.length > 4 || undefined}
        >
          <div className="dh-map">
            <button
              type="button"
              className="dh-label"
              aria-expanded={showMap}
              onClick={() => setShowMap((value) => !value)}
            >
              <GitBranch size={15} />
              {t(`${k}.lineage`)} <small>{versions.length}</small>
              <ChevronDown size={15} />
            </button>
            <label className="dh-select">
              <span className="sr-only">{t(`${k}.version`)}</span>
              <select value={taskId} onChange={(e) => select(e.target.value)}>
                {!selected && <option value={taskId}>{taskId}</option>}
                {versions.map((v) => (
                  <option value={v.id} key={v.id} title={v.id}>
                    {versionLabel(v)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {showMap && (
            <DesignHistoryGraph
              versions={versions}
              active={taskId}
              select={select}
            />
          )}
        </aside>
      )}
      <div className="dh-detail dh-scroll">
        <div className="dh-heading">
          <div className="dh-version">
            <h2>{selected?.name || taskId || t(`${k}.draft`)}</h2>
            {selected && (
              <div className="dh-flex dh-meta">
                {selected.tag && <span>{selected.tag}</span>}
                <span data-status={selected.status}>
                  {t(`${k}.status.${selected.status}`, {
                    defaultValue: selected.status,
                  })}
                </span>
                {selected.parent_id && (
                  <span>
                    {t(`${k}.basedOn`, {
                      source: sourceName(selected.parent_id),
                    })}
                  </span>
                )}
              </div>
            )}
          </div>
          {onBranch && selected && (
            <BranchButton taskId={taskId} onBranch={onBranch} />
          )}
        </div>
        {selected && (
          <details className="dh-version-info">
            <summary>{t(`${k}.versionInfo`)}</summary>
            <dl className="dh-facts">
              <dt>{t(`${k}.version`)}</dt>
              <dd>
                <code>{selected.id}</code>
              </dd>
              <dt>{t(`${k}.created`)}</dt>
              <dd>{historyDate(selected.created_at, i18n.language)}</dd>
              <dt>{t(`${k}.versionTime`)}</dt>
              <dd>{historyDate(selected.version_time, i18n.language)}</dd>
            </dl>
          </details>
        )}
        {journal?.provenance === "legacy" && (
          <p className="dh-notice">{t(`${k}.legacy`)}</p>
        )}
        {journal?.provenance === "inherited" && (
          <p className="dh-notice">
            {t(`${k}.inherited`, {
              source: journal.source_task_id
                ? sourceName(journal.source_task_id)
                : t(`${k}.legacy`),
            })}
          </p>
        )}
        {journal?.provenance === "exact" && selected?.parent_id && (
          <VersionDifference journal={journal} parentId={selected.parent_id} />
        )}
        {journal?.truncated && <p className="dh-meta">{t(`${k}.limited`)}</p>}
        {pending ? (
          <p role="status" className="dh-info">
            {t(`${k}.loading`)}
          </p>
        ) : !journal ? (
          <div role="alert" className="dh-info">
            {t(`${k}.journalError`)}{" "}
            <Button size="sm" variant="outline" onClick={retry}>
              {t(`${k}.retry`)}
            </Button>
          </div>
        ) : !events.length ? (
          <p className="dh-info">
            {t(
              `${k}.${journal.provenance === "legacy" ? "noLegacy" : "noEvents"}`,
            )}
          </p>
        ) : (
          <ol
            className="dh-timeline"
            aria-label={t(`${k}.timeline`)}
            ref={list}
          >
            {events
              .slice()
              .reverse()
              .map((event, index) => (
                <li key={event.id}>
                  <DesignHistoryEvidence
                    journal={journal}
                    scope={{ taskId, sessionId }}
                    event={event}
                    expanded={expanded.has(event.id)}
                    onToggle={() => toggle(event.id)}
                    onPrevious={openPrevious}
                    sourceName={sourceName}
                  >
                    {(index === 0 ||
                      expanded.has(event.id) ||
                      conversation === event.id ||
                      hasTrace(event)) &&
                      discussion(event)}
                  </DesignHistoryEvidence>
                </li>
              ))}
          </ol>
        )}
        {!pending && !events.length && discussion()}
      </div>
    </div>
  )
}

function HistoryWorkspace({ taskId, sessionId, onBranch }: DesignHistoryProps) {
  const { t } = useTranslation()
  const [selected, select] = useState(taskId)
  const workspace = selected ? undefined : sessionId
  const initial = useJournal(taskId, taskId ? undefined : sessionId)
  const other = useJournal(selected === taskId ? "" : selected)
  const journal = selected === taskId ? initial : other
  const versions =
    journal.data?.variants ?? initial.data?.variants ?? noVersions
  return (
    <>
      <header className="dh-header">
        <DialogTitle className="dh-title">
          <History size={19} />
          {t(`${k}.title`)}
        </DialogTitle>
        <DialogDescription className="sr-only">
          {t(`${k}.description`)}
        </DialogDescription>
        <span className="dh-readonly">
          <LockKeyhole size={12} />
          {t(`${k}.readOnly`)}
        </span>
        <DialogClose asChild>
          <Button
            className="dh-close"
            size="icon-sm"
            variant="ghost"
            aria-label={t(`${k}.close`)}
          >
            <X />
          </Button>
        </DialogClose>
      </header>
      <JournalBody
        key={selected}
        onBranch={onBranch}
        journal={journal.data}
        versions={versions}
        select={select}
        taskId={selected}
        sessionId={workspace}
        pending={journal.isLoading}
        retry={() => void journal.refetch()}
      />
    </>
  )
}

export default function AutoDesignBuildHistory(props: DesignHistoryProps) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-testid="design-history"
        className="dh-studio flex flex-col gap-0 overflow-hidden p-0"
      >
        <HistoryWorkspace key={props.taskId || props.sessionId} {...props} />
      </DialogContent>
    </Dialog>
  )
}
