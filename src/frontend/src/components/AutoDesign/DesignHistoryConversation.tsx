import { useInfiniteQuery } from "@tanstack/react-query"
import { ChevronUp, CornerDownRight } from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  type AutoDesignBuildHistory,
  type AutoDesignBuildMessage,
  type AutoDesignBuildTool,
  Llm4AdAutodesignService,
} from "@/client"
import {
  AgentElementView,
  AgentMessageView,
} from "@/components/AgentBridge/AgentElements"
import {
  agentToolCallElement,
  elementExpansionKeys,
} from "@/components/AgentBridge/agentElementsModel"
import { sanitizeAgentErrorText as safeText } from "@/components/AgentBridge/agentPresentation"
import PaperRegionDiff from "@/components/Paper/PaperRegionDiff"
import { Button } from "@/components/ui/button"
import type { DesignJournalEvent } from "@/lib/autoDesignStudio"
import { hasTrace, historyDate, historyKey as k } from "./DesignHistoryModel"
import "@/components/AgentBridge/AgentBridge.css"

type Entry = AutoDesignBuildMessage | AutoDesignBuildTool

const noop = () => {}
const closed = new Set<string>()
const unavailable = (error: unknown) =>
  error &&
  typeof error === "object" &&
  "status" in error &&
  error.status === 404

function visible(entry: Entry) {
  return (
    entry.kind === "tool_use" ||
    entry.kind === "tool_result" ||
    entry.kind === "error" ||
    (entry.kind === "text" &&
      (entry.role === "assistant" || entry.role === "user"))
  )
}

function HistoricalTool({ entry }: { entry: AutoDesignBuildTool }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const node = useMemo(() => {
    const input =
      entry.input === undefined
        ? undefined
        : safeText(JSON.stringify(entry.input, null, 2))
    return agentToolCallElement({
      id: entry.id,
      messageIds: [entry.id],
      ordinal: entry.ordinal ?? 0,
      turnId: entry.turn_id ?? undefined,
      name: entry.name,
      input,
      content: entry.output == null ? undefined : safeText(entry.output),
      status: entry.failed
        ? "failed"
        : entry.output == null
          ? undefined
          : "completed",
      messages: [],
    })
  }, [entry])
  const input = entry.input as {
    old_string?: unknown
    new_string?: unknown
  } | null
  return (
    <>
      <AgentElementView
        node={node}
        expandedIds={open ? new Set(elementExpansionKeys(node)) : closed}
        onExpandedChange={(_, expanded) => setOpen(expanded)}
        canEdit={false}
        onEdit={noop}
        onOpenArtifact={noop}
      />
      {open && (
        <div className="dh-activity">
          {entry.output == null && (
            <p className="dh-meta">{t(`${k}.noResult`)}</p>
          )}
          {typeof input?.old_string === "string" &&
            typeof input.new_string === "string" && (
              <details>
                <summary>{t(`${k}.toolEdit`)}</summary>
                <PaperRegionDiff
                  passage
                  original={safeText(input.old_string)}
                  replacement={safeText(input.new_string)}
                />
              </details>
            )}
          {!!entry.activity?.length && (
            <details>
              <summary>{t(`${k}.activity`)}</summary>
              {entry.activity.filter(visible).map((child) => (
                <HistoricalEntry key={child.id} entry={child} />
              ))}
            </details>
          )}
        </div>
      )}
    </>
  )
}

/** Project only the public history schema. No SDK metadata or interactive turn is restored. */
function HistoricalEntry({ entry }: { entry: Entry }) {
  const { t, i18n } = useTranslation()
  const [artifact, setArtifact] = useState(false)
  return (
    <div className="dh-entry" data-history-message={entry.id}>
      {entry.created_at && (
        <time className="dh-meta" dateTime={entry.created_at}>
          {historyDate(entry.created_at, i18n.language)}
        </time>
      )}
      {entry.kind === "tool_use" ? (
        <HistoricalTool entry={entry} />
      ) : (
        <>
          {entry.kind === "tool_result" ? (
            <details>
              <summary>{t("agentBridge.output")}</summary>
              <pre>{safeText(entry.content)}</pre>
            </details>
          ) : (
            <AgentMessageView
              message={{
                id: entry.id,
                role: entry.role,
                kind: entry.kind,
                content: safeText(entry.content),
                replayedError: entry.kind === "error",
              }}
              canEdit={false}
              onEdit={noop}
              onOpenArtifact={() => setArtifact(true)}
            />
          )}
          {artifact && (
            <p role="status" className="dh-info">
              {t(`${k}.unavailablePath`)}
            </p>
          )}
          {entry.attachments?.map((name, index) => (
            <code className="dh-attachment" key={index}>
              {safeText(name)}
            </code>
          ))}
        </>
      )}
    </div>
  )
}

function matches(entry: Entry, trace: DesignJournalEvent) {
  const { turn_id, ordinal } = trace.details
  return (
    (!turn_id || turn_id === entry.turn_id) &&
    (ordinal == null || ordinal === entry.ordinal)
  )
}

export default function DesignHistoryConversation({
  taskId,
  trace,
  sourceName,
}: {
  taskId: string
  trace?: DesignJournalEvent
  sourceName: (id: string) => string
}) {
  const { t } = useTranslation()
  const history = useInfiniteQuery({
    queryKey: ["autodesign-build-history", taskId],
    queryFn: ({ pageParam }) =>
      Llm4AdAutodesignService.getTaskBuildHistory({
        taskId,
        offset: pageParam,
      }),
    initialPageParam: 0,
    getNextPageParam: (page, _, offset) =>
      page.next_offset != null && page.next_offset > offset
        ? page.next_offset
        : undefined,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const pages = history.data?.pages
  const first = pages?.[0]
  const inherited =
    !!first?.inherited ||
    !!(first?.source_task_id && first.source_task_id !== taskId)
  const source = first?.source_task_id ?? (inherited ? undefined : taskId)
  const mixed = pages?.some(
    (page: AutoDesignBuildHistory) =>
      page.source_task_id !== first?.source_task_id ||
      page.inherited !== first?.inherited,
  )
  const legacy = !!first && !inherited && !first.source_task_id
  const different =
    !!trace &&
    !!first &&
    (!source || (!!trace.task_id && trace.task_id !== source))
  const entries = useMemo(() => {
    if (mixed) return []
    const byId = new Map<string, Entry>()
    for (const page of pages?.slice().reverse() ?? [])
      for (const row of page.messages) if (visible(row)) byId.set(row.id, row)
    return Array.from(byId.values())
  }, [pages, mixed])
  const target =
    trace && hasTrace(trace) && !different
      ? entries.find((entry) => matches(entry, trace))
      : undefined
  const marker = useRef<HTMLDivElement>(null)
  const jumped = useRef(false)
  useLayoutEffect(() => {
    if (!target || jumped.current || !marker.current) return
    jumped.current = true
    marker.current.scrollIntoView({ block: "center" })
    marker.current.focus({ preventScroll: true })
  }, [target])
  // Cap automatic lookups. All earlier pages remain accessible with explicit pagination.
  const searching =
    !!trace &&
    hasTrace(trace) &&
    !target &&
    !different &&
    !mixed &&
    !history.isError &&
    history.hasNextPage &&
    (pages?.length ?? 0) < 5
  const { fetchNextPage, isFetching } = history
  useEffect(() => {
    if (searching && !isFetching) void fetchNextPage({ cancelRefetch: false })
  }, [searching, isFetching, fetchNextPage])
  if (history.isPending)
    return (
      <p className="dh-info" role="status">
        {t(`${k}.loading`)}
      </p>
    )
  if (
    (!first && unavailable(history.error)) ||
    (history.isSuccess && !entries.length && !history.hasNextPage && !mixed)
  )
    return <p className="dh-info">{t(`${k}.noConversation`)}</p>
  return (
    <div className="dh-conversation">
      {legacy && <p className="dh-notice">{t(`${k}.legacy`)}</p>}
      {inherited && (
        <p className="dh-notice">
          {t(`${k}.inherited`, {
            source: source ? sourceName(source) : t(`${k}.legacy`),
          })}
        </p>
      )}
      {(mixed || history.isError) && (
        <div className="dh-info" role="alert">
          {t(`${k}.conversationError`)}
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              history.isFetchNextPageError
                ? void fetchNextPage()
                : void history.refetch()
            }
          >
            {t(`${k}.retry`)}
          </Button>
        </div>
      )}
      {trace && first && !target && !mixed && (
        <p className="dh-info" role="status">
          {t(
            `${k}.${different ? "wrongOrigin" : searching ? "searching" : "notFound"}`,
          )}
        </p>
      )}
      {history.hasNextPage && !history.isError && !mixed && (
        <Button
          className="dh-earlier"
          variant="outline"
          size="sm"
          disabled={isFetching}
          onClick={() => void fetchNextPage({ cancelRefetch: false })}
        >
          <ChevronUp />
          {t(`${k}.${isFetching ? "loading" : "earlier"}`)}
        </Button>
      )}
      {entries.map((entry) => (
        <div
          key={entry.id}
          ref={entry === target ? marker : undefined}
          tabIndex={entry === target ? -1 : undefined}
          data-history-linked={entry === target || undefined}
        >
          {entry === target && (
            <div className="dh-linked">
              <CornerDownRight size={14} />
              {t(`${k}.linked`)}
            </div>
          )}
          <HistoricalEntry entry={entry} />
        </div>
      ))}
    </div>
  )
}
