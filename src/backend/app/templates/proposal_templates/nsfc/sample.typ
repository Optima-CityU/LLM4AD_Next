// Sample content only; not a real application or an institutional compliance claim.
#import "nsfc-proposal.typ": nsfc-proposal
#show: nsfc-proposal.with(title: "NSFC 兼容排版样例")

*模板样例 / SAMPLE CONTENT — 不是用户的申请书。*

= （一）立项依据

本文件仅演示现有兼容模板的中文段落、蓝色标题和页边距，不声称符合任何特定年度或机构的申报要求。实际研究内容及提纲应由作者确认。

== 研究背景

正文使用已有的 Libertinus Serif 和 Noto Serif CJK SC 字体。示意公式 $a^2 + b^2 = c^2$ 用于检查数学符号，并非实验结论。

= （二）研究内容

#figure(
  table(
    columns: (1fr, 1fr),
    inset: 8pt,
    table.header([样例部分], [用途]),
    [中文标题], [展示现有兼容样式],
    [正文与表格], [展示字体与间距],
  ),
  caption: [示意性内容清单，不是实际研究数据。],
)

= （三）研究基础

本预览由与实际编译相同的离线工作进程生成。打开模板目录或浏览样例不应触发用户项目编译。
