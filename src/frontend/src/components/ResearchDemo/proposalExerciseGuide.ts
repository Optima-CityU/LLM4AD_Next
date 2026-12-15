import { useCallback, useSyncExternalStore } from "react"
import {
  readProposalAnnotations,
  subscribeProposalAnnotations,
} from "@/lib/proposalAnnotations"
import { type Exercise, nextAction } from "./proposalExercise"
import { exerciseText } from "./proposalExerciseText"
import type { DemoGuide } from "./useDemoSpotlight"

type Reader = { id: string; path: string; title: string }
const reopen =
  '[data-testid="proposal-file-dialog"][data-annotation-layout="closed"] button[aria-expanded="false"]'
const close = ':scope > [data-slot="dialog-close"]'
const notesFields = [
  "[data-annotation-id] button[aria-expanded]",
  "[data-annotation-id] [role=checkbox]",
  "[data-testid=proposal-annotation-instruction]",
  "[data-testid=proposal-annotation-shared-instruction]",
].join(",")

/** Follow the highlighted control only for reversible navigation, never for a decision. */
function showNavigation() {
  const target = document.querySelector<HTMLButtonElement>(
    'button[data-demo-highlight]:is([data-proposal-expand],[data-proposal-chapter],[data-proposal-history],[data-slot="dialog-close"])',
  )
  if (target?.getClientRects().length) target.click()
}

/** Follow the native draft store so selections, keyboard edits and the sample shortcuts agree. */
export function useProposalGuide({
  workspaceId,
  state,
  zh,
  history,
  reader,
  revision,
  edits,
  hasCandidate,
}: {
  workspaceId: string
  state: Exercise
  zh: boolean
  history: boolean
  reader?: Reader
  revision?: string
  edits: readonly { quote: string }[]
  hasCandidate: boolean
}): DemoGuide {
  const { t, help, objective } = exerciseText(zh, state)
  const { step } = state
  const draft = useSyncExternalStore(
    useCallback(
      (notify: () => void) => subscribeProposalAnnotations(workspaceId, notify),
      [workspaceId],
    ),
    useCallback(() => readProposalAnnotations(workspaceId), [workspaceId]),
  )
  const dialog = (
    target: string,
    title: string,
    body: string,
    companions?: string,
  ): DemoGuide => ({
    step,
    companions,
    side: "dialog",
    target,
    show: target === close ? showNavigation : undefined,
    title,
    body,
  })
  if (history)
    return dialog(
      close,
      t("对照版本", "Compare versions"),
      state.applied.length && step >= 3
        ? t(
            "第 7 章标出了采用的修改。读完差异后关闭历史，继续核对。",
            "Check the changes in chapter 7, then close history to continue reviewing.",
          )
        : t(
            "这里显示已保存的版本。采用修改后可以看到新旧正文差异。",
            "Accepted edits create additional versions here. Close history to return to the draft.",
          ),
    )
  if (reader) {
    if (reader.id !== "S7" || state.applied.length === 2 || step === 4) {
      const body =
        reader.id === "S4" && step === 1
          ? t(
              "对照记录 [1] 的超时率和里程。注意预演时段，读完后关闭章节。",
              "Compare both measures in log [1]. Note the time window, then close the chapter.",
            )
          : reader.id === "S6" && step === 2
            ? objective +
              " " +
              t(
                "核对表格后关闭章节。",
                "Check the table, then close the chapter.",
              )
            : step < 3
              ? t(
                  "读完这一节后关闭，回到项目继续。",
                  "Close this chapter after reading to continue in the project.",
                )
              : t(
                  "可以阅读正文并标记已核对。关闭后返回项目。",
                  "Read the text and mark it reviewed if ready. Close to return to the project.",
                )
      return dialog(
        close,
        reader.title,
        body,
        step >= 3 ? ".proposal-review-mark" : undefined,
      )
    }
    if (hasCandidate)
      return dialog(
        `${reopen}, [data-testid=proposal-annotation-apply]:enabled, [data-annotation-batch-id]:not(:has([data-testid=proposal-annotation-apply]:enabled)) [data-annotation-candidate-id] [role=checkbox]`,
        t("核对并采用修改", "Review and apply suggestions"),
        t(
          "建议默认全选。只想保留一项时，先取消勾选另一项，再点击采用。",
          "Suggestions start selected. To apply just one, uncheck the other before applying.",
        ),
        "[data-annotation-candidate-id] [role=checkbox]",
      )
    const notes = draft.items.filter(
      (item) => item.path === reader.path && item.baseRevision === revision,
    )
    const missing = edits.findIndex(
      (edit, i) =>
        !state.applied.some((id) => id === i) &&
        !notes.some((item) => item.selection?.original_text === edit.quote),
    )
    const empty = notes.find((item) => item.checked && !item.instruction.trim())
    if (empty)
      return dialog(
        `[data-annotation-id="${CSS.escape(empty.id)}"] :is(button[aria-expanded=false], [data-testid=proposal-annotation-instruction]), ${reopen}`,
        t("写下批注", "Describe the change"),
        t(
          "如果批注已收起，请先点开原句，再说明希望怎样修改。",
          "If the note is collapsed, open the sentence. Describe what you want to change.",
        ),
        notesFields,
      )
    if (missing >= 0) {
      const selection = `[data-proposal-reading-track]:not([inert]) [data-sample-selection="${missing}"]`
      return dialog(
        `:scope:not(:has(${selection})) [data-sample-passage="${missing}"], ${selection}`,
        missing === 0
          ? t("追问为什么选择这条基线", "Ask why this baseline was chosen")
          : t("补充消融实验", "Specify an ablation"),
        t(
          `选中「${edits[missing].quote}」整句（含句号），点击批注并填写要求。也可用示例批注 ${missing + 1} 预填。`,
          `Select “${edits[missing].quote}” including the period, then add a note. Or use Sample note ${missing + 1} to prefill it.`,
        ),
        notesFields,
      )
    }
    return dialog(
      `${reopen}, [data-testid=proposal-annotation-submit]:enabled, [data-testid=proposal-chapter-ai-panel]:has([data-testid=proposal-annotation-submit]:disabled) [data-annotation-id] [role=checkbox]`,
      t("一起请求修改", "Request the edits together"),
      t(
        "核对并勾选要提交的批注，再发送一次请求。示例仅支持这两处原句。",
        "Check the notes to include and send one request. The demo supports the two sample sentences.",
      ),
      notesFields,
    )
  }
  const action = nextAction(state)
  const [title, body] = help[action]
  const target: Partial<Record<ReturnType<typeof nextAction>, string>> = {
    start: "[data-proposal-start-brief]",
    "priority-time": "[data-proposal-options]",
    "priority-distance": "[data-proposal-options]",
    send: "send",
    "evidence-1": "[data-proposal-chapter=S4]",
    plan: "[data-proposal-chapter=S6]",
    verify: "[data-proposal-advance]",
    draft: "[data-proposal-advance]",
    annotate:
      "[data-proposal-expand][aria-expanded=false], [data-proposal-chapter=S7]",
    "chapter-S7":
      "[data-proposal-expand][aria-expanded=false], [data-proposal-chapter=S7]",
    history: "[data-proposal-history]",
    review: "[data-proposal-review]",
  }
  return {
    step,
    title,
    body,
    target: target[action] ?? "",
    companions:
      action === "start"
        ? "[data-testid=proposal-start-experience] fieldset"
        : undefined,
    show: ["evidence-1", "plan", "annotate", "chapter-S7", "history"].includes(
      action,
    )
      ? showNavigation
      : undefined,
    side: action === "send" || action === "start" ? "chat" : "paper",
  }
}
