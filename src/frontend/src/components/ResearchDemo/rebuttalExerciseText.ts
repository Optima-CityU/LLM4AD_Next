import type { Reviewer } from "./rebuttalData"
import type { DemoTurn } from "./useDemoSession"

/** Local turns name the operations and evidence exposed by the workbench. */
export function directions(zh: boolean) {
  const t = (cn: string, en: string) => (zh ? cn : en)
  const analyze: DemoTurn = {
    user: t(
      "请分析三份审稿意见，逐点起草回复。",
      "Map all three reviews and draft the replies.",
    ),
    thought: t(
      "先把每个问题与论文中的证据对应起来。",
      "Match each concern to the paper before drafting.",
    ),
    tools: zh
      ? ["阅读三份审稿意见", "核算表 2", "起草七条回复"]
      : ["Read three reviews", "Check Table 2", "Draft seven replies"],
    delegate: t(
      "数据核对结果：表 2 的超时率下降 2.5 个百分点，相对基线下降 20%。",
      "Table 2 shows a 2.5 percentage point drop, or 20% relative to baseline.",
    ),
    answer: t(
      "七条回复已起草。请打开审稿人 B 的第二条回复（R2.2），对照表 2 核对超时率的百分点差和相对降幅。",
      "Seven replies are ready. Open reviewer B’s second reply (R2.2) and check the percentage point and relative changes against Table 2.",
    ),
    artifact: "B.2",
  }
  const assemble = (id: Reviewer): DemoTurn => ({
    user: t(
      `请汇总给审稿人 ${id} 的回复。`,
      `Assemble the response to reviewer ${id}.`,
    ),
    tools: zh
      ? ["核对逐条确认状态", "按原文顺序汇总"]
      : ["Verify checked replies", "Assemble in review order"],
    answer: t(
      `给审稿人 ${id} 的回复已汇总。每条答复都保留了核对时的措辞。`,
      `The response to reviewer ${id} preserves each reply exactly as you checked it.`,
    ),
    artifact: `summary:${id}`,
  })
  const remaining: DemoTurn = {
    user: t(
      "演示核对其余回复，汇总三份审稿人回复。",
      "Demonstrate the remaining checks and assemble all three responses.",
    ),
    tools: zh
      ? ["演示剩余核对", "整理三份回复"]
      : ["Simulate remaining checks", "Assemble three responses"],
    answer: t(
      "三份审稿人回复均已汇总。你可以逐份检查，再单独起草给领域主席的信。",
      "All three responses are ready. Inspect them before you draft a separate letter to the area chair.",
    ),
    artifact: "summary:B",
  }
  const chair: DemoTurn = {
    user: t(
      "基于三份当前回复，另写一封致领域主席的信。",
      "Draft a separate letter to the area chair using the three current responses.",
    ),
    tools: zh
      ? ["核对三份回复", "汇总证据边界"]
      : ["Check all three responses", "Summarize evidence limits"],
    answer: t(
      "给领域主席的信已另行起草，说明了超时率降幅、里程代价与适用范围。",
      "The separate chair letter explains the change in late rate, the distance cost and the limits of the evidence.",
    ),
    artifact: "ac",
  }

  return { analyze, assemble, remaining, chair, t }
}
