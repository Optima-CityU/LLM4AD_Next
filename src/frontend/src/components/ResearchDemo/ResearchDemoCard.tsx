import { skipToken, useQuery } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import { ArrowRight, BookOpen, Play } from "lucide-react"
import { useMemo, useState, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"

import type { UserPublic } from "@/client"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button, buttonVariants } from "@/components/ui/button"
import { researchDemoRoutes } from "@/lib/researchWorkspace"

import {
  demoKey,
  enterGuide,
  guideProgress,
  readDemoValue,
} from "./demoProgress"

function subscribe(refresh: () => void) {
  window.addEventListener("pageshow", refresh)
  window.addEventListener("storage", refresh)
  return () => {
    window.removeEventListener("pageshow", refresh)
    window.removeEventListener("storage", refresh)
  }
}

/** Both exercises use the same fictional city delivery study. */
function DeliveryMap() {
  return (
    <svg
      viewBox="0 0 118 80"
      fill="none"
      aria-hidden="true"
      className="hidden w-[110px] shrink-0 text-primary @xl:block"
    >
      <g stroke="currentColor" strokeWidth="1" opacity=".2">
        <path d="M1 30h63l28-29M1 54h24l26-24M18 1v67M39 1v47l18 18h60M67 32v47M93 26v53M0 12h65l25 25h28M0 71l12-12h25" />
        <path d="M7 80 28 59l10 10h17M69 53h48M108 0 83 27" strokeWidth="4" />
      </g>
      <path
        d="M19 58 39 32H65L95 15"
        stroke="currentColor"
        strokeDasharray="3 5"
        opacity=".5"
        strokeLinecap="round"
        strokeWidth="2"
      />
      <path
        d="M18 58V36q0-6 6-6h9q6 0 6 6v1q0 6 6 6h16q6 0 6-6v-3q0-6 6-6h15q6 0 6-6v-7"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <g fill="var(--background)" stroke="currentColor" strokeWidth="2.5">
        <circle cx="18" cy="58" r="5" />
        <circle cx="39" cy="36" r="3.5" />
        <circle cx="67" cy="35" r="3.5" />
      </g>
      <circle cx="94" cy="13" r="12" fill="currentColor" opacity=".14" />
      <circle cx="94" cy="13" r="6" fill="currentColor" />
    </svg>
  )
}

export default function ResearchDemoCard({
  mode,
}: {
  mode: "proposal" | "manuscript"
}) {
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith("zh")
  const proposal = mode === "proposal"
  const to = researchDemoRoutes[mode]
  const kind = proposal ? "proposal" : "rebuttal"
  const { data: account } = useQuery<UserPublic | null>({
    queryKey: ["currentUser"],
    queryFn: skipToken,
  })
  const key = account?.id ? demoKey(account.id, kind, zh) : null
  const raw = useSyncExternalStore(
    subscribe,
    () => (key ? readDemoValue(globalThis, key) : null),
    () => null,
  )
  const step = useMemo(() => guideProgress(kind, raw)?.step ?? 0, [kind, raw])
  const navigate = useNavigate()
  const [failed, setFailed] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<{
    key: string
    raw: string
  } | null>(null)
  const enter = (restart = false) => {
    if (!key) return false
    const ok = enterGuide(globalThis, key, kind, raw, restart)
    setFailed(ok ? null : key)
    return ok
  }
  const start = zh ? "从头开始" : "Start demo"
  const restart = zh ? "从头开始" : "Start over"
  const label = proposal
    ? zh
      ? "为城市即时配送研究撰写申请书"
      : "Write a proposal on urban delivery"
    : zh
      ? "回复即时配送论文的三位审稿人"
      : "Respond to three reviewers of a delivery paper"
  const detail = proposal
    ? zh
      ? "选择研究重点，批注研究方法，再检查排版并下载样稿。"
      : "Choose a research priority, annotate the methods and review a sample PDF."
    : zh
      ? "对照论文核验七个回复点，逐位汇总，再起草给领域主席的回复。"
      : "Check seven points against the paper, assemble reviewer responses and draft the AC letter."
  return (
    <section
      data-testid="research-demo-card"
      className="@container mb-4 overflow-hidden rounded-xl border border-primary/25 bg-linear-to-r from-primary/6 to-card"
    >
      <div className="flex flex-wrap items-center gap-x-5 gap-y-4 px-4 py-4 @2xl:px-5">
        <DeliveryMap />
        <div className="flex min-w-0 flex-1 basis-72 flex-col items-start gap-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 font-semibold text-primary">
              <Play className="size-3 fill-current" />
              {zh ? "互动示例" : "Guided demo"}
            </span>
            {step > 0 && (
              <span
                data-testid="research-demo-progress"
                className="rounded-full bg-primary/10 px-2 py-0.5 font-medium tabular-nums text-primary"
              >
                {zh ? `第 ${step} 步，共 5 步` : `Step ${step} of 5`}
              </span>
            )}
            <span>
              {zh ? "模拟数据，不消耗额度" : "Simulated data · No credits used"}
            </span>
          </div>
          <h2 className="text-base font-semibold">{label}</h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {detail}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 @max-[24rem]:grid @max-[24rem]:w-full @max-[24rem]:grid-cols-2 @max-[17rem]:grid-cols-1 @xl:ms-auto">
          {key ? (
            <Button asChild size="sm">
              <Link
                to={to}
                search={{ view: undefined }}
                data-testid="research-demo-guide"
                onClick={(event) => {
                  if (
                    event.defaultPrevented ||
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey
                  )
                    return
                  if (!enter()) event.preventDefault()
                }}
              >
                {step > 0 ? (zh ? "继续体验" : "Continue") : start}
                <ArrowRight className="@max-[24rem]:hidden" />
              </Link>
            </Button>
          ) : (
            <Button size="sm" disabled>
              {start}
            </Button>
          )}
          {step > 0 && key && raw && (
            <AlertDialog
              open={confirmation?.key === key && confirmation.raw === raw}
              onOpenChange={(open) =>
                setConfirmation(open ? { key, raw } : null)
              }
            >
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="research-demo-restart"
                >
                  {restart}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent className="max-h-[90dvh] overflow-y-auto motion-reduce:animate-none">
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {zh ? "从头开始这个示例？" : "Start over?"}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {zh
                      ? "将清除此标签页中该示例的引导进度、对话和批注。示例成果和其他示例不受影响。"
                      : "This clears the guide progress, chat and notes for this demo in this tab. The results example and other demos will stay as they are."}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel data-testid="research-demo-restart-cancel">
                    {zh ? "取消" : "Cancel"}
                  </AlertDialogCancel>
                  <AlertDialogAction
                    className={buttonVariants({ variant: "destructive" })}
                    data-testid="research-demo-restart-confirm"
                    onClick={() => {
                      if (enter(true))
                        void navigate({ to, search: { view: undefined } })
                    }}
                  >
                    {restart}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
          <Button
            asChild
            size="sm"
            variant="outline"
            className={step > 0 ? "@max-[24rem]:col-span-full" : undefined}
          >
            <Link
              to={to}
              search={{ view: "result" }}
              data-testid="research-demo-result"
            >
              <BookOpen className="@max-[24rem]:hidden" />
              {zh ? "查看成果" : "View results"}
            </Link>
          </Button>
        </div>
        {failed && failed === key && (
          <p role="alert" className="w-full text-sm text-destructive">
            {zh
              ? "无法更新本地进度。请刷新页面后重试。"
              : "Couldn’t update local progress. Refresh the page and try again."}
          </p>
        )}
      </div>
    </section>
  )
}
