import { useEffect, useSyncExternalStore } from "react"
import { allCurrent, confirmed, type Exercise } from "./rebuttalExercise"
import type { DemoSession } from "./useDemoSession"
import type { DemoGuide } from "./useDemoSpotlight"

const test = (name: string) => `[data-testid="${name}"]`
const primary = (action: string) =>
  `${test("rebuttal-primary")}[data-action="${action}"]`
const annotate = '[data-rebuttal-action="annotate"]'
const paper = '[data-citation-card][data-citation-source="paper"]'
const review = '[data-citation-card][data-citation-source="review"]'
const choices = {
  save: "input,textarea",
  restore: "input,textarea",
  add: test("discussion-comment"),
  discuss: test("discussion-question"),
  preview: `${test("rebuttal-notes-item")} label, ${test("rebuttal-notes-guidance")}`,
  choose: `${test("rebuttal-notes-candidate")} label`,
  apply: `${test("rebuttal-notes-candidate")} label`,
}

/** Follow native portal screens without storing a separate tutorial step or author choices. */
function activeDialog() {
  const form = document.querySelector(
    `${test("rebuttal-review-form")}[data-state=open]`,
  )
  if (form)
    return form.querySelector(`${test("rebuttal-save-review")}:disabled`)
      ? "restore"
      : "save"
  const reader = document.querySelector(
    `${test("rebuttal-citation-reader")}[data-state=open]`,
  )
  if (reader) {
    const active = reader.querySelector<HTMLElement>(
      '[aria-current=true][data-citation-id*="entry:B-2"]',
    )
    return active && reader.querySelector("[data-active=true]")
      ? active.dataset.source
      : "other"
  }
  const notes = document.querySelector(
    ".rebuttal-notes-dialog[data-state=open]",
  )
  if (!notes) return ""
  const has = (name: string, extra = "") =>
    !!notes.querySelector(test(name) + extra)
  if (has("rebuttal-notes-apply"))
    return has("rebuttal-notes-apply", ":enabled") ? "apply" : "choose"
  if (has("rebuttal-notes-send")) return "send"
  if (has("rebuttal-notes-preview")) return "preview"
  if (!has("rebuttal-selection")) return "other"
  if (notes.querySelector("[data-annotation-batch-id]")) return "candidate"
  if (has("discussion-add", ":enabled")) return "add"
  if (has("discussion-quote")) return "comment"
  const sample = notes.querySelector<HTMLElement>(
    "[data-sample-passage]:enabled",
  )
  if (sample) return sample.dataset.samplePassage === "0" ? "first" : "second"
  return has("discussion-item") ? "discuss" : "other"
}

function subscribe(update: () => void) {
  const observer = new MutationObserver(update)
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-state", "data-active", "aria-current", "disabled"],
  })
  return () => observer.disconnect()
}

export function useRebuttalGuide(
  demo: DemoSession<Exercise>,
  proposed: boolean,
  visitB2: () => void,
): DemoGuide {
  const { state, zh, paused } = demo
  const { phase, selected } = state
  const screen = useSyncExternalStore(subscribe, activeDialog, () => "")
  const { change } = demo
  useEffect(() => {
    if (screen === "paper" && !state.paperSeen) change({ paperSeen: true })
    if (screen === "review" && !state.reviewSeen) change({ reviewSeen: true })
  }, [screen, state.paperSeen, state.reviewSeen, change])
  const t = (cn: string, en: string) => (zh ? cn : en)
  const tip = (
    step: number,
    target: string,
    title: string,
    body: string,
    show?: () => void,
  ): DemoGuide => ({
    step,
    target,
    title,
    body,
    side: screen ? "dialog" : "paper",
    companions: screen
      ? choices[screen as keyof typeof choices]
      : phase === "ready"
        ? state.stance
          ? test("rebuttal-stance")
          : primary("analyze")
        : undefined,
    show,
  })
  const open = (selector: string) => () =>
    document.querySelector<HTMLButtonElement>(selector)?.click()
  const note = (
    target: string,
    title: string,
    body: string,
    show?: () => void,
  ) => tip(2, target, title, body, show)
  if (phase === "intake") {
    if (screen === "restore")
      return tip(
        0,
        test("rebuttal-insert-review"),
        t("恢复原始问题", "Restore the questions"),
        t(
          "请保留审稿人 B 的标识和三条原始问题，以便定位原文。",
          "Keep B’s label and the three original questions to locate each quote.",
        ),
      )
    if (screen === "save")
      return tip(
        0,
        test("rebuttal-save-review"),
        t("核对并添加评审", "Check and save the report"),
        t(
          "审稿人 B 的原文已填入。核对三条意见，再点击保存。",
          "The form contains reviewer B’s original text. Read all three questions, then save.",
        ),
      )
    const add = test("rebuttal-add-review")
    return tip(
      0,
      add,
      t("添加审稿人 B 的意见", "Add reviewer B’s report"),
      t(
        "A 和 C 的评审已备好。打开添加表单，补齐第三份。",
        "Reviews A and C are ready. Open the form to add the third report.",
      ),
      open(add),
    )
  }
  if (phase === "ready") {
    if (!state.stance)
      return tip(
        1,
        test("rebuttal-stance"),
        t("选择回复立场", "Choose a stance"),
        t(
          "试试坚定或审慎的措辞。立场只影响表达，证据不变。也可直接分析，保留默认立场。",
          "Try a firm or cautious tone. The evidence stays the same. To keep the default, go straight to analysis.",
        ),
      )
    return tip(
      1,
      primary("analyze"),
      t("分析三份意见", "Analyze all three reviews"),
      t(
        "点击分析，查看七个问题如何对应到回复。手机上可关闭工作区返回对话。",
        "Start analysis to map seven concerns to replies. On mobile, close the workspace to read the chat.",
      ),
    )
  }
  if (screen === "paper" || screen === "review") {
    const back = test("citation-navigate")
    return note(
      back,
      t("从原文返回回复", "Return from the source"),
      screen === "paper"
        ? t(
            "表 2 的高亮句说明了 2.5 个百分点与 20% 的区别。点击返回 R2.2。",
            "The highlighted line in Table 2 distinguishes 2.5 percentage points from 20%. Return to R2.2.",
          )
        : t(
            "紫色高亮是评审原话。回到回复，检查它是否给出了计算过程。",
            "The purple highlight is the reviewer’s own question. Return to see if the reply shows the calculation.",
          ),
      open(back),
    )
  }
  if (screen && !paused) {
    if (screen === "candidate")
      return note(
        "[data-annotation-batch-id]",
        t("核对候选修改", "Inspect the suggestions"),
        t(
          "打开对照，查看每条批注对应的原句和建议。",
          "Open the comparison to see the original and proposed wording for each comment.",
        ),
        open("[data-annotation-batch-id]"),
      )
    if (screen === "choose")
      return note(
        `${test("rebuttal-notes-candidate")} input:enabled`,
        t("逐条选择", "Choose individual edits"),
        t(
          "默认不勾选。试着只选一处，另一条批注会保留。",
          "No edit is preselected. Try selecting one to keep the other comment for later.",
        ),
      )
    if (screen === "apply")
      return note(
        test("rebuttal-notes-apply"),
        t("采用选中的改动", "Apply the selected edits"),
        t(
          "只有选中的文字会写入回复，修改后需要重新核对。",
          "Only selected passages will change. Check the updated reply again.",
        ),
      )
    if (screen === "preview" && !state.notesSeen)
      return note(
        test("rebuttal-notes-preview"),
        t("预览批注", "Preview your comments"),
        t(
          "确认要发送的批注，预览不会修改回复。",
          "Review which comments to include. The preview leaves your reply unchanged.",
        ),
      )
    if (screen === "send")
      return note(
        test("rebuttal-notes-send"),
        t("请求候选修改", "Request suggestions"),
        t(
          "发送后重新打开讨论，对照并挑选要采用的修改。",
          "After sending, reopen the discussion to compare and choose changes.",
        ),
      )
    if (state.notesSeen)
      return note(
        test("rebuttal-notes-close"),
        t("返回核对", "Return to the reply"),
        t(
          "未采用的批注会保留。关闭对话框，核对当前回复。",
          "Unaccepted comments are kept. Close the dialog to review the current text.",
        ),
      )
    if (screen === "add")
      return note(
        test("discussion-add"),
        t("保存这条批注", "Add this comment"),
        t(
          "可先调整批注。点击添加只会保存批注，原文不变。",
          "Adjust the note if needed. Adding it saves the comment without changing the reply.",
        ),
      )
    if (screen === "comment")
      return note(
        test("discussion-comment"),
        t("说明需要澄清的地方", "Describe the issue"),
        t(
          "写下修改理由，再点击添加。示例修改只支持完整示例句。",
          "Add your reason, then save the comment. Scripted edits require complete sample sentences.",
        ),
      )
    if (screen === "first" || screen === "second")
      return note(
        `[data-sample-passage="${screen === "first" ? 0 : 1}"]`,
        screen === "first"
          ? t("标注第一句", "Mark the first passage")
          : t("再标注第二句", "Mark the second passage"),
        t(
          "点击示例句可选中原文、填入可编辑的批注。也可以手动选择完整句子，含标点。",
          "The shortcut selects the passage and fills an editable note. Or select the whole sentence including punctuation.",
        ),
      )
    if (screen === "discuss")
      return state.advised
        ? note(
            test("discussion-change"),
            t("另行请求修改", "Request changes separately"),
            t(
              "两条批注已保留，点击修改进入预览流程。",
              "Your comments are still here. Open the change request to review them.",
            ),
          )
        : note(
            test("discussion-send"),
            t("先听建议", "Ask for advice first"),
            t(
              "发送讨论只会得到建议。关闭工作区可查看对话，之后再回来请求修改。",
              "Discussion gives advice only. Close the workspace to see the chat, then return to request edits.",
            ),
          )
    return note("", "", "")
  }
  if (state.chair)
    return {
      ...tip(
        4,
        "",
        t("示例已完成", "Example complete"),
        t(
          "可继续查看各分支与证据。",
          "Explore the responses and their sources.",
        ),
      ),
      done: true,
    }
  if (allCurrent(state))
    return tip(
      4,
      primary("chair"),
      t("另写致领域主席的信", "Draft the chair letter"),
      t(
        "三份汇总均已确认。点击起草独立的领域主席信。",
        "All three responses are current. Draft the separate letter to the area chair.",
      ),
    )
  if (!state.checked.includes("B.2")) {
    if (selected !== "B.2")
      return note(
        '[data-flow-node="entry:B-2"]',
        t("查看 B 的第二条回复", "Inspect B’s second reply"),
        t(
          "选中 R2.2，核对超时率降幅的计算方法。",
          "Select R2.2 to check the change in late rate.",
        ),
        visitB2,
      )
    if (!state.paperSeen)
      return note(
        paper,
        t("对照表 2", "Check Table 2"),
        t(
          "打开蓝色论文引文，在原文核对 12.5% 和 10.0%。",
          "Open the blue paper citation to verify 12.5% and 10.0% in the source.",
        ),
        open(paper),
      )
    if (!state.reviewSeen)
      return note(
        review,
        t("回看评审原话", "Read the original question"),
        t(
          "打开紫色评审引文，确认审稿人要求哪种解释。",
          "Open the purple review citation to see what the reviewer asked for.",
        ),
        open(review),
      )
    if (!state.notesSeen)
      return note(
        annotate,
        proposed
          ? t("查看候选修改", "Review proposed edits")
          : state.advised
            ? t("从讨论到修改", "From advice to edits")
            : t("讨论这条回复", "Discuss this reply"),
        proposed
          ? t(
              "重新打开讨论，选择候选修改。",
              "Reopen the discussion to inspect the suggestions.",
            )
          : state.advised
            ? t(
                "讨论只给出了建议。再次打开，另行请求修改。",
                "Advice left the text unchanged. Reopen the discussion to request edits.",
              )
            : t(
                "选择两段文字添加批注，先讨论再决定是否修改。",
                "Annotate two passages and ask for advice before changing the draft.",
              ),
        open(annotate),
      )
    return note(
      test("rebuttal-check"),
      t("确认当前回复", "Check the current reply"),
      t(
        "读完修改后的回复，满意再标记已核对。后续修改会撤销确认。",
        "Read the current wording before marking it checked. An edit reopens the check.",
      ),
    )
  }
  if (confirmed(state, "B") && !state.assembled.includes("B"))
    return tip(
      3,
      primary("assemble"),
      t("汇总给审稿人的回复", "Assemble a response"),
      t(
        "该分支的每条回复均已核对。逐条原文将保留在汇总中。",
        "Every reply in this branch has been checked. Assembly preserves the approved wording.",
      ),
    )
  return tip(
    3,
    "remaining",
    t("完成核对与汇总", "Finish checks and assembly"),
    t(
      "点击高亮按钮演示其余步骤。想逐条核对、按分支汇总，可点 × 自由探索。领域主席信需单独起草。",
      "Use the shortcut to simulate the remaining work. To check each branch yourself, select × to explore freely. Draft the chair letter separately.",
    ),
  )
}
