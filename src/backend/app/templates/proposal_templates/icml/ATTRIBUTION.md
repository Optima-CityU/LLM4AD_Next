# ICML vendored template

Copyright (c) 2023 Daniel Bershatsky. The complete upstream Typst implementation is by
Daniel Bershatsky, <https://github.com/daskol/typst-templates>, under the MIT
license retained verbatim in `LICENSE.txt` and `upstream/LICENSE`.

The embedded rights notices in the citation style identify it as CC-BY-SA-3.0
and credit Brenton M. Wiernik and Daniel Bershatsky. Those notices, title, and
all CSL content are unchanged. `licenses/CC-BY-SA-3.0.txt` contains the verbatim
license text from <https://creativecommons.org/licenses/by-sa/3.0/legalcode.txt>.

The exact distribution is **`@preview/lucky-icml:0.7.0`**, downloaded directly
without proxies from <https://packages.typst.org/preview/lucky-icml-0.7.0.tar.gz>.
Its archive SHA-256 is `f3e3768067adc791736afd9d0ec057d525f43db994e9cc0fbd9383de46417d75`.
The source-distribution revision is `25ec1e67f63d3916f987696bddb021d2b9fab659` in
[`typst/packages`](https://github.com/typst/packages/tree/25ec1e67f63d3916f987696bddb021d2b9fab659/packages/preview/lucky-icml/0.7.0), committed
`2025-01-17T16:35:32Z`. `metadata.upstream_revision` refers
to that distribution repository, not a commit in daskol/typst-templates.

The similarly named daskol repository `v0.7.0` tag is not the source of these
vendored bytes. In particular, the Universe exports include different ICLR
font override handling and NeurIPS bibliography compatibility details.
`upstream/` is a complete, byte-for-byte copy of every regular file in the
actual Universe tarball, including original source, README, license, manifest,
and documentation examples. Original examples are archival documentation;
only root implementation files and local runtime dependencies are executed.

The package entry imports `lemmify:0.1.7`, so the complete GPL-3.0-only dependency
is included at `vendor/lemmify-0.1.7/` (all four source modules, README, manifest,
and full GPL license). Its direct archive is
<https://packages.typst.org/preview/lemmify-0.1.7.tar.gz> with SHA-256
`52cff46da76a069257a0280369fe10a4a24b89fa8cdbe22a2d355d62559f710d`.
The Typst package-distribution revision is
`98679d8574818ea4963c770028958266ae5ec81b` in `typst/packages`.
The bundle is identified as `MIT AND GPL-3.0-only AND CC-BY-SA-3.0`, preserving
each component's license rather than relabeling the dependency as MIT.

The archival original `upstream/template/main.typ` imports `algorithmic:0.1.0`.
That is an optional dependency of the upstream documentation example only;
neither the complete library entry nor this catalog's `sample.typ` imports it.
The archival example remains unmodified and is not an offline runtime entry.

`patches/local-imports.patch.txt` records every runtime import change:
package-root absolute imports become sibling-relative imports, and any runtime
package imports point to complete vendored modules. The final hunk in this patch
also guards the abstract heading and its spacing for documents that supply
no abstract. The native sample retains its abstract. The pinned files in
`upstream/` remain unchanged.

The upstream renderer floats image/table figures at column tops even in this short specimen. The complete theorem/proof API is supplied by the unmodified vendored lemmify dependency.

The serif font is selected with the upstream-supported `aux: (font-family: "TeX Gyre Termes")`.
No serif substitution is patched into the library. Only ICLR has a separate
`patches/open-fonts.patch.txt`, limited to its two unsupported secondary font
family declarations. It does not alter layout logic. Font binaries are not
stored in this asset bundle. The pinned, licensed files and checksums are
listed in `metadata.json`; the existing shared font provisioning script owns
their build-time installation.

A minimal wrapper call is:

```typst
#import "styles/templates/icml/icml.typ": icml2025
#show: icml2025.with(
  title: [Example manuscript],
  authors: (((name: "Alex Example", affl: ("example",)),),
    (example: ("Example Research Lab",))),
  abstract: [Example abstract.],
  bibliography: bibliography("references.bib"),
  accepted: none,
  aux: (font-family: "TeX Gyre Termes"),
)
// The converted manuscript body follows here; emit bibliography only once.
```

A pair (author_array, affiliation_dictionary). Each author requires a string name and affl as an array of affiliation keys; email and equal are optional. Affiliation values are nonempty arrays or dictionaries with department, institution, location and country. Pass ((), (:)) for no authors, never bare names.

Pass bibliography("references.bib") once as the named bibliography argument, without emitting it again in body. The upstream function applies local icml.csl (CC-BY-SA-3.0, author–year) to that content. Explicit cite(<key>) works; the root CSL file must stay beside icml2024.typ.

`accepted: none` is the upstream preprint mode and displays the supplied
sample author. `accepted: false` anonymizes review submissions;
`accepted: true` selects the upstream accepted-paper notice. The sample uses
preprint mode with explicit demonstration labels. This vendored older-year
style is a paper layout, not a current conference compliance claim.

`sample.typ`, `sample-image.svg`, and `sample-references.bib` are new, clearly
labeled demonstration source resources. Bibliography key `sample2024` is a
real bibliographic entry for Donald E. Knuth's *The TeXbook* (1984); the key is
shared with the Markdown acceptance fixture. No measurements or user research
are claimed. The local SVG uses TeX Gyre Termes and contains no external URL.

Direct Typst 0.13.7 compilation of the upstream ICML style emits exactly
`adding strings and types is deprecated` and
`this return unconditionally discards the content before it`.
Both also occur with a minimal `icml2025.with` show rule that does not
import lemmify or invoke a theorem or proof. Importing either style module
or lemmify without applying a style produces no warnings. These upstream
warnings are recorded for exact acceptance matching, not suppressed.

The local compile check uses `font_paths` pointing to the provisioned shared
font directory and `ignore_system_fonts=True`. Full application sandbox-worker
acceptance, generated PDFs/thumbnails, and validation digests are a separate
step. This asset slice does not create a validation report or mark the catalog
entry verified.
