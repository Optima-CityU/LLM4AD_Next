// Demonstration content only; not an author's proposal or institutional guidance.
#import "simplepaper.typ": project, problem, solution

#show: project.with(
  title: "SimplePaper 中文学术排版示例",
  authors: (
    (name: "示例作者甲", organization: [演示内容 / Sample only]),
    (name: "示例作者乙", organization: [离线排版验证]),
    (name: "示例作者丙", organization: [开放字体演示]),
    (name: "示例作者丁", organization: [多行作者布局验证]),
  ),
  abstract: [本文件是模板样例，不是用户的研究计划。样例使用完整的 SimplePaper 模板，验证中文、数学公式、图片、表格、交叉引用与参考文献的离线排版。文中内容仅用于展示，没有实际实验数据。],
  keywords: ("模板样例", "中文排版", "离线验证"),
)

= 研究背景与排版范围 <background>

*模板样例 / SAMPLE CONTENT — 不是用户的研究计划。*

本样例使用 SimplePaper 的完整上游实现 @simplepaper。仅替换字体常量，不重写标题、作者、页眉、分页、图表或参考文献规则。中文使用 Noto Serif CJK SC，西文使用 Libertinus Serif，等宽文本使用 DejaVu Sans Mono。

== 数学表达与文内引用

#set math.equation(numbering: "(1)")

对于示意目标函数，令 $x in RR^n$，写作

$ min_(x in RR^n) f(x) = sum_(i=1)^n (x_i - y_i)^2 + lambda norm(x)^2. $ <objective>

公式 @objective 仅演示数学排版，不代表研究结论。参见 @background，以及图片 @illustration 与表格 @checks。

== 图片与表格

#figure(
  image("sample-image.svg", width: 52%),
  caption: [原创几何插图（仅用于图片加载验证，不表达实验数据）。],
) <illustration>

#figure(
  table(
    columns: (1fr, 1fr, 1fr),
    inset: 7pt,
    table.header([内容类型], [离线资源], [检查目的]),
    [中文正文], [开放中文字体], [字形与段落],
    [数学公式], [数学字体], [符号与编号],
    [图片与文献], [本地 SVG / BibTeX], [资源与引用],
  ),
  caption: [验证项目清单；不是实验结果。],
) <checks>

= 结构、代码与文献

*本节仍为模板演示内容。* 后续内容检验上游页眉、页码和章节布局。

== 列表与文本样式

+ 保留模板原始布局实现、作者声明与许可文件。
+ *突出文本* 与 _强调文本_ 使用上游规则；编译不访问外部资源。

== 代码和作业辅助函数

```python
# Demonstration only: this code is typeset, never executed.
def squared_error(x, y):
    return sum((a - b) ** 2 for a, b in zip(x, y))
```

#problem[证明当 $x = y$ 且 $lambda = 0$ 时，上述示意目标函数取零值。]
#solution[每一项 $(x_i - y_i)^2$ 均为零，正则项也为零，因此目标函数值为零。]

== 参考来源

本地参考文献 @simplepaper 由 BibTeX 文件提供；外链仅作为文本链接排版，不在编译时读取。

#bibliography("sample-references.bib")
