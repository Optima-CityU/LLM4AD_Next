// Demonstration content only; no user research or experimental claims.
#import "iclr.typ": iclr2025

#show: iclr2025.with(
  title: [ICLR Template Demonstration],
  authors: (
    (names: ([Alex Example],), affilation: [Example Research Lab]),
  ),
  abstract: [
    Demonstration only. This small specimen exercises the vendored ICLR
    template with an author, an equation, a local figure, an illustrative
    table, and a BibTeX bibliography. All values are synthetic examples.
  ],
  bibliography: bibliography("sample-references.bib"),
  accepted: none,
  aux: (font: (family: "TeX Gyre Termes")),
)

= Demonstration only

This specimen shows formatting rather than a research result. We cite
#cite(<sample2024>) to demonstrate a locally resolved BibTeX reference.
@objective defines an illustrative objective; @pipeline and @scores show
local figure and table references. Inline code such as `score = 0.55`
uses the documented offline monospace font adaptation.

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

== Reproducible source

The figure and bibliography are source resources shipped with this specimen.
