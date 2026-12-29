import { Bot, Brain, Check, Copy, Pencil, SquareTerminal } from "lucide-react"
import { type ReactNode, useId, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import Markdown from "react-markdown"
import { AgentErrorNotice } from "@/components/AgentBridge/AgentErrorNotice"
import { AgentExecutionBadge } from "@/components/AgentBridge/AgentExecutionBadge"
import {
  type AgentAnswerHandler,
  AgentInteractionCard,
} from "@/components/AgentBridge/AgentInteractionCard"
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning"
import {
  Subagent,
  SubagentContent,
  SubagentTrigger,
} from "@/components/ai-elements/subagent"
import { Tool, ToolContent, ToolHeader } from "@/components/ai-elements/tool"
import {
  MARKDOWN_REHYPE_PLUGINS,
  MARKDOWN_REMARK_PLUGINS,
  makeMarkdownComponents,
} from "@/components/markdown/markdownComponents"
import { Badge } from "@/components/ui/badge"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Button } from "@/components/ui/button"
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockHeader,
  CodeBlockTitle,
} from "@/components/ui/code-block"
import {
  Message,
  MessageContent,
  MessageFooter,
  MessageHeader,
} from "@/components/ui/message"
import {
  Trace,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace"
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard"
import { useHljsTheme } from "@/hooks/useHljsTheme"
import type { AgentMessage } from "@/lib/agentBridge"
import { cn } from "@/lib/utils"
import {
  type AgentElementNode,
  type AgentTaskElement,
  type AgentToolCall,
  type AgentToolCallElement,
  agentToolCallElement,
  elementExpansionKeys,
} from "./agentElementsModel"
import {
  agentExecutionState,
  summarizeAgentExecutionStates,
} from "./agentExecutionState"
import {
  agentContentText,
  isBlankAgentAssistantProse,
  sanitizeAgentErrorText,
  workspaceArtifactPath,
} from "./agentPresentation"
import { toolFailureGroups, toolFailureReason } from "./agentToolFailures"
import { agentTaskKind, agentToolLabel } from "./agentToolLabels"
import "./AgentTrace.css"

function MessageMarkdown({
  content,
  streaming,
  onOpenArtifact,
}: {
  content: string
  streaming: boolean
  onOpenArtifact: (path: string) => void
}) {
  useHljsTheme()
  const id = useId()
  const components = useMemo(
    () => ({
      ...makeMarkdownComponents(id, { streaming }),
      a: ({
        href,
        children,
      }: {
        href?: string
        children?: React.ReactNode
      }) => {
        const path = workspaceArtifactPath(href)
        if (path)
          return (
            <button
              type="button"
              className="agent-artifact-link"
              onClick={() => onOpenArtifact(path)}
            >
              {children}
            </button>
          )
        if (href && /^(https?:|mailto:)/i.test(href))
          return (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          )
        return <span>{children}</span>
      },
      img: ({ alt }: { alt?: string }) => <span>{alt}</span>,
    }),
    [id, streaming, onOpenArtifact],
  )
  return (
    <div className="agent-markdown prose prose-sm dark:prose-invert max-w-none break-words prose-p:my-2 prose-headings:text-foreground prose-pre:bg-transparent prose-pre:p-0">
      <Markdown
        remarkPlugins={MARKDOWN_REMARK_PLUGINS}
        rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
        components={components}
      >
        {content}
      </Markdown>
    </div>
  )
}

function CopyMessage({ content }: { content: string }) {
  const { t } = useTranslation()
  const [, copy] = useCopyToClipboard()
  const [copied, setCopied] = useState(false)
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={t(copied ? "agentBridge.copied" : "agentBridge.copy")}
      onClick={async () => {
        const ok = await copy(content)
        setCopied(ok)
        if (ok) window.setTimeout(() => setCopied(false), 1800)
      }}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
    </Button>
  )
}

function DataBlock({
  value,
  title,
  failed = false,
}: {
  value: unknown
  title: string
  failed?: boolean
}) {
  const content = agentContentText(value)
  if (!content) return null
  return (
    <CodeBlock size="sm" variant={failed ? "destructive" : "default"}>
      <CodeBlockHeader>
        <CodeBlockTitle>{title}</CodeBlockTitle>
        <CodeBlockActions>
          <CopyMessage content={content} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent wrap className="max-h-64">
        {content}
      </CodeBlockContent>
    </CodeBlock>
  )
}

/** Register real member identities only when their controlled content is mounted. */
function Member({
  ids,
  children,
  prefix = "member",
}: {
  ids: string[]
  children: ReactNode
  prefix?: string
}) {
  return (
    <div data-message-id={`${prefix}:${ids[0]}`} data-agent-member={ids[0]}>
      {ids.slice(1).map((id) => (
        <div key={id} data-message-id={`${prefix}:${id}`} className="h-0" />
      ))}
      {children}
    </div>
  )
}

export type AgentElementViewProps = {
  node: AgentElementNode
  expandedIds: ReadonlySet<string>
  openOverrides?: ReadonlyMap<string, boolean>
  onExpandedChange: (node: AgentElementNode, open: boolean) => void
  onReadingIntent?: () => void
  activeTurnId?: string
  canEdit: boolean
  onEdit: (message: AgentMessage) => void
  onOpenArtifact: (path: string) => void
  onAnswer?: AgentAnswerHandler
  editingMessageId?: string
  editingContent?: ReactNode
}

export function AgentMessageView({
  message,
  activeTurnId,
  canEdit,
  onEdit,
  onOpenArtifact,
  editingMessageId,
  editingContent,
}: Omit<AgentElementViewProps, "node" | "expandedIds" | "onExpandedChange"> & {
  message: AgentMessage
}) {
  const { t } = useTranslation()
  const text = agentContentText(message.content)
  if (message.kind === "error")
    return (
      <article
        className="agent-message"
        data-role={message.role}
        data-kind="error"
        data-message-id={message.id}
      >
        <AgentErrorNotice
          detail={message.error_detail}
          replayed={message.replayedError === true}
          technicalDetail={text}
          occurredAt={message.timestamp ?? message.created_at}
          passive
          className="border-0 bg-transparent p-0"
        />
      </article>
    )
  const user = message.role === "user"
  const pendingState =
    user &&
    (message.pending_send_state === "preparing" ||
      message.pending_send_state === "sending" ||
      message.pending_send_state === "unconfirmed")
      ? message.pending_send_state
      : undefined
  const editing =
    user && editingMessageId === message.id && editingContent != null
  if (!editing && (!text || isBlankAgentAssistantProse(message))) return null
  return (
    <Message
      align={user ? "end" : "start"}
      className="agent-message"
      data-role={message.role}
      data-kind={message.kind}
      data-message-id={message.id}
      data-agent-pending-turn={pendingState ? message.turn_id : undefined}
      data-agent-send-state={pendingState}
    >
      <MessageContent>
        <MessageHeader>
          {t(
            user
              ? "agentBridge.you"
              : message.role === "system"
                ? "agentBridge.system"
                : "agentBridge.assistant",
          )}
        </MessageHeader>
        {editing ? (
          editingContent
        ) : (
          <Bubble
            variant={user ? "outline" : "ghost"}
            align={user ? "end" : "start"}
          >
            <BubbleContent>
              <MessageMarkdown
                content={text}
                streaming={Boolean(
                  activeTurnId && message.turn_id === activeTurnId,
                )}
                onOpenArtifact={onOpenArtifact}
              />
            </BubbleContent>
          </Bubble>
        )}
        {!editing && (
          <MessageFooter>
            <div className="agent-message-actions">
              <CopyMessage content={text} />
              {user && !pendingState && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={!canEdit}
                  aria-label={t("agentBridge.editMessage")}
                  onClick={() => onEdit(message)}
                >
                  <Pencil aria-hidden="true" />
                </Button>
              )}
            </div>
            {pendingState && (
              <span className="agent-pending-send" role="status">
                <span
                  className="agent-active-dot"
                  data-agent-activity={
                    pendingState === "unconfirmed" ? "unconfirmed" : "running"
                  }
                  aria-hidden="true"
                />
                {t(
                  pendingState === "unconfirmed"
                    ? "agentBridge.sendFeedback.unconfirmed"
                    : "agentBridge.sendFeedback.sending",
                )}
              </span>
            )}
          </MessageFooter>
        )}
      </MessageContent>
    </Message>
  )
}

function ToolDetails({ call }: { call: AgentToolCall }) {
  const { t } = useTranslation()
  const reason = toolFailureReason(call)
  const safe = (value: unknown) =>
    reason ? sanitizeAgentErrorText(agentContentText(value)) : value
  const details = (
    <>
      <dl className="agent-trace-metadata">
        <dt>{t("agentBridge.elements.toolName")}</dt>
        <dd className="break-words">{call.name}</dd>
        {call.callId && (
          <>
            <dt>{t("agentBridge.elements.callId")}</dt>
            <dd className="break-words">{call.callId}</dd>
          </>
        )}
      </dl>
      {call.analysis?.script ? (
        <DataBlock
          title={t("autodesign.scripts.script")}
          value={safe(call.analysis.script)}
        />
      ) : (
        call.input != null && (
          <DataBlock title={t("agentBridge.input")} value={safe(call.input)} />
        )
      )}
      <DataBlock
        title={t("agentBridge.output")}
        value={safe(call.content)}
        failed={Boolean(reason)}
      />
    </>
  )
  return (
    <div
      className="agent-activity-entry flex min-w-0 flex-col gap-2"
      data-agent-call-content=""
    >
      {reason ? (
        <>
          <p className="agent-failure-explanation">
            {t(`agentBridge.toolFailures.${reason}.title`)} ·{" "}
            {t(`agentBridge.toolFailures.${reason}.hint`)}
          </p>
          <details className="agent-failure-details">
            <summary>{t("agentBridge.errors.details")}</summary>
            <div className="flex min-w-0 flex-col gap-2 pt-2">{details}</div>
          </details>
        </>
      ) : (
        details
      )}
    </div>
  )
}

const traceStatus = (status: string | undefined) =>
  agentExecutionState(status) === "failed"
    ? "error"
    : status === "running"
      ? "running"
      : undefined

function openOverrideFor(props: AgentElementViewProps) {
  const expansionKeys = new Set(elementExpansionKeys(props.node))
  let override = [...expansionKeys].some((id) => props.expandedIds.has(id))
    ? true
    : undefined
  for (const [id, value] of props.openOverrides ?? [])
    if (expansionKeys.has(id)) override = value
  return override
}

function toolInputSummary(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return
  const fields = input as Record<string, unknown>
  for (const field of [
    "file_path",
    "path",
    "query",
    "pattern",
    "command",
    "url",
  ]) {
    const value = fields[field]
    if (typeof value !== "string") continue
    const line = value.split(/\r?\n/, 1)[0].trim()
    if (
      line &&
      !/\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/i.test(line)
    )
      return line
  }
}

function ScriptSummary({ call }: { call: AgentToolCall }) {
  const { t } = useTranslation()
  const info = call.analysis
  if (!info) return null
  const duration = info.durationMs
  const summary = [
    info.timedOut && t("autodesign.scripts.states.timed_out"),
    info.cached && t("autodesign.scripts.cached"),
    duration !== undefined &&
      (duration < 1000
        ? `${Math.round(duration)} ms`
        : t("autodesign.resultsStudio.seconds", {
            value: (duration / 1000).toFixed(1),
          })),
    info.label,
  ]
    .filter(Boolean)
    .join(" · ")
  return summary ? (
    <span className="agent-trace-input-summary" title={summary}>
      {" "}
      · {summary}
    </span>
  ) : null
}

function ToolCallView(
  props: AgentElementViewProps & { node: AgentToolCallElement },
) {
  const { t } = useTranslation()
  const { node, onExpandedChange, onReadingIntent } = props
  const { call } = node
  const summary =
    agentExecutionState(call.status) === "failed"
      ? undefined
      : toolInputSummary(call.input)
  const override = openOverrideFor(props)
  return (
    <Trace className="agent-trace">
      <Member ids={call.messageIds}>
        <Tool
          className="agent-activity agent-trace-call"
          data-agent-element-id={`${node.kind}:${node.id}`}
          data-agent-call={call.id}
          data-kind="tool"
          data-tool-call-id={call.callId ?? call.id}
          data-tool-name={call.name}
          running={call.status === "running"}
          autoOpen={false}
          openOverride={override}
          onOpenChange={(next) => onExpandedChange(node, next)}
        >
          <ToolHeader
            className="agent-execution-heading"
            data-agent-call-trigger=""
            data-agent-disclosure=""
            title={call.name}
            onClick={() => onReadingIntent?.()}
          >
            <TraceLine status={traceStatus(call.status)}>
              <TraceIcon>
                <SquareTerminal />
              </TraceIcon>
              <TraceTitle>
                <span>{agentToolLabel(call.name, t)}</span>
                {call.analysis && <ScriptSummary call={call} />}
                {summary && (
                  <span className="agent-trace-input-summary" title={summary}>
                    {" "}
                    · {summary}
                  </span>
                )}
              </TraceTitle>
              <TraceDescription>
                <AgentExecutionBadge status={call.status} />
              </TraceDescription>
            </TraceLine>
          </ToolHeader>
          <ToolContent className="agent-activity-body agent-trace-call-content">
            <ToolDetails call={call} />
          </ToolContent>
        </Tool>
      </Member>
    </Trace>
  )
}

function FailureGroup({
  nodes,
  reason,
  view,
  children,
}: {
  nodes: AgentElementNode[]
  reason: NonNullable<ReturnType<typeof toolFailureReason>>
  view: AgentElementViewProps
  children: ReactNode
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(() =>
    nodes.some((node) => openOverrideFor({ ...view, node })),
  )
  return (
    <Tool
      running={false}
      openOverride={open}
      onOpenChange={setOpen}
      className="agent-activity agent-failure-group"
      data-agent-failure-group={reason}
      data-failure-count={nodes.length}
    >
      <ToolHeader
        className="agent-execution-heading"
        data-agent-disclosure=""
        onClick={() => view.onReadingIntent?.()}
      >
        <TraceLine>
          <TraceTitle>
            {t(`agentBridge.toolFailures.${reason}.title`)}
          </TraceTitle>
          <TraceDescription>
            <AgentExecutionBadge status="failed" count={nodes.length} />
          </TraceDescription>
        </TraceLine>
      </ToolHeader>
      <ToolContent className="agent-activity-body">
        <p className="agent-failure-explanation">
          {t(`agentBridge.toolFailures.${reason}.hint`)}
        </p>
        {children}
      </ToolContent>
    </Tool>
  )
}

function ActivitySequence({
  nodes,
  view,
  nested = false,
}: {
  nodes: AgentElementNode[]
  view: AgentElementViewProps
  nested?: boolean
}) {
  function render(node: AgentElementNode) {
    const child = <AgentElementView {...view} node={node} key={node.id} />
    if (!nested) return child
    return (
      <Member
        key={node.id}
        ids={
          node.kind === "task" || !node.messageIds.length
            ? [node.id]
            : node.messageIds
        }
        prefix="nested"
      >
        {child}
      </Member>
    )
  }
  return toolFailureGroups(nodes).map((group) =>
    group.reason && group.nodes.length > 1 ? (
      <FailureGroup
        key={group.nodes[0].id}
        reason={group.reason}
        nodes={group.nodes}
        view={view}
      >
        {group.nodes.map(render)}
      </FailureGroup>
    ) : (
      render(group.nodes[0])
    ),
  )
}

export function AgentElementView(props: AgentElementViewProps) {
  const { t } = useTranslation()
  const { node, onExpandedChange, onReadingIntent } = props
  if (node.kind === "message")
    return <AgentMessageView {...props} message={node.message} />
  if (node.kind === "interaction")
    return (
      <div
        className="agent-trace-interaction"
        data-interaction-owner={node.ownerLabel}
      >
        {node.ownerLabel && (
          <Badge
            variant="outline"
            className="agent-trace-owner"
            title={node.ownerLabel}
          >
            {t("agentBridge.trace.owner", { owner: node.ownerLabel })}
          </Badge>
        )}
        <AgentInteractionCard
          interaction={node.interaction}
          onAnswer={props.onAnswer}
        />
      </div>
    )
  if (node.kind === "tool") return <ToolCallView {...props} node={node} />
  const openOverride = openOverrideFor(props)
  const summary =
    node.kind === "tools"
      ? summarizeAgentExecutionStates(node.calls.map((call) => call.status))
      : node.kind === "reasoning"
        ? summarizeAgentExecutionStates(
            node.messages.map((message) => message.status),
          )
        : undefined
  const status =
    node.kind === "task"
      ? node.message.status
      : node.kind === "reasoning" && node.messages.length === 1
        ? node.messages[0].status
        : summary?.status
  const running = status === "running"
  const taskPresentation = node.kind === "task" ? node.presentation : undefined
  const taskKind =
    node.kind === "task"
      ? (taskPresentation?.kind ?? agentTaskKind(node.taskType))
      : undefined
  const stepCount =
    node.kind === "task"
      ? node.children.reduce(
          (count, child) =>
            count +
            (child.kind === "tool"
              ? 1
              : child.kind === "tools"
                ? child.calls.length
                : child.kind === "task"
                  ? 1
                  : 0),
          0,
        )
      : 0
  const hasDetails =
    node.kind !== "task" ||
    !!node.launch ||
    node.children.length > 0 ||
    !!taskPresentation?.result
  const Activity =
    node.kind === "reasoning"
      ? Reasoning
      : node.kind === "tools"
        ? Tool
        : Subagent
  const ActivityTrigger =
    node.kind === "reasoning"
      ? ReasoningTrigger
      : node.kind === "tools"
        ? ToolHeader
        : SubagentTrigger
  const ActivityContent =
    node.kind === "reasoning"
      ? ReasoningContent
      : node.kind === "tools"
        ? ToolContent
        : SubagentContent
  const Header = hasDetails ? ActivityTrigger : "div"
  const exceptionStates = [
    "failed",
    "interrupted",
    "stopped",
    "cancelled",
    "denied",
  ] as const
  let title: string
  if (node.kind === "reasoning")
    title = t(
      status === "running"
        ? "agentBridge.elements.thinking"
        : "agentBridge.elements.thought",
    )
  else if (node.kind === "task")
    title = t(`agentBridge.elements.taskTypes.${taskKind}`)
  else
    title =
      node.calls.length === 1
        ? agentToolLabel(node.calls[0].name, t)
        : t("agentBridge.elements.toolCalls", { count: node.calls.length })
  return (
    <Trace className="agent-trace">
      <Activity
        data-agent-element-id={`${node.kind}:${node.id}`}
        className={cn("agent-activity", {
          "agent-trace-run": node.kind === "tools",
          "agent-trace-task": node.kind === "task",
          "agent-subagent-card": node.kind === "task",
          "agent-trace-thought": node.kind === "reasoning",
        })}
        data-agent-run={node.kind === "tools" ? node.id : undefined}
        data-call-count={node.kind === "tools" ? node.calls.length : undefined}
        data-task-id={node.kind === "task" ? node.taskId : undefined}
        data-task-type={node.kind === "task" ? node.taskType : undefined}
        data-kind-source={taskPresentation?.kindSource}
        data-task-kind={taskKind}
        data-kind={
          node.kind === "reasoning"
            ? "thinking"
            : node.kind === "task"
              ? "agent"
              : "tool-run"
        }
        running={hasDetails && running}
        openOverride={hasDetails ? openOverride : false}
        onOpenChange={(next) => onExpandedChange(node, next)}
      >
        <Header
          className={cn("agent-execution-heading", {
            "agent-subagent-heading": node.kind === "task",
          })}
          data-agent-disclosure={hasDetails ? "" : undefined}
          data-agent-run-trigger={node.kind === "tools" ? "" : undefined}
          onClick={hasDetails ? () => onReadingIntent?.() : undefined}
        >
          <TraceLine
            status={node.kind === "reasoning" ? undefined : traceStatus(status)}
          >
            <TraceIcon>
              {node.kind === "reasoning" ? (
                <Brain />
              ) : node.kind === "task" && taskKind !== "background" ? (
                <Bot />
              ) : (
                <SquareTerminal />
              )}
            </TraceIcon>
            <TraceTitle>
              {title}
              {node.kind === "tools" &&
                node.calls.length === 1 &&
                node.calls[0].analysis && (
                  <ScriptSummary call={node.calls[0]} />
                )}
            </TraceTitle>
            {node.kind !== "reasoning" && (
              <TraceDescription>
                {stepCount > 0 && (
                  <span
                    className="agent-subagent-step-count"
                    data-agent-task-step-count={stepCount}
                  >
                    {t("agentBridge.subagentDetails.steps", {
                      count: stepCount,
                      defaultValue: `${stepCount} steps`,
                    })}
                  </span>
                )}
                {node.kind === "tools" &&
                  exceptionStates.map((state) => {
                    const count = summary?.counts.get(state) ?? 0
                    return state !== status && count > 0 ? (
                      <AgentExecutionBadge
                        key={state}
                        status={state}
                        count={count}
                      />
                    ) : null
                  })}
                <AgentExecutionBadge status={status} />
              </TraceDescription>
            )}
          </TraceLine>
          {!hasDetails && (
            <span
              aria-hidden="true"
              className="agent-execution-chevron-space"
            />
          )}
        </Header>
        {taskPresentation?.brief && (
          <div
            className="agent-subagent-brief"
            data-agent-task-brief=""
            data-brief-source={taskPresentation.brief.source}
          >
            <MessageMarkdown
              content={taskPresentation.brief.text}
              streaming={false}
              onOpenArtifact={props.onOpenArtifact}
            />
            <CopyMessage content={taskPresentation.brief.text} />
          </div>
        )}
        {node.kind === "task" &&
          taskPresentation?.brief &&
          !hasDetails &&
          [
            "completed",
            "failed",
            "error",
            "cancelled",
            "stopped",
            "interrupted",
          ].includes(status ?? "") && (
            <p className="agent-subagent-unavailable">
              {t("agentBridge.subagentDetails.resultUnavailable", {
                defaultValue:
                  "The loaded history does not contain a full result.",
              })}
            </p>
          )}
        {hasDetails && (
          <ActivityContent
            className={
              node.kind === "tools"
                ? "agent-trace-run-content"
                : node.kind === "task"
                  ? "agent-activity-body agent-subagent-body"
                  : "agent-activity-body"
            }
          >
            {node.kind === "reasoning" ? (
              node.messages.map((message) => (
                <Member key={message.id} ids={[message.id]}>
                  <MessageMarkdown
                    content={agentContentText(message.content)}
                    streaming={message.status === "running"}
                    onOpenArtifact={props.onOpenArtifact}
                  />
                  <CopyMessage content={agentContentText(message.content)} />
                </Member>
              ))
            ) : node.kind === "tools" ? (
              <Trace className="agent-trace-list" data-agent-run-content="">
                <ActivitySequence
                  nodes={node.calls.map(agentToolCallElement)}
                  view={props}
                />
              </Trace>
            ) : (
              <TaskDetails {...props} node={node} />
            )}
          </ActivityContent>
        )}
      </Activity>
    </Trace>
  )
}

function TaskDetails(
  props: AgentElementViewProps & { node: AgentTaskElement },
) {
  const { t } = useTranslation()
  const { node } = props
  const [resultFirst] = useState(() => Boolean(node.presentation?.result))
  const result = node.presentation?.result ? (
    <section
      className="agent-trace-task-result"
      data-agent-task-result=""
      data-result-source={node.presentation.result.source}
    >
      <div className="agent-subagent-result-heading">
        <span className="agent-subagent-section-label">
          {t("agentBridge.subagentDetails.result", { defaultValue: "Result" })}
        </span>
        <span className="agent-subagent-result-source">
          {t("agentBridge.subagentDetails.resultSource", {
            defaultValue: "Agent response",
          })}
        </span>
        <CopyMessage content={node.presentation.result.text} />
      </div>
      <MessageMarkdown
        content={node.presentation.result.text}
        streaming={false}
        onOpenArtifact={props.onOpenArtifact}
      />
    </section>
  ) : null
  return (
    <>
      {resultFirst && result}
      {(node.launch || node.children.length > 0) && (
        <section
          className="agent-subagent-execution"
          data-agent-task-execution=""
        >
          <span className="agent-subagent-section-label">
            {t("agentBridge.subagentDetails.execution", {
              defaultValue: "Linked activity",
            })}
          </span>
          <Trace className="agent-trace-list">
            {node.launch && (
              <AgentElementView
                {...props}
                node={agentToolCallElement(node.launch)}
              />
            )}
            <ActivitySequence nodes={node.children} view={props} nested />
          </Trace>
        </section>
      )}
      {!resultFirst && result}
    </>
  )
}
