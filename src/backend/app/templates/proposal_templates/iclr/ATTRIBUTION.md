# ICLR vendored template

Copyright (c) 2024 Daniel Bershatsky. The complete upstream Typst implementation is by
Daniel Bershatsky, <https://github.com/daskol/typst-templates>, under the MIT
license retained verbatim in `LICENSE.txt` and `upstream/LICENSE`.

The embedded rights notices in the citation style identify it as CC-BY-SA-3.0
and credit Brenton M. Wiernik and Daniel Bershatsky. Those notices, title, and
all CSL content are unchanged. `licenses/CC-BY-SA-3.0.txt` contains the verbatim
license text from <https://creativecommons.org/licenses/by-sa/3.0/legalcode.txt>.

The exact distribution is **`@preview/clear-iclr:0.7.0`**, downloaded directly
without proxies from <https://packages.typst.org/preview/clear-iclr-0.7.0.tar.gz>.
Its archive SHA-256 is `0e53ca6572a01767a727aaea8e57dc2364572a771af31fabc1f890c55dec55ed`.
The source-distribution revision is `04bfcbd8796a322c5ab249905605239a88478095` in
[`typst/packages`](https://github.com/typst/packages/tree/04bfcbd8796a322c5ab249905605239a88478095/packages/preview/clear-iclr/0.7.0), committed
`2025-04-07T12:05:34Z`. `metadata.upstream_revision` refers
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

Serif uses the upstream aux.font.family override. The sans line-ruler family and raw-code monospace family have no auxiliary override, so the isolated font-only patch selects TeX Gyre Heros and TeX Gyre Cursor. Font metrics may change line wrapping; page geometry and layout rules are unchanged.

The serif font is selected with the upstream-supported `aux: (font: (family: "TeX Gyre Termes"))`.
No serif substitution is patched into the library. Only ICLR has a separate
`patches/open-fonts.patch.txt`, limited to its two unsupported secondary font
family declarations. It does not alter layout logic. Font binaries are not
stored in this asset bundle. The pinned, licensed files and checksums are
listed in `metadata.json`; the existing shared font provisioning script owns
their build-time installation.

A minimal wrapper call is:

```typst
#import "styles/templates/iclr/iclr.typ": iclr2025
#show: iclr2025.with(
  title: [Example manuscript],
  authors: ((names: ([Alex Example],), affilation: [Example Research Lab]),),
  abstract: [Example abstract.],
  bibliography: bibliography("references.bib"),
  accepted: none,
  aux: (font: (family: "TeX Gyre Termes")),
)
// The converted manuscript body follows here; emit bibliography only once.
```

An array of author-group dictionaries. Each group requires names as an array of content values, for example (names: ([Alex Example],), affilation: [Example Lab]). Optional fields are affilation (the upstream spelling), address, and email. Never pass bare strings or the ICML/NeurIPS pair.

Pass bibliography("references.bib") once as the named bibliography argument, without emitting it again in body. The upstream function applies local iclr.csl (CC-BY-SA-3.0, author–year); retain its upstream ICML title and authorship unchanged. Keep it beside iclr2025.typ.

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
