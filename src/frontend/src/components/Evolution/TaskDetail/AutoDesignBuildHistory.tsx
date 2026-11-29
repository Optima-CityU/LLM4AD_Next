import { useInfiniteQuery } from "@tanstack/react-query"
import { useId } from "react"
import { useTranslation } from "react-i18next"
import Markdown from "react-markdown"

import type { AutoDesignBuildMessage, AutoDesignBuildTool } from "@/client"
import { Llm4AdAutodesignService } from "@/client"
import {
  CollabToolCard,
  type CollabToolCall,
} from "@/components/AutoResearch/CollabToolCard"
import { CollabToolGroup } from "@/components/AutoResearch/CollabToolGroup"
import { groupConsecutiveCollabTools } from "@/components/AutoResearch/collabToolGrouping"
import {
  MARKDOWN_REHYPE_PLUGINS,
  MARKDOWN_REMARK_PLUGINS,
  makeMarkdownComponents,
} from "@/components/markdown/markdownComponents"
import PaperRegionDiff from "@/components/Paper/PaperRegionDiff"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"

type BuildEntry = AutoDesignBuildMessage | AutoDesignBuildTool

function toToolCall(entry: AutoDesignBuildTool): CollabToolCall {
  return {
    id: entry.id,
    name: entry.name,
    done: true,
    input: entry.input ?? null,
    inputRaw: "",
    output: entry.output ?? "",
    state: entry.failed ? "error" : "",
  }
}

function BuildTool({
  entry,
  diagramId,
}: {
  entry: AutoDesignBuildTool
  diagramId: string
}) {
  const { t } = useTranslation()
  const input = entry.input as Record<string, unknown> | null | undefined
  const before = input?.old_string
  const after = input?.new_string
  const inputContent =
    typeof before === "string" && typeof after === "string" ? (
      <div className="mt-1 space-y-2">
        <PaperRegionDiff original={before} replacement={after} />
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">
            {t("evolution.aiBuildHistoryRawInput")}
          </summary>
          <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            {JSON.stringify(input, null, 2)}
          </pre>
        </details>
      </div>
    ) : undefined

  return (
    <CollabToolCard
      call={toToolCall(entry)}
      inputContent={inputContent}
      showFullInput
    >
      {entry.output == null && (
        <p className="text-xs text-muted-foreground">
          {t("evolution.aiBuildHistoryNoToolResult")}
        </p>
      )}
      {!!entry.activity?.length && (
        <div className="space-y-2 pt-2">
          <p className="font-medium text-muted-foreground">
            {t("evolution.aiBuildHistorySubagent")}
          </p>
          <BuildTranscript entries={entry.activity} diagramId={diagramId} />
        </div>
      )}
    </CollabToolCard>
  )
}

function BuildTranscript({
  entries,
  diagramId,
}: {
  entries: BuildEntry[]
  diagramId: string
}) {
  const { t } = useTranslation()
  const grouped = groupConsecutiveCollabTools(entries, (entry) =>
    entry.kind === "tool_use" ? entry.name : null,
  )
  return grouped.map((row) => {
    if (row.kind === "group") {
      const tools = row.items.filter((entry) => entry.kind === "tool_use")
      return (
        <CollabToolGroup
          key={row.items[0].id}
          calls={tools.map(toToolCall)}
          renderCall={(call, index) => (
            <BuildTool
              key={call.id}
              entry={tools[index]}
              diagramId={diagramId}
            />
          )}
        />
      )
    }

    const entry = row.item
    if (entry.kind === "tool_use") {
      return <BuildTool key={entry.id} entry={entry} diagramId={diagramId} />
    }
    const label =
      entry.kind === "error"
        ? "evolution.aiBuildHistoryError"
        : entry.kind === "tool_result"
          ? "autoResearch.collab.toolOutput"
          : entry.role === "user"
            ? "evolution.aiBuildHistoryUser"
            : "evolution.aiBuildHistoryAssistant"
    return (
      <article
        key={entry.id}
        className={cn(
          "min-w-0 space-y-2 rounded-lg border px-4 py-3",
          entry.kind === "error" && "border-destructive/40 bg-destructive/5",
        )}
      >
        <p className="text-sm font-medium">{t(label)}</p>
        {entry.content && (
          <div className="min-w-0 break-words text-sm leading-relaxed">
            {entry.kind === "text" ? (
              <Markdown
                remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                components={makeMarkdownComponents(`${diagramId}-${entry.id}`)}
              >
                {entry.content}
              </Markdown>
            ) : (
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">
                {entry.content}
              </pre>
            )}
          </div>
        )}
        {!!entry.attachments?.length && (
          <ul className="flex flex-wrap gap-2">
            {entry.attachments.map((name, index) => (
              <li key={`${name}-${index}`} className="min-w-0">
                <Badge variant="outline" className="max-w-full truncate">
                  {name}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </article>
    )
  })
}

export default function AutoDesignBuildHistory({
  taskId,
  onClose,
}: {
  taskId: string
  onClose: () => void
}) {
  const { t } = useTranslation()
  const diagramId = useId()
  const history = useInfiniteQuery({
    queryKey: ["autodesign-build-history", taskId],
    queryFn: ({ pageParam }) =>
      Llm4AdAutodesignService.getTaskBuildHistory({
        taskId,
        offset: pageParam,
      }),
    initialPageParam: 0,
    getNextPageParam: (page) => page.next_offset ?? undefined,
  })
  const messages =
    history.data?.pages
      .slice()
      .reverse()
      .flatMap((page) => page.messages) ?? []

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("evolution.aiBuildHistory")}</DialogTitle>
          <DialogDescription>
            {t("evolution.aiBuildHistoryDesc")}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain pr-2">
          {history.isPending && (
            <p role="status" className="text-sm text-muted-foreground">
              {t("common.loading")}
            </p>
          )}
          {history.isError && (
            <div className="flex items-center justify-between gap-3 rounded-md border p-3">
              <p role="alert" className="text-sm">
                {t("evolution.aiBuildHistoryFailed")}
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void history.refetch()}
              >
                {t("common.retry")}
              </Button>
            </div>
          )}
          {history.hasNextPage && (
            <Button
              size="sm"
              variant="outline"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {t("evolution.aiBuildHistoryEarlier")}
            </Button>
          )}
          {history.isSuccess &&
            messages.length === 0 &&
            !history.hasNextPage && (
              <p className="text-sm text-muted-foreground">
                {t("evolution.aiBuildHistoryEmpty")}
              </p>
            )}
          <BuildTranscript entries={messages} diagramId={diagramId} />
        </div>
      </DialogContent>
    </Dialog>
  )
}
