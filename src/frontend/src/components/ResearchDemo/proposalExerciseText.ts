import type { Exercise, nextAction } from "./proposalExercise"
import type { DemoTurn } from "./useDemoSession"

export function exerciseText(zh: boolean, state: Exercise) {
  const t = (cn: string, en: string) => (zh ? cn : en)
  const time = state.priority === "time"
  const objective = time
    ? t(
        "降低超时率，里程增幅不超过 3%。",
        "Reduce late deliveries and cap the distance increase at 3%.",
      )
    : t(
        "缩短总里程，超时率不高于基线。",
        "Shorten routes and keep the late rate at or below baseline.",
      )
  const finding = time
    ? t(
        "里程增加 1%，低于 3% 的上限。",
        "The 1% increase in distance fits the 3% cap.",
      )
    : t(
        "里程增加 1%，这条路线不能作为里程节省的证据。",
        "Distance rose by 1%, so this route provides no evidence of mileage savings.",
      )
  const comparison = t(
    "超时率从 12.5% 降至 10.0%，下降 2.5 个百分点，相对下降 20%。",
    "The late rate fell from 12.5% to 10.0%, a drop of 2.5 percentage points or 20% relative to baseline.",
  )
  const layout =
    state.template === "formal"
      ? t("申请表格", "Application form")
      : t("单栏阅读", "Reading copy")
  const turns = {
    direction: {
      user:
        t(
          "我想研究晚高峰临时加单后的配送路线。请帮我把想法变成研究问题。",
          "Help me frame a research question about new orders during the evening peak.",
        ) +
        " " +
        objective,
      thought: t(
        "先把调度目标、限制条件和可用资料分开。",
        "Separate the dispatch objective from its constraint and identify the available evidence.",
      ),
      tools: [
        t("提取研究目标", "Identify the research objective"),
        t("整理三份模拟资料", "Index three fictional sources"),
      ],
      answer: time
        ? t(
            "允许调整未完成的路线时，能否在里程增幅不超过 3% 的条件下减少超时？我找到了三份示例资料，先核对回放记录里的数字。",
            "Can we reroute the remaining stops to reduce lateness within a 3% distance budget? Start by checking the figures in the fictional replay log.",
          )
        : t(
            "把相邻站点合并配送，能否在不增加超时率的条件下缩短里程？先检查回放记录，看看现有结果是否支持这个目标。",
            "Can grouping nearby stops reduce mileage without raising the late rate? Check whether the fictional replay supports that goal.",
          ),
      artifact: "evidence",
    },
    verify: {
      user: t(
        "核对晚高峰预演数据，并据此拟定实验方案。",
        "Check the evening pilot figures and design the experiment.",
      ),
      thought: t(
        "区分百分点与相对变化，逐项核对约束。",
        "Distinguish percentage points from relative change and check both measures.",
      ),
      tools: [
        t("复算超时率变化", "Recalculate the late rate"),
        t("核对车队总里程", "Check fleet distance"),
        t("设计配对回放", "Design paired replays"),
      ],
      delegate: `${t("数据核查员", "Data reviewer")} · ${finding}`,
      answer: [
        comparison,
        finding,
        t(
          "结论仅限晚高峰。正式实验将使用独立的模拟订单，逐晚比较两组调度结果。",
          "This applies only to the evening peak. We’ll compare both policies on the same held-out orders each evening.",
        ),
      ].join(" "),
      artifact: "plan",
    },
    draft: {
      user: t(
        "按这份实验方案起草九章申请书，保留模拟资料的出处。",
        "Draft all nine chapters from this plan and cite the sample sources.",
      ),
      tools: [
        t("关联第 4 章参考资料", "Link sources in chapter 4"),
        t("写入目标和方法", "Write objectives and methods"),
        t("核对九章目录", "Check the nine chapters"),
      ],
      answer:
        t(
          "九章初稿已保存。第 6 章的目标是",
          "The nine-chapter draft is ready. Chapter 6 sets the objective. ",
        ) +
        objective +
        t(
          "第 7 章还需解释基线选择和消融实验，请分别批注。",
          " In chapter 7, annotate the baseline choice and the ablation separately.",
        ),
      artifact: "S7",
    },
    layout: {
      user: t(
        `请用「${layout}」排版已核对的九章，生成示例 PDF。`,
        `Lay out the nine reviewed chapters as a sample PDF using “${layout}”.`,
      ),
      tools: [
        t("核对九章版本", "Check nine chapter revisions"),
        t("套用示例版式", "Apply the sample layout"),
        t("检查参考资料与分页", "Check references and page breaks"),
      ],
      answer: t(
        "两页样稿已就绪。请检查第 1 页的参考资料和第 2 页的研究目标、公式与修改内容，确认后再下载。",
        "The two-page proof is ready. Check the references on page 1 and the objectives, equation and revisions on page 2 before approval.",
      ),
      artifact: "proof",
    },
  } satisfies Record<string, DemoTurn>
  const briefs = {
    description: t(
      "切换起点可阅读不同的固定示例。要输入自己的研究想法，请新建项目。",
      "Choose a starting point to read a prepared example. Start a new project to enter your own idea.",
    ),
    idea: t(
      "晚高峰临时加单，怎样调整即时配送路线才能减少超时，又不让车队绕太远？",
      "When new orders arrive during the evening peak, how could rerouting reduce late deliveries without long detours?",
    ),
    materials: t(
      "我有晚高峰订单回放记录、基线算法和车队调度规则。请据此设计一组动态改道实验。",
      "Use the evening order replay, baseline algorithm and dispatch rules to design a rerouting experiment.",
    ),
    draft: t(
      "初稿提出对未送达站点重新排序。请帮我明确晚高峰实验的评价指标和对照条件。",
      "My draft proposes reordering the remaining stops. Help me define measures and controls for the evening pilot.",
    ),
  }
  const choose: [string, string] = [
    t("确定研究方向", "Choose a research priority"),
    t(
      "两项目标都可尝试。你的选择会改变实验方案、第 6 章和样稿。",
      "Try either goal. Your choice changes the experiment, chapter 6 and the proof.",
    ),
  ]
  const help: Record<ReturnType<typeof nextAction>, [string, string]> = {
    start: [
      t("从一条研究想法开始", "Start from a research idea"),
      t(
        "这里预填了虚构的配送案例。可以切换起点查看示例，读完后提交给演示助手。",
        "Each starting point has a prepared brief for the fictional delivery study. Review one, then submit it to the demo assistant.",
      ),
    ],
    "priority-time": choose,
    "priority-distance": choose,
    send: [
      t("发送研究想法", "Send your research idea"),
      t(
        "确认预填问题中的目标与限制，再发送给示例助手。",
        "Check the goal and constraint in the prepared message, then send it.",
      ),
    ],
    "evidence-1": [
      t("追溯一条结论", "Trace the claim to its source"),
      t(
        "打开第 4 章，在回放记录 [1] 中对照两种调度的超时率和里程。",
        "Open chapter 4. Compare the late rate and distance for both policies in dispatch log [1].",
      ),
    ],
    plan: [
      t("阅读实验方案", "Read the experiment plan"),
      t(
        "打开第 6 章，对照你的目标核对指标和约束。",
        "Open chapter 6 and check the measures and constraints against your objective.",
      ),
    ],
    verify: [
      t("核对证据的适用范围", "Check what the evidence supports"),
      t(
        "让助手复算相对变化，并检验预演是否符合你的目标。",
        "Have the assistant check the relative change against your objective.",
      ),
    ],
    draft: [
      t("从方案到初稿", "Turn the plan into a draft"),
      t(
        "核对评价指标和对照条件，再起草九章申请书。",
        "Review the measures and experimental controls before drafting nine chapters.",
      ),
    ],
    "chapter-S7": [
      t("回到第 7 章", "Return to chapter 7"),
      t(
        "先读其他章节也可以。两处示例批注都在研究方法中。",
        "Browse any chapter. Both sample passages are in Methods.",
      ),
    ],
    annotate: [
      t("打开第 7 章", "Open chapter 7"),
      t(
        "展开章节列表，打开研究方法。为基线和消融实验分别添加批注。",
        "Expand the chapter list and open Methods to comment on the baseline and the ablation.",
      ),
    ],
    history: [
      t("对照原文和修改", "Compare the revisions"),
      t(
        "查看第 7 章的版本记录，确认只改动了勾选的段落。",
        "Open the history of Methods and check that only selected passages changed.",
      ),
    ],
    review: [
      t("进入定稿核对", "Review the manuscript"),
      t(
        "逐章确认后，才能为当前版本排版。",
        "Mark the chapters as reviewed before requesting a layout.",
      ),
    ],
    "review-all": [
      t("核对全部九章", "Review all nine chapters"),
      t(
        "逐一阅读并标记，或用演示快捷操作完成其余核对。",
        "Read and mark each chapter, or use the demo shortcut for the remaining checks.",
      ),
    ],
    "template-reading": [
      t("选择样稿版式", "Choose a layout"),
      t(
        "单栏阅读版和申请表格版使用同一份已核对的正文。",
        "Both the reading copy and the application form use your reviewed text.",
      ),
    ],
    layout: [
      t("请求示例排版", "Request the sample layout"),
      t(
        "修改正文或切换模板后，需要重新排版和确认。",
        "Changing the text or template requires a fresh proof and approval.",
      ),
    ],
    inspect: [
      t("打开 PDF 样稿", "Inspect the PDF proof"),
      t(
        "检查两页内容，再在预览中明确确认。",
        "Check both pages and explicitly approve the proof in the preview.",
      ),
    ],
    download: [
      t("样稿已确认", "Proof approved"),
      t(
        "下载带示例标记的当前版本。你仍可回看章节、对比修改或试用另一种版式。",
        "Download the marked sample or revisit the chapters, revisions and alternate layout.",
      ),
    ],
  }
  return { t, objective, layout, comparison, finding, turns, help, briefs }
}
