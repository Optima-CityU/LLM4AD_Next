#import "lib.typ": acl, abstract
#set bibliography(style: "association-for-computational-linguistics.csl")
#show: acl.with(title: [ACL-family template sample], authors: ((name: "Example Author", affiliation: [Example University], email: "author@example.org"),), anonymous: false)
#abstract[Demonstration only. This sample verifies the complete community template with an offline compiler. 模板样例，不是用户的研究内容。]

= Introduction
This demonstration uses the full upstream layout, including its page geometry, typography, heading hierarchy and reference formatting. It is a sample document rather than a paper submitted to any venue.

中文段落用于验证中英混排。作者可以修改正文、样式和参考文献，并根据投稿要求确认最终版式。

= Research question
The purpose is to verify that mathematical notation, figures and references render together. A simple objective is
$ min_(theta) sum_(i=1)^n (y_i - f_theta(x_i))^2 + lambda norm(theta)^2. $
The expression and the following table are sample data only.

#figure(table(columns: (1fr, 1fr), inset: 4pt, [Method], [Outcome], [Baseline], [Reference], [Candidate], [Measured]), caption: [Illustrative comparison, not experimental results.])

= Method
We retain the complete upstream template implementation and compile it with locally provisioned fonts. The source bundle includes the template and its dependency notices. The text follows the same content pipeline as an ordinary user document.

#figure(image("sample-image.svg", width: 100%), caption: [A sample research workflow.])

= Evaluation
We verify that all source imports resolve locally, that the sandbox rejects external reads, and that the resulting PDF contains the expected text. Figures, formulas, citations and tables are checked together. @sample2024

= Discussion
The layout remains editable within the project. A different template can be selected without replacing the author's wording. This sample does not certify submission compliance for a particular conference year.

= Conclusion
The bundled full template is ready for offline preview and further editing.

#bibliography("sample-references.bib")
