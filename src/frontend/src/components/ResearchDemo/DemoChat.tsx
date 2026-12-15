import {
  ArrowDown,
  ArrowUpRight,
  ChevronRight,
  FileText,
  Undo2,
} from "lucide-react"
import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { AgentComposerPanel } from "@/components/AgentBridge/AgentComposerPanel"
import { AgentModelControls } from "@/components/AgentBridge/AgentModelControls"
import { AgentRuntimeProgress } from "@/components/AgentBridge/AgentRuntimeProgress"
import {
  AgentTranscript,
  type AgentTranscriptHandle,
} from "@/components/AgentBridge/AgentTranscript"
import { Button } from "@/components/ui/button"
import type { EmbeddedModelControls } from "@/hooks/useEmbeddedModelBinding"
import type { AgentMessage } from "@/lib/agentBridge"
import type { DemoHighlight, DemoPrompt } from "./DemoWorkspace"
import type { DemoSession, DemoTurn } from "./useDemoSession"
import "@/components/AgentBridge/AgentBridge.css"

/** Use stable message identities while each scripted response arrives. */
function playback(turn: DemoTurn, id: string, progress: number, zh: boolean) {
  const messages: AgentMessage[] = []
  const add = (
    part: string,
    fields: Omit<AgentMessage, "id"> & { role: string },
  ) => {
    messages.push({ id: `${id}-${part}`, turn_id: id, ...fields })
  }
  if (turn.user) add("author", { role: "user", content: turn.user })
  const thoughtEnd = turn.thought ? 0.23 : 0
  const activityEnd = turn.tools?.length || turn.delegate ? 0.6 : thoughtEnd
  if (turn.thought) {
    add("plan", {
      role: "assistant",
      kind: "thinking",
      content: turn.thought,
      status: progress < thoughtEnd ? "running" : "completed",
    })
  }
  const tools = turn.tools ?? []
  if (progress >= thoughtEnd) {
    const toolTime = (activityEnd - thoughtEnd) / Math.max(1, tools.length)
    tools.forEach((tool, index) => {
      if (progress < thoughtEnd + toolTime * index) return
      const done = progress >= thoughtEnd + toolTime * (index + 1)
      add(`tool-${index}`, {
        role: "tool",
        kind: "tool",
        tool_name: tool,
        tool_use_id: `${id}-call-${index}`,
        status: done ? "completed" : "running",
        content: done
          ? zh
            ? "示例步骤已完成"
            : "Example action complete"
          : undefined,
      })
    })
    if (turn.delegate && progress >= activityEnd * 0.82) {
      const agentId = `${id}-helper`
      const call = `${id}-launch`
      const status = progress < activityEnd ? "running" : "completed"
      const description = zh
        ? "复核晚高峰数据"
        : "Verify the evening pilot figures"
      add("launch", {
        role: "tool",
        kind: "tool",
        tool_use_id: call,
        tool_name: "Agent",
        input: { description },
        status,
        content:
          status === "completed"
            ? {
                agentId,
                status,
                content: [{ type: "text", text: turn.delegate }],
              }
            : undefined,
      })
      add("helper", {
        role: "assistant",
        kind: "agent",
        tool_use_id: call,
        task_id: agentId,
        task_type: "local_agent",
        status,
        content: description,
      })
    }
  }
  if (progress > activityEnd) {
    const fraction = Math.min(1, (progress - activityEnd) / (1 - activityEnd))
    const characters = Array.from(turn.answer)
    add("response", {
      role: "assistant",
      status: progress < 1 ? "running" : "completed",
      content:
        progress === 1
          ? turn.answer
          : characters
              .slice(0, Math.ceil(characters.length * fraction))
              .join(""),
    })
  }
  return messages
}

function Composer({
  prompt,
  hint,
  zh,
  busy,
  workspaceId,
  cancel,
}: {
  prompt?: DemoPrompt
  hint: string
  zh: boolean
  busy: boolean
  workspaceId: string
  cancel: () => void
}) {
  const inputId = useId()
  const [draft, setDraft] = useState(prompt?.text ?? "")
  const [explain, setExplain] = useState(false)
  const sendLabel = zh ? "发送示例消息" : "Send example message"
  const controls: EmbeddedModelControls = {
    metadata: {
      workspaceId,
      modelBinding: {
        provider_id: "sample",
        model_name: zh ? "示例助手" : "Demo assistant",
      },
      modelOptions: [],
      modelsLoading: false,
      modelUpdating: false,
      preferencesUpdating: false,
      conversationPreferences: { reply_language: zh ? "zh" : "en" },
      modelError: "",
      preferencesError: "",
    },
    saveSettings: async () => {},
    selectModel: noop,
    selectPreferences: noop,
    modelUpdating: false,
    preferencesUpdating: false,
  }
  const send = () => {
    if (!prompt || busy) return
    if (prompt.text.trim() !== draft.trim()) {
      setExplain(true)
      return
    }
    prompt.send()
  }
  return (
    <form
      id={`${inputId}-form`}
      className="agent-composer"
      data-active={busy || undefined}
      data-demo-target={prompt && !busy ? "send" : undefined}
      onSubmit={(event) => {
        event.preventDefault()
        send()
      }}
    >
      {explain && (
        <div className="rd-explain" role="status">
          {zh
            ? "演示只支持预设提问。自由对话请新建项目。"
            : "This example follows a script. Use a new project for your own questions."}
          <Button
            type="button"
            variant="link"
            size="sm"
            onClick={() => {
              setDraft(prompt?.text ?? "")
              setExplain(false)
            }}
          >
            <Undo2 />
            {zh ? "恢复示例" : "Restore example"}
          </Button>
        </div>
      )}
      <AgentComposerPanel
        inputId={inputId}
        value={busy ? "" : draft}
        updateDraft={(text) => {
          setDraft(text)
          setExplain(false)
        }}
        label={zh ? "示例消息" : "Example message"}
        placeholder={
          busy
            ? zh
              ? "正在播放示例回复…"
              : "Playing the example response…"
            : hint
        }
        canSend={Boolean(prompt) && !busy}
        canSendDraft={Boolean(prompt) && !busy}
        readOnly={!prompt || busy}
        sendLabel={sendLabel}
        onStop={busy ? cancel : undefined}
        controls={
          <AgentModelControls
            controls={controls}
            disabled
            onConfigureModel={noop}
            onConfigurePreferences={noop}
          />
        }
      />
    </form>
  )
}

const noop = () => {}

function Highlights({
  links,
  zh,
  onSelect,
}: {
  links: DemoHighlight[]
  zh: boolean
  onSelect: (id: string) => void
}) {
  const title = zh ? "成果导览" : "Explore the example"
  return (
    <nav className="rd-highlights" aria-label={title}>
      <h2>{title}</h2>
      {links.map((item) => (
        <button
          key={item.id}
          type="button"
          data-demo-result-link={item.id}
          aria-current={item.active ? "location" : undefined}
          aria-haspopup={item.dialog ? "dialog" : undefined}
          onClick={() => onSelect(item.id)}
        >
          <span className="rd-reference">{item.label}</span>
          <span>
            <strong>{item.title}</strong>
            <small>{item.detail}</small>
          </span>
          {item.dialog ? <ArrowUpRight /> : <ChevronRight />}
        </button>
      ))}
    </nav>
  )
}

export default function DemoChat<S extends object>({
  demo,
  complete,
  prompt,
  summary,
  highlights,
  onArtifact,
}: {
  demo: DemoSession<S>
  complete: boolean
  prompt?: DemoPrompt
  summary?: DemoTurn
  highlights?: DemoHighlight[]
  onArtifact?: (id: string) => void
}) {
  const { turns, zh, kind, busy, pendingTurn, progress } = demo
  const viewport = useRef<HTMLDivElement>(null)
  const transcript = useRef<AgentTranscriptHandle>(null)
  const [following, setFollowing] = useState(true)
  const browsing = Boolean(highlights?.length)
  const follow = following && !browsing
  const ready = zh ? "示例助手" : "Demo assistant"
  const hint = demo.results
    ? zh
      ? "从示例结果中选择一项，查看对应内容。"
      : "Choose a highlight to explore the example."
    : complete
      ? zh
        ? "示例已完成。你可以回看过程，或重新体验。"
        : "Example complete. Revisit a step or start again."
      : demo.paused
        ? zh
          ? "引导已暂停。点击继续引导即可查看下一步。"
          : "The guide is paused. Resume it to see the next step."
        : zh
          ? "请按高亮提示继续体验。"
          : "Follow the highlighted action to continue this example."
  const welcome =
    kind === "proposal"
      ? zh
        ? "从配送团队的研究想法出发，试着确定一个可以测量的目标。我会把每次确认的内容整理进示例申请书。"
        : "Let's turn a delivery team's idea into a measurable research goal. I’ll record each decision in the example proposal."
      : zh
        ? "我会把每位审稿人的问题与论文原文放在一起。你可以逐条检查证据、修改回复，再决定何时汇总。"
        : "I’ll pair reviewer comments with passages in the paper. Inspect the evidence, revise each answer and decide when to assemble the responses."
  const start = summary ?? { user: "", answer: welcome }
  const settled = useMemo(
    () => turns.flatMap((turn, i) => playback(turn, `demo-${i}`, 1, zh)),
    [turns, zh],
  )
  const current = `demo-${turns.length}`
  const messages = pendingTurn
    ? settled.concat(playback(pendingTurn, current, progress, zh))
    : settled.length
      ? settled
      : playback(start, "demo-intro", 1, zh)
  const output = (turns[turns.length - 1] ?? start).artifact
  const latest = useCallback(() => {
    transcript.current?.releaseReadingDisclosures()
    setFollowing(true)
    transcript.current?.scrollToLatest()
  }, [])
  const read = () => {
    const el = viewport.current
    if (!browsing && el && el.scrollHeight - el.clientHeight > 2)
      setFollowing(false)
  }
  useLayoutEffect(() => {
    if (browsing) transcript.current?.scrollToStart()
    else if (busy || !turns.length) latest()
  }, [busy, browsing, latest, turns.length])

  return (
    <div className="agent-bridge" data-testid="demo-chat">
      <div className="agent-history-wrap">
        <div
          className="agent-history"
          role="log"
          aria-label={ready}
          aria-live="off"
          ref={viewport}
          onTouchMove={read}
          onKeyDown={(e) => {
            if (["PageUp", "Home", "ArrowUp"].includes(e.key)) read()
          }}
          onWheel={(e) => {
            if (e.deltaY < 0) {
              read()
              transcript.current?.retainReadingDisclosures(e.target)
            }
          }}
          onScroll={(e) => {
            const el = e.currentTarget
            if (el.scrollHeight - el.scrollTop - el.clientHeight <= 2)
              setFollowing(true)
          }}
        >
          <div className="agent-history-content">
            <AgentTranscript
              ref={transcript}
              messages={messages}
              viewportRef={viewport}
              isFollowingBottom={() => follow}
              followingBottom={follow}
              onProgrammaticScroll={noop}
              activeTurnId={busy ? current : undefined}
              canEdit={false}
              onEdit={noop}
              onOpenArtifact={onArtifact ?? noop}
              onReadingIntent={read}
              tailContent={
                busy ? (
                  <AgentRuntimeProgress
                    fallback={zh ? "正在播放示例" : "Playing example"}
                  />
                ) : highlights?.length && onArtifact ? (
                  <Highlights
                    links={highlights}
                    zh={zh}
                    onSelect={onArtifact}
                  />
                ) : output && onArtifact ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onArtifact(output)}
                  >
                    <FileText />
                    {zh ? "查看成果" : "View result"}
                  </Button>
                ) : null
              }
            />
          </div>
        </div>
        {!following && !browsing && (
          <Button
            size="sm"
            variant="outline"
            className="rd-latest"
            onClick={latest}
          >
            <ArrowDown />
            {zh ? "最新消息" : "Latest"}
          </Button>
        )}
      </div>
      <div className="agent-footer">
        <Composer
          key={String(busy) + (prompt?.text ?? "")}
          hint={hint}
          prompt={prompt}
          workspaceId={demo.workspaceId}
          cancel={demo.back}
          busy={busy}
          zh={zh}
        />
        <p className="agent-composer-hint">
          {zh ? "模拟对话 · 不消耗额度" : "Simulated chat · No credits used"}
        </p>
      </div>
    </div>
  )
}
