// Demonstration content only; no user research or experimental claims.
#import "icml.typ": icml2025, lemmify, theorem, proof

#show: icml2025.with(
  title: [ICML Template Demonstration],
  authors: (
    ((name: "Alex Example", affl: ("example",), email: "alex@example.invalid"),),
    (example: (institution: "Example Research Lab", country: "Example Country")),
  ),
  abstract: [
    Demonstration only. A synthetic specimen with an author, an equation,
    a local figure, an illustrative table, and BibTeX references.
  ],
  bibliography: bibliography("sample-references.bib"),
  header: [ICML Template Demonstration],
  accepted: none,
  aux: (font-family: "TeX Gyre Termes"),
)
#show: lemmify

= Demonstration only

The objective @objective and illustrations @pipeline and @scores use
synthetic values. The local bibliography cites #cite(<sample2024>).

$ L(theta) = 1/n sum_(i=1)^n (f_theta(x_i) - y_i)^2 $ <objective>

#figure(
  image("sample-image.svg", width: 100%),
  caption: [Illustrative pipeline; no measured results.],
) <pipeline>

#figure(
  table(
    columns: (1fr, 1fr),
    table.header([*Example method*], [*Synthetic score*]),
    [Baseline], [0.40],
    [Candidate], [0.55],
  ),
  caption: [Illustrative values, not experimental results.],
) <scores>

#theorem(name: "Illustrative nonnegativity")[
  The objective in @objective is nonnegative for real residuals and $n > 0$.
]
#proof[Every squared residual is nonnegative.]

