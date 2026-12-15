type Priority = "time" | "distance"

// Both languages use the same nine source files in the author-paced workflow.
const sections = [
  ["研究目的与意义", "Purpose and significance"],
  ["国内外研究现状", "Prior work and evidence"],
  ["应用前景与学术价值", "Practical and research value"],
  ["参考文献", "References"],
  ["研究基础与条件", "Resources and preparation"],
  ["研究目标与内容", "Research objectives"],
  ["研究方法", "Methods"],
  ["可行性分析", "Feasibility"],
  ["创新点与计划", "Contribution and work plan"],
]

export function proposalData(
  zh: boolean,
  priority: Priority,
  applied: readonly number[],
) {
  const time = priority === "time"
  const local = (cn: string, en: string) => (zh ? cn : en)
  const edits = [
    {
      quote: local(
        "我们将采用最近可行插入法作为基线。",
        "We will use nearest feasible insertion as the baseline.",
      ),
      note: local(
        "为什么选择这条基线？请说明比较条件。",
        "Why this baseline? Explain what makes the comparison fair.",
      ),
      replacement: local(
        "最近可行插入法能即时接单，适合作为基线。两种方法使用相同的车辆和容量限制，每次决策只读取当时已到达的订单。",
        "Nearest feasible insertion provides a practical baseline because it can assign orders as they arrive. Both methods use the same fleet, capacity limits and orders visible at each decision.",
      ),
    },
    {
      quote: local(
        "我们还将测试简化版算法。",
        "We will also test a simpler version of the planner.",
      ),
      note: local(
        "请补充消融实验，明确移除哪个模块、控制哪些条件、比较哪些指标。",
        "Specify an ablation. What changes, what stays fixed and what do we measure?",
      ),
      replacement: local(
        "消融实验仅关闭超时风险预测模块，保留其余调度规则。固定订单序列和随机种子，逐晚比较超时率与车队总里程的变化。",
        "For the ablation, we will switch off only the lateness forecast. With order sequences and random seeds fixed, we will compare late rates and fleet distances evening by evening.",
      ),
    },
  ]

  const objective = time
    ? local(
        "优先降低超时率，车队总里程增幅不得超过 3%。",
        "Reduce the late delivery rate while capping the increase in fleet distance at 3%.",
      )
    : local(
        "优先缩短车队总里程，超时率不得高于基线。",
        "Reduce fleet distance while keeping the late delivery rate at or below baseline.",
      )
  const table = time
    ? local(
        `| 晚高峰预演 [1] | 基线 | 动态调度 | 相对变化 |
| --- | ---: | ---: | ---: |
| 超时率 | 12.5% | 10.0% | −20% |
| 车队总里程 | 120.0 km | 121.2 km | +1% |`,
        `| Evening pilot [1] | Baseline | Dynamic | Relative change |
| --- | ---: | ---: | ---: |
| Late rate | 12.5% | 10.0% | −20% |
| Fleet distance | 120.0 km | 121.2 km | +1% |`,
      )
    : local(
        `| 晚高峰指标 | 基线 [1] | 验证目标 |
| --- | ---: | --- |
| 车队总里程 | 120.0 km | 缩短里程 |
| 超时率 | 12.5% | 不高于基线 |`,
        `| Evening measure | Baseline [1] | Target |
| --- | ---: | --- |
| Fleet distance | 120.0 km | Shorter routes |
| Late rate | 12.5% | No increase |`,
      )

  const bodies = [
    time
      ? local(
          "晚高峰临时加单时，顺路多送一单可能导致后续订单超时。在虚构的配送回放中，基线超时率为 12.5% [1]。如果允许小幅绕行，能否让更多订单准时送达？",
          "One extra stop can push the next delivery past its deadline. In a fictional evening replay, 12.5% of baseline orders arrived late [1]. Could a small detour bring more orders in on time?",
        )
      : local(
          "晚高峰临时加单时，多辆车可能在同一片街区反复折返。在虚构的配送回放中，基线车队行驶了 120.0 km [1]。怎样才能减少绕行，同时保持原有的准时送达水平？",
          "During the evening peak, several vehicles may double back through the same neighborhood. In a fictional replay the baseline fleet drove 120.0 km [1]. Can we cut detours while keeping deliveries on time?",
        ),
    local(
      "示例中的最近可行插入法在满足容量限制的插入位置中，选择新增里程最短的位置 [2]。它只看眼前的绕行成本。调度规则允许调整未完成的路线 [3]，但尚不清楚提前预测后续超时风险能带来多少收益。",
      "The sample dispatch rule takes the shortest detour that fits vehicle capacity [2]. It considers only the immediate cost. Dispatchers may reorder future stops [3], but the value of forecasting delays further along the route remains uncertain.",
    ),
    time
      ? local(
          "调度员需要判断，为赶上即将关闭的配送时间窗，多绕一段路是否值得。逐晚配对比较可量化每减少一单超时所需的额外里程。",
          "Dispatchers need to know when a detour can save a delivery window. Paired evening runs will show the extra distance per late delivery avoided.",
        )
      : local(
          "调度员需要判断，能否把相邻站点合并到同一条路线上。逐晚配对比较可识别哪些里程节省并未以增加超时为代价。",
          "Dispatchers need to know when to combine nearby stops. Paired evening runs will identify distance savings that preserve on-time service.",
        ),
    local(
      "[1] 晚高峰订单回放记录。模拟数据，预演 A。\n\n[2] 最近可行插入法。示例算法说明，版本 B。\n\n[3] 车辆容量与改道规则。虚构调度手册，方案 C。",
      "[1] Evening order replay. Simulated dispatch log, pilot A.\n\n[2] Nearest feasible insertion. Example algorithm note B.\n\n[3] Capacity and rerouting rules. Fictional dispatch handbook C.",
    ),
    local(
      "示例材料含订单到达时间、承诺送达时间和路段耗时。回放器按时间顺序释放订单，记录每次改道。预演和正式评估使用不同的模拟夜间订单，避免用同一批数据调参与验收。",
      "The simulator releases orders in time order and logs every reroute. Each record includes a deadline and travel times. We will reserve separate simulated evenings for evaluation so that tuning cannot use the test orders.",
    ),
    [
      objective,
      table,
      time
        ? local(
            "预演中超时率下降 2.5 个百分点，相对下降 20%。里程增加 1%，在上限内。独立回放将检验这一趋势能否复现。",
            "The pilot drop of 2.5 percentage points is a 20% relative reduction. Distance rose by 1%, within the cap. Independent replays will test whether this pattern holds.",
          )
        : local(
            "先排除超时率高于基线的方案，再按总里程排序。若没有方案同时满足两项目标，则保留基线。",
            "Exclude plans that worsen the late rate, then rank the rest by distance. Keep the baseline if no plan meets both targets.",
          ),
    ].join("\n\n"),
    [
      local(
        "每次新订单到达时，固定在途路段，预测各站点的超时风险，再重排剩余站点。超时率 L 为超时订单数占总订单数的比例，总里程 D 为各车路线长度之和。",
        "At each arrival we will keep the current leg, forecast lateness and reorder the remaining stops. The late rate L is the share of overdue orders. Fleet distance D sums the route lengths.",
      ) +
        (time
          ? local(
              "在里程预算内选择预计超时率最低的路线。",
              " Choose the lowest predicted L within the distance budget.",
            )
          : local(
              "在预计超时率不升高的前提下选择总里程最短的路线。",
              " Choose the shortest route that keeps predicted L at or below baseline.",
            )),
      String.raw`$$
L = \frac{N_{\mathrm{late}}}{N}, \qquad D = \sum_{r} d_r
$$`,
      ...edits.map((edit, index) =>
        applied.includes(index) ? edit.replacement : edit.quote,
      ),
    ].join("\n\n"),
    local(
      "逐晚核对两组订单是否齐全。若求解超时，沿用原路线并记录回退次数。按晚重采样估计差值区间，结论仅限晚高峰。",
      "We will check that each pair serves the same orders. A timeout keeps the prior route and counts as a fallback. We will resample evenings to estimate uncertainty and limit conclusions to the evening peak.",
    ),
    local(
      "把每次改道与后续订单的剩余时间关联，解释调度收益来自哪些站点。首月固定回放规则，次月开展配对实验，第三个月交付可复现脚本与失败案例清单。",
      "We will trace how each detour changes the time left at later stops. We will set the replay rules in month one, run paired trials in month two and deliver reproducible scripts and a log of failed reroutes in month three.",
    ),
  ]

  return {
    title: local(
      "城市即时配送动态路径优化研究",
      "Dynamic Route Optimization for On-Demand Urban Delivery",
    ),
    chapters: sections.map(([cn, en], index) => ({
      id: `S${index + 1}`,
      title: local(cn, en),
      body: bodies[index],
      path: `${index + 1}-${cn}.md`,
    })),
    edits,
  }
}

export function proposalPdf(
  zh: boolean,
  priority: Priority,
  applied: readonly number[],
  template: "reading" | "formal",
) {
  const { title, chapters } = proposalData(zh, priority, applied)
  // Include the exact source and the layout revision in the static asset URL.
  const source = JSON.stringify([title, chapters, template, 1])
  let hash = 2166136261
  for (let i = 0; i < source.length; i++) {
    hash = Math.imul(hash ^ source.charCodeAt(i), 16777619)
  }
  return `/demo/proposal/${zh ? "zh" : "en"}-${priority}-${template}-${(hash >>> 0).toString(16)}.pdf`
}
