// Demonstration content only.
#import "research-document.typ": research-document
#show: research-document.with(title: "Research document / 研究文档", authors: ("Author A", "作者乙"))

= Author-defined section / 作者自定章节

这份研究文档展示中英文混排、标题层次和段落间距。中文正文采用小四号字，数字与拉丁字母使用独立的西文字体，便于在一段文字中阅读数据、变量和英文缩写。

A research plan describes a question, a method and the evidence that would resolve it. This example keeps the author's own headings, labels and sequence.

== 一、Authored label

对于同一组观测数据，研究者可以比较不同的评估方法。标记 $a^2 + b^2 = c^2$ 用于说明行内公式的布局。文稿内容和章节结构均由作者决定。

=== 1.1 Authored subsection

- Author's first item.
- 作者的第二条。

#table(columns: (1fr, 3fr, 2fr), inset: 6pt,
  table.header([阶段], [研究工作], [产出]),
  [第 1 月], [整理材料与研究问题], [资料清单],
  [第 2 月], [核对数据并记录评价方法], [评价方案],
)

= References / 参考文献示例
#block[
  #set text(size: 11pt)
  #set par(first-line-indent: 0pt, hanging-indent: 2.2em, justify: false, leading: 0.87em)
  \[1\] Author A, Author B. Example reference for a mixed-script research document. Sample publication, 2026.
]
