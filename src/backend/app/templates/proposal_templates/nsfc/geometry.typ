// Synthetic layout evidence only; no research claims or application content.
#import "nsfc-proposal.typ": nsfc-proposal
#show: nsfc-proposal.with(title: "Compatibility geometry fixture")

= 中文排版边界检查

== 段落标题甲

段落正文甲这是标题之后的第一行正文，用来验证真实字体边界。

== 列表标题乙

- 列表正文乙这是标题之后的第一条列表。

== 表格标题丙

#table(
  columns: (1fr, 1fr),
  [表格正文丙], [示意值],
  [仅作几何检查], [无实验结论],
)

== 长标题丁这一段中文小标题需要自然换行以检查末行和随后正文之间的真实间距而不是只检查标题首行的位置这一段中文小标题需要自然换行以检查末行和随后正文之间的真实间距

长标题正文丁保持可读间距，不能与标题末行重叠。

#pagebreak()
#block(height: 23.5cm)[]

== 页末标题戊

页末正文戊必须与前面的标题处于同一页，不能留下孤立标题。
