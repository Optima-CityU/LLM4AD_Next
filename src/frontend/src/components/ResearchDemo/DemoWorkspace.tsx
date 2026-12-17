import {
  ArrowLeft,
  Check,
  ChevronDown,
  Compass,
  FastForward,
  LocateFixed,
  Pause,
  Play,
  Presentation,
  RotateCcw,
  X,
} from "lucide-react"
import { type ReactNode, useState } from "react"
import { ResearchSpotlight } from "@/components/Onboarding/DemoTourOverlay"
import ProposalWorkspaceFrame from "@/components/Paper/ProposalWorkspaceFrame"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { researchDemoRoutes } from "@/lib/researchWorkspace"
import DemoChat from "./DemoChat"
import type { DemoSession, DemoTurn } from "./useDemoSession"
import { type DemoGuide, useDemoSpotlight } from "./useDemoSpotlight"
import "./DemoWorkspace.css"

export type DemoPrompt = { text: string; send: () => void }
export type DemoHighlight = {
  id: string
  label: string
  title: string
  detail: string
  active?: boolean
  dialog?: boolean
}

type Props<S extends object> = {
  demo: DemoSession<S>
  title: string
  stages: string[]
  guide: DemoGuide
  onStage: (index: number) => void
  prompt?: DemoPrompt
  summary?: DemoTurn
  highlights?: DemoHighlight[]
  intake?: ReactNode
  onArtifact?: (id: string) => void
  children:
    | ReactNode
    | ((dismiss: (afterClose?: () => void) => void) => ReactNode)
}

/** Both exercises use one guide and one isolated conversation. */
export default function DemoWorkspace<S extends object>({
  demo,
  title,
  stages,
  guide,
  onStage,
  prompt,
  summary,
  highlights,
  intake,
  onArtifact,
  children,
}: Props<S>) {
  const { zh, kind, results, paused, busy } = demo
  const [openKey, setOpenKey] = useState<number | undefined>()
  const links = results && !demo.turns.length && !busy ? highlights : undefined
  const current = guide.step + 1
  const complete = Boolean(guide.done && !busy)
  const completeLabel = zh ? "示例已完成" : "Example complete"
  const pause = () => demo.pause(true)
  const { anchor, locate } = useDemoSpotlight(guide, !paused && !busy, pause)
  const mode = kind === "proposal" ? "proposal" : "manuscript"
  const back = `/papers?mode=${mode}`
  const guideLink = researchDemoRoutes[mode]
  const restart = () => {
    demo.restart()
    setOpenKey(undefined)
  }
  const visit = (index: number) => onStage(index)
  const resetLabel = results
    ? zh
      ? "还原示例"
      : "Restore example"
    : zh
      ? "重新体验"
      : "Restart"
  const pauseLabel = paused
    ? zh
      ? "继续引导"
      : "Resume guide"
    : zh
      ? "自由探索"
      : "Explore freely"
  const prev = zh ? "上一步" : "Previous action"
  const exit = zh ? "退出示例" : "Exit demo"
  const skipLabel = zh ? "跳过等待" : "Skip wait"
  const jumpLabel = zh ? "定位操作" : "Locate action"
  const reveal = () => setOpenKey((key) => (key ?? 0) + 1)
  const move = anchor?.transition
  const openTitle = zh ? "打开工作区" : "Open the workspace"
  const transitionTitle =
    move === "open" ? openTitle : zh ? "返回对话" : "Return to chat"
  const paneName =
    anchor?.element.textContent?.trim() ||
    anchor?.element.getAttribute("aria-label")
  const transitionBody =
    move === "open"
      ? zh
        ? `点击「${paneName}」，然后${guide.title}。`
        : `Select “${paneName}” to continue. Next up, ${guide.title}.`
      : zh
        ? "关闭侧栏，回到助手对话中继续。"
        : "Close the panel to continue in the conversation."
  const practice = (
    <div data-demo-chat="" className="rd-chat">
      {intake && !busy ? (
        intake
      ) : (
        <DemoChat
          demo={demo}
          complete={complete}
          prompt={prompt}
          summary={summary}
          highlights={links}
          onArtifact={
            onArtifact &&
            ((id) => {
              if (!links?.some((link) => link.id === id && link.dialog))
                reveal()
              onArtifact(id)
            })
          }
        />
      )}
    </div>
  )

  return (
    <div
      className="research-demo"
      data-testid="demo-workspace"
      data-kind={kind}
      data-view={results ? "result" : "guide"}
    >
      <div className="rd-toolbar" data-demo-toolbar="">
        <span className="rd-badge">
          <Presentation />
          {zh ? "模拟演示" : "Demo"}
        </span>
        <strong className="rd-title" title={title}>
          {title}
        </strong>
        <div className="rd-nav">
          <Button
            size="icon-sm"
            variant="ghost"
            data-testid="demo-back"
            disabled={!demo.canBack}
            onClick={demo.back}
            title={prev}
            aria-label={prev}
          >
            <ArrowLeft />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                className="rd-stage"
                size="sm"
                variant="outline"
                data-testid="demo-stage-menu"
              >
                <span className="rd-count">
                  {current} / {stages.length}
                </span>
                <span>{stages[guide.step]}</span>
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-52">
              {stages.map((stage, index) => (
                <DropdownMenuItem
                  key={stage}
                  data-demo-stage={index}
                  aria-current={guide.step === index ? "step" : undefined}
                  disabled={guide.step === index}
                  onSelect={() => visit(index)}
                >
                  <span className="rd-count">{index + 1}</span>
                  {stage}
                  {guide.step === index && <Check className="ml-auto" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="rd-tool-actions">
          {busy ? (
            <Button
              size="sm"
              variant="outline"
              data-testid="demo-skip-wait"
              title={skipLabel}
              aria-label={skipLabel}
              onClick={demo.finish}
            >
              <FastForward />
              <span>{skipLabel}</span>
            </Button>
          ) : !paused && guide.target ? (
            <Button
              size="icon-sm"
              variant="ghost"
              data-testid="demo-locate"
              title={jumpLabel}
              aria-label={jumpLabel}
              onClick={locate}
            >
              <LocateFixed />
            </Button>
          ) : null}

          {results ? (
            <Button
              asChild
              variant="ghost"
              size="sm"
              aria-label={zh ? "跟着做" : "Try the guide"}
            >
              <a href={guideLink}>
                <Play />
                <span>{zh ? "跟着做" : "Try the guide"}</span>
              </a>
            </Button>
          ) : complete ? (
            <div
              className="rd-complete"
              data-testid="demo-complete"
              title={completeLabel}
            >
              <Check aria-hidden="true" />
              <span>{completeLabel}</span>
            </div>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              data-testid="demo-pause"
              title={pauseLabel}
              aria-label={pauseLabel}
              onClick={() => {
                demo.pause(!paused)
              }}
            >
              {paused ? <Compass /> : <Pause />}
              <span>{pauseLabel}</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="demo-restart"
            onClick={restart}
            title={resetLabel}
            aria-label={resetLabel}
          >
            <RotateCcw />
          </Button>
          <Button size="sm" variant="ghost" asChild>
            <a
              href={back}
              data-testid="demo-exit"
              aria-label={exit}
              title={exit}
            >
              <X />
              <span>{exit}</span>
            </a>
          </Button>
        </div>
      </div>
      {!paused && (
        <span
          data-testid="demo-guide"
          data-step={current}
          className="sr-only"
          role="status"
        >
          {busy
            ? zh
              ? "正在演示助手操作…"
              : "Playing the assistant’s response…"
            : guide.title}
        </span>
      )}
      {busy && (
        <span
          className="rd-playback"
          style={{ transform: `scaleX(${demo.progress})` }}
        />
      )}
      <div className="rd-pages">
        <ProposalWorkspaceFrame
          key={demo.workspaceId}
          mode={mode}
          persistLayout={false}
          requestFilesKey={openKey}
          filesAction={
            busy ? (
              <Button
                data-testid="demo-sheet-skip"
                size="sm"
                variant="ghost"
                onClick={demo.finish}
              >
                <FastForward />
                {skipLabel}
              </Button>
            ) : undefined
          }
          files={(dismiss) => (
            <div data-demo-paper="" className="rd-content">
              {typeof children === "function" ? children(dismiss) : children}
            </div>
          )}
        >
          {practice}
        </ProposalWorkspaceFrame>
      </div>
      {anchor && (
        <ResearchSpotlight
          target={anchor.element}
          companions={move ? undefined : guide.companions}
          container={anchor.container}
          zh={zh}
          title={move ? transitionTitle : guide.title}
          body={move ? transitionBody : guide.body}
          step={current}
          total={stages.length}
          onPause={pause}
          onShow={move ? () => anchor.element.click() : guide.show}
        />
      )}
    </div>
  )
}
