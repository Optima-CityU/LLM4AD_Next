# NeurIPS vendored template

Copyright (c) 2023–2024 Daniel Bershatsky. The complete upstream Typst implementation is by
Daniel Bershatsky, <https://github.com/daskol/typst-templates>, under the MIT
license retained verbatim in `LICENSE.txt` and `upstream/LICENSE`.

The exact distribution is **`@preview/bloated-neurips:0.7.0`**, downloaded directly
without proxies from <https://packages.typst.org/preview/bloated-neurips-0.7.0.tar.gz>.
Its archive SHA-256 is `d074e6f1142da15fc1684623428e0fc5adaf53ef56e7eacb8046c4b930b7cf3e`.
The source-distribution revision is `c69d344ae2a782eda1d34baac3658fedc9e04e55` in
[`typst/packages`](https://github.com/typst/packages/tree/c69d344ae2a782eda1d34baac3658fedc9e04e55/packages/preview/bloated-neurips/0.7.0), committed
`2025-03-20T09:24:14Z`. `metadata.upstream_revision` refers
to that distribution repository, not a commit in daskol/typst-templates.

The similarly named daskol repository `v0.7.0` tag is not the source of these
vendored bytes. In particular, the Universe exports include different ICLR
font override handling and NeurIPS bibliography compatibility details.
`upstream/` is a complete, byte-for-byte copy of every regular file in the
actual Universe tarball, including original source, README, license, manifest,
and documentation examples. Original examples are archival documentation;
only root implementation files and local runtime dependencies are executed.

`patches/local-imports.patch.txt` records every runtime import change:
package-root absolute imports become sibling-relative imports, and any runtime
package imports point to complete vendored modules. The final hunk in this patch
also guards the abstract heading and its spacing for documents that supply
no abstract. The native sample retains its abstract. The pinned files in
`upstream/` remain unchanged.

The exported neurips alias targets neurips2023; the catalog intentionally calls neurips2025. Keep the upstream misleading 2024 comment in neurips2025.typ unchanged. The actual function and public notices refer to 2025.

The serif font is selected with the upstream-supported `aux: (font: (family: "TeX Gyre Termes"))`.
No serif substitution is patched into the library. Only ICLR has a separate
`patches/open-fonts.patch.txt`, limited to its two unsupported secondary font
family declarations. It does not alter layout logic. Font binaries are not
stored in this asset bundle. The pinned, licensed files and checksums are
listed in `metadata.json`; the existing shared font provisioning script owns
their build-time installation.

A minimal wrapper call is:

```typst
#import "styles/templates/neurips/neurips.typ": neurips2025
#show: neurips2025.with(
  title: [Example manuscript],
  authors: (((name: "Alex Example", affl: ("example",)),),
    (example: ("Example Research Lab",))),
  abstract: [Example abstract.],
  bibliography: bibliography("references.bib"),
  accepted: none,
  aux: (font: (family: "TeX Gyre Termes")),
)
// The converted manuscript body follows here; emit bibliography only once.
```

A pair (author_array, affiliation_dictionary). Each author requires a string name and affl as an array of affiliation keys (a single key string also works); email and equal are optional. Affiliation values are nonempty arrays or dictionaries with department, institution, location and country. Pass ((), (:)) for no authors, never bare names.

Pass bibliography("references.bib") once as the named bibliography argument, without emitting it again in body. Universe 0.7.0 defaults to the compiler-provided ieee numeric style, not natbib.csl; bibliography-opts can set style/title/full. No external CSL file is required.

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

Direct native compilation with Typst 0.13.7 and the documented font
directory produced no warnings.

The local compile check uses `font_paths` pointing to the provisioned shared
font directory and `ignore_system_fonts=True`. Full application sandbox-worker
acceptance, generated PDFs/thumbnails, and validation digests are a separate
step. This asset slice does not create a validation report or mark the catalog
entry verified.
