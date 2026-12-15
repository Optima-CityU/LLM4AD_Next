export const reviewers = ["A", "B", "C"] as const
export const pointIds = [
  "A.1",
  "A.2",
  "B.1",
  "B.2",
  "B.3",
  "C.1",
  "C.2",
] as const
export const stances = ["low", "med", "high"] as const
export type Reviewer = (typeof reviewers)[number]
export type PointId = (typeof pointIds)[number]
export type Stance = (typeof stances)[number]

export function owner(id: PointId): Reviewer {
  return id[0] as Reviewer
}

type Edit = { quote: string; note: string; replacement: string }
export type ReviewPoint = {
  id: PointId
  title: string
  question: string
  section: string
  evidence: string
  edits: [Edit, Edit]
}

/** Source passages are shared by the original documents, excerpts and highlights. */
export function rebuttalData(zh: boolean) {
  const t = (cn: string, en: string) => (zh ? cn : en)
  const methods = t("方法", "Methods")
  const evaluation = t("评价指标", "Measures")
  const table = t("表 2 · 晚高峰回放", "Table 2 · Evening peak replay")
  const limits = t("局限性", "Limitations")
  const points: ReviewPoint[] = [
    {
      id: "A.1",
      title: t("基线选择", "Baseline"),
      question: t(
        "为什么选择最近可行插入法？两种方法的运力一样吗？",
        "Why use nearest feasible insertion? Did both methods have the same fleet capacity?",
      ),
      section: methods,
      evidence: t(
        "基线将新订单插入绕行最短的可行位置。两组使用相同的车队与载重上限。",
        "The baseline inserts each order at the feasible position with the shortest detour. Both runs use the same vehicles and load limits.",
      ),
      edits: [
        {
          quote: t(
            "基线适合在线接单。",
            "The baseline can assign orders online.",
          ),
          note: t(
            "说明基线如何选择插入位置。",
            "Explain how the baseline chooses a stop.",
          ),
          replacement: t(
            "最近可行插入法在订单到达时选择满足载重限制且绕行最短的位置，适合在线接单。",
            "Nearest feasible insertion assigns each incoming order to the shortest detour that respects the load limit.",
          ),
        },
        {
          quote: t(
            "两组使用相同的车辆。",
            "We used the same vehicles in both runs.",
          ),
          note: t("补充运力控制条件。", "Identify the capacity constraint."),
          replacement: t(
            "两组的车辆数量、逐车载重上限及订单到达序列完全相同。",
            "We held fleet size, vehicle load limits and order arrivals fixed across the two runs.",
          ),
        },
      ],
    },
    {
      id: "A.2",
      title: t("信息可见性", "Order visibility"),
      question: t(
        "动态方法能看到尚未到达的订单吗？",
        "Can the dynamic planner see future orders?",
      ),
      section: methods,
      evidence: t(
        "回放器按时间释放订单。两种方法都只能读取已到达的订单。动态方法固定在途路段，根据超时风险重排后续站点。",
        "The replay releases orders in time order. Both planners see only orders that have arrived. The dynamic planner fixes the current leg and reorders later stops by lateness risk.",
      ),
      edits: [
        {
          quote: t(
            "两种方法都没有使用未来订单。",
            "Neither planner used future orders.",
          ),
          note: t(
            "说明如何避免提前读取。",
            "Explain how future orders are withheld.",
          ),
          replacement: t(
            "回放器只在订单到达时向两种方法同时开放该订单。",
            "The replay reveals each order to both planners only at its arrival time.",
          ),
        },
        {
          quote: t(
            "动态方法可以重排路线。",
            "The dynamic planner can revise the route.",
          ),
          note: t("指出哪些路段可以调整。", "Specify which stops can move."),
          replacement: t(
            "车辆保持当前行驶路段，调度器只根据超时风险重排后续站点。",
            "The vehicle stays on its current leg while the planner reorders later stops by lateness risk.",
          ),
        },
      ],
    },
    {
      id: "B.1",
      title: t("超时率分母", "Denominator"),
      question: t(
        "请明确超时率的分母，两组是否覆盖同一批订单？",
        "What is the late rate denominator, and did both runs cover the same orders?",
      ),
      section: evaluation,
      evidence: t(
        "晚于承诺时间送达的订单计为超时。两组均以同一晚高峰回放中的全部订单为分母。",
        "An order is late if delivered after its promised time. Both rates use all orders from the same evening peak replay as the denominator.",
      ),
      edits: [
        {
          quote: t(
            "超时率是超时订单所占的比例。",
            "The late rate is the share of overdue orders.",
          ),
          note: t(
            "把分子和分母写清楚。",
            "Define the numerator and denominator.",
          ),
          replacement: t(
            "超时率等于晚于承诺时间送达的订单数除以回放中的全部订单数。",
            "We divided deliveries after their promised times by the total number of orders in the replay.",
          ),
        },
        {
          quote: t(
            "两组对比使用同一批订单。",
            "Both runs covered the same orders.",
          ),
          note: t("明确比较时段。", "State the comparison window."),
          replacement: t(
            "两种调度方法逐单回放了同一批晚高峰订单，因而分母相同。",
            "Each planner replayed the same evening peak orders, so the denominators match.",
          ),
        },
      ],
    },
    {
      id: "B.2",
      title: t("降幅的口径", "Rate change"),
      question: t(
        "表 2 所称的 20% 是相对降幅，还是下降了 20 个百分点？请给出计算过程。",
        "Does the 20% in Table 2 mean a relative drop or 20 percentage points? Please show the calculation.",
      ),
      section: table,
      evidence: t(
        "超时率从 12.5% 降至 10.0%，下降 2.5 个百分点，相对降幅为 20%。",
        "The late rate fell from 12.5% to 10.0%, a drop of 2.5 percentage points and a 20% relative reduction.",
      ),
      edits: [
        {
          quote: t(
            "表 2 中的超时率从 12.5% 降至 10.0%。",
            "Table 2 shows the late rate falling from 12.5% to 10.0%.",
          ),
          note: t(
            "请注明两组的含义，给出百分点差。",
            "Name both planners and show the percentage point difference.",
          ),
          replacement: t(
            "表 2 中，基线超时率为 12.5%，动态调度为 10.0%，两者相差 2.5 个百分点。",
            "In Table 2, the baseline late rate is 12.5% and the dynamic rate is 10.0%, a difference of 2.5 percentage points.",
          ),
        },
        {
          quote: t("20% 是相对降幅。", "The 20% is a relative reduction."),
          note: t(
            "补充相对降幅的算式，并限定时段。",
            "Show the relative calculation and limit the claim to the observed period.",
          ),
          replacement: t(
            "仅就这次晚高峰回放而言，相对降幅为 (12.5% − 10.0%) / 12.5% = 20%。",
            "For this evening peak replay alone, the relative reduction is (12.5% − 10.0%) / 12.5% = 20%.",
          ),
        },
      ],
    },
    {
      id: "B.3",
      title: t("里程代价", "Distance cost"),
      question: t(
        "超时减少的代价是多少额外里程？是否超出上限？",
        "How much extra distance did the improvement cost? Was it within budget?",
      ),
      section: table,
      evidence: t(
        "车队总里程从 120.0 km 增至 121.2 km，增幅为 1%，低于预设的 3% 上限。",
        "Fleet distance rose from 120.0 km to 121.2 km, an increase of 1% below the preset 3% cap.",
      ),
      edits: [
        {
          quote: t("车队多行驶了 1.2 km。", "The fleet drove an extra 1.2 km."),
          note: t("同时给出两组原始里程。", "Include both observed distances."),
          replacement: t(
            "晚高峰回放中，基线车队行驶 120.0 km，动态车队行驶 121.2 km，增加 1.2 km。",
            "During the evening replay the fleet drove 120.0 km under the baseline and 121.2 km under dynamic routing, an extra 1.2 km.",
          ),
        },
        {
          quote: t(
            "里程增幅没有超过上限。",
            "The increase stayed within budget.",
          ),
          note: t("明确百分比和上限。", "Quantify the change against the cap."),
          replacement: t(
            "相对基线的里程增幅为 1%，低于预设的 3% 上限。",
            "The 1% increase over baseline stayed below the preset 3% cap.",
          ),
        },
      ],
    },
    {
      id: "C.1",
      title: t("结果稳定性", "Uncertainty"),
      question: t(
        "只做了一次配对回放，能判断结果有统计显著性吗？",
        "Does one paired replay establish statistical significance?",
      ),
      section: limits,
      evidence: t(
        "单次配对回放只能描述当次差异，无法估计不同晚高峰之间的变异。",
        "A single paired replay describes the observed difference but cannot estimate variation across evenings.",
      ),
      edits: [
        {
          quote: t(
            "我们只报告了当次差异。",
            "We reported an observed difference.",
          ),
          note: t("说明配对设计的限制。", "Identify the limit of one pair."),
          replacement: t(
            "一次配对回放无法估计跨晚变异，我们只报告这次回放的观测差异。",
            "One pair cannot estimate variation across evenings, so we report only the observed difference.",
          ),
        },
        {
          quote: t(
            "我们没有声称统计显著。",
            "We make no claim of statistical significance.",
          ),
          note: t(
            "指出后续验证需要的样本。",
            "Explain how to estimate uncertainty later.",
          ),
          replacement: t(
            "本次结果没有显著性结论。需要更多独立晚高峰配对回放才能估计差异区间。",
            "We make no significance claim. Estimating an interval for the difference requires independent paired replays across more evenings.",
          ),
        },
      ],
    },
    {
      id: "C.2",
      title: t("适用范围", "Scope"),
      question: t(
        "晚高峰的结论能否推广到全天配送？",
        "Can the evening peak result be generalized to all-day delivery?",
      ),
      section: limits,
      evidence: t(
        "样本只覆盖晚高峰，未包含平峰或早高峰订单，不能据此推断全天效果。",
        "Only evening peak orders were simulated. The absence of off-peak and morning orders precludes an all-day estimate.",
      ),
      edits: [
        {
          quote: t(
            "研究范围仅限晚高峰。",
            "The study covers the evening peak only.",
          ),
          note: t(
            "具体说明遗漏的时段。",
            "Name the periods that were omitted.",
          ),
          replacement: t(
            "样本只覆盖晚高峰，没有早高峰或平峰订单。",
            "The replay covers the evening peak and excludes morning and off-peak orders.",
          ),
        },
        {
          quote: t("我们没有推断全天效果。", "We draw no all-day conclusion."),
          note: t("解释推广前要做什么。", "Describe a test for broader use."),
          replacement: t(
            "在推断全天效果前，需要按时段分别回放并比较超时率与里程。",
            "An all-day estimate would require separate replays comparing lateness and distance in each period.",
          ),
        },
      ],
    },
  ]

  const lead = {
    A: t(
      "请说明动态调度与基线是否公平可比。",
      "I would like to understand the fairness of the comparison.",
    ),
    B: t(
      "结果有实际价值，但几个数字的口径需要澄清。",
      "The result is useful, but several figures need clarification.",
    ),
    C: t(
      "建议作者收窄结论，并明确证据边界。",
      "Please narrow the conclusion to what the evidence supports.",
    ),
  }
  const balanced: Record<PointId, string> = {
    "A.1": t(
      "我们选择了调度员可以即时执行的比较规则。",
      "We chose a comparison rule that dispatchers can apply as orders arrive.",
    ),
    "A.2": t(
      "两种方法获得订单信息的时间完全一致。",
      "The timing of order information is identical for both methods.",
    ),
    "B.1": t(
      "两组的差异来自超时订单数。",
      "The difference between the two rates comes from the number of late orders.",
    ),
    "B.2": t(
      "感谢提醒，百分点差与相对降幅确实需要分开说明。",
      "Thank you for asking us to distinguish the absolute change from the relative one.",
    ),
    "B.3": t(
      "我们以车队总里程衡量额外绕行的代价。",
      "We measured the cost of the detour across the entire fleet.",
    ),
    "C.1": t(
      "我们认同审稿人对样本量的担忧。",
      "We share the reviewer’s concern about sample size.",
    ),
    "C.2": t(
      "全天配送需要单独验证。",
      "All-day delivery requires a separate evaluation.",
    ),
  }
  const openings = {
    low: t(
      "感谢提醒，我们愿意进一步限定表述。",
      "Thank you for flagging this. We can qualify the wording.",
    ),
    med: balanced["B.2"],
    high: t(
      "原文给出了判断依据，我们保留这一限定下的结论。",
      "We stand by the conclusion within the stated limits of the evidence.",
    ),
  }
  const reviewer = (id: Reviewer) => t(`审稿人 ${id}`, `Reviewer ${id}`)
  const branch = (id: Reviewer) => points.filter((p) => owner(p.id) === id)
  const report = (id: Reviewer) =>
    [lead[id], ...branch(id).map((p) => p.question)].join("\n\n")
  return {
    points,
    reviewer,
    reviewTitle: (id: Reviewer) =>
      ({
        A: t("对照设计", "Comparison design"),
        B: t("指标与里程代价", "Metrics and distance trade-off"),
        C: t("证据边界", "Scope of the evidence"),
      })[id],
    salutation: (id: Reviewer) =>
      t(
        `尊敬的审稿人 ${id}，感谢您的审阅。以下是我们的逐点回复。`,
        `Dear Reviewer ${id}, thank you for your review. We address each point below.`,
      ),
    position: {
      careful: t(
        "一次晚高峰回放只能提供初步证据。我们愿意据此收窄结论。",
        "One evening peak replay provides preliminary evidence. We welcome the chance to narrow our claim.",
      ),
      balanced: "",
      assertive: t(
        "在本次晚高峰回放中，数据支持我们的结论。我们不将这一判断外推到其他时段。",
        "The results support our conclusion for this evening peak replay. We make no claim about other periods.",
      ),
    },
    comparisonTable: [
      t(
        "| 调度方法 | 超时率 | 车队总里程 |",
        "| Planner | Late rate | Fleet distance |",
      ),
      "| --- | ---: | ---: |",
      t("| 基线 | 12.5% | 120.0 km |", "| Baseline | 12.5% | 120.0 km |"),
      t("| 动态调度 | 10.0% | 121.2 km |", "| Dynamic | 10.0% | 121.2 km |"),
    ].join("\n"),
    branch,
    report,
    openings,
    opening: (id: PointId, tone: Stance) =>
      tone === "med" ? balanced[id] : openings[tone],
    title: t(
      "城市即时配送动态路径优化研究",
      "Dynamic Route Optimization for On-Demand Urban Delivery",
    ),
    abstract: t(
      "当新订单打乱配送顺序时，能否以有限绕行换取更多准时送达？我们在一次模拟晚高峰回放中优先降低超时率，将车队里程增幅限制在 3% 以内。",
      "Can a small detour protect delivery deadlines when new orders arrive? In one simulated evening peak replay we prioritized fewer late deliveries and capped the increase in fleet distance at 3%.",
    ),
    table,
    stanceNames: {
      low: t("审慎", "Cautious"),
      med: t("平衡", "Balanced"),
      high: t("坚定", "Firm"),
    },
    stages: zh
      ? ["添加评审", "分析意见", "核对证据", "汇总回复", "致领域主席"]
      : ["Add review", "Analyze", "Check evidence", "Assemble", "Chair letter"],
    chair: t(
      "尊敬的领域主席：\n\n感谢三位审稿人。给 A 的回复说明了两种方法如何在相同的运力和订单信息下比较。给 B 的回复澄清了表 2 的分母与代价。超时率从 12.5% 降至 10.0%，下降 2.5 个百分点，相对降幅为 20%。里程从 120.0 km 增至 121.2 km，增加 1%，低于 3% 上限。\n\n我们采纳 C 对适用范围的意见。该结果仅描述一次晚高峰模拟回放，不支持全天效果或统计显著性的判断。\n\n作者团队",
      "Dear Area Chair,\n\nThank you for the three reviews. Our response to A explains how we matched fleet constraints and order information. For B, we clarified the denominator and the cost in Table 2. The late rate fell from 12.5% to 10.0%, a difference of 2.5 percentage points or 20% relative to baseline. Distance rose from 120.0 km to 121.2 km, up 1% within the 3% cap.\n\nFollowing C’s advice, we limit the result to one simulated evening peak replay. We draw no conclusion about all-day performance or statistical significance.\n\nThe authors",
    ),
  }
}
export type RebuttalData = ReturnType<typeof rebuttalData>
