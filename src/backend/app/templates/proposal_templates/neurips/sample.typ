// Demonstration content only; no user research or experimental claims.
#import "neurips.typ": neurips2025

#show: neurips2025.with(
  title: [NeurIPS Template Demonstration],
  authors: (
    ((name: "Alex Example", affl: ("example",), email: "alex@example.invalid"),),
    (example: (institution: "Example Research Lab", country: "Example Country")),
  ),
  abstract: [
    Demonstration only. This small specimen exercises the vendored NeurIPS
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
local figure and table references.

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
