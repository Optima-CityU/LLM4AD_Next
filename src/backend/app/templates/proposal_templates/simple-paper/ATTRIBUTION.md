# SimplePaper attribution and local adaptation

## Upstream and discovery

- Implementation: https://github.com/jinhao-huang/SimplePaper
- Exact revision: `2e72c65032ef8ab19bc24fdd0cdb182f8cec27a7` (2025-04-16).
- Original author notice: **Copyright (c) 2024 1bitbool**.
- License: MIT; the complete unmodified notice is in `LICENSE.txt`.
- Discovery reference: https://github.com/typst-cn/awesome-typst-cn . This is a discovery directory, not the implementation, an umbrella license, or an endorsement.
- Original repository links in the README use `1bitbool/SimplePaper`; the pinned source is now hosted by `jinhao-huang/SimplePaper`.

The pinned repository was fetched into a new empty temporary directory. Its full template, license, README, paper example, homework example, and example bibliography were reviewed before vendoring or compilation. No upstream setup scripts were executed. Upstream example PDFs, logos, and embedded font outlines are not redistributed; the bundled sample is newly compiled from clearly labeled demonstration content.

## What is preserved

`upstream/simplepaper.typ` is the exact unmodified upstream implementation. `upstream/README.md` is the original usage/font documentation. `simplepaper.typ` preserves the **entire** upstream implementation, including title and multi-row authors, abstract/keywords, headings, headers/page numbering, paragraph indentation, figures/images/tables, lists, equations, raw blocks, links/references, bibliography defaults, and problem/solution helpers. It has no remote imports or package dependencies. `patches/open-fonts.patch.txt` records every local change; source and asset SHA-256 digests are in `metadata.json`.

There is no reconstructed layout engine and no institutional branding or compliance claim. A catalog-controlled renderer adapter should invoke the exported function directly; this asset bundle does not replace or modify that adapter.

## Exact public API

```typst
#let project(title: "", authors: (), abstract: none, keywords: (), body)
```

Use `#import "simplepaper.typ": project` followed by `#show: project.with(...)` and the document body. `authors` is a tuple of dictionaries, **not bare strings**; each requires `name`, with optional `organization` and `email` fields. `name`/`organization` accept Typst text content; email is a string. Example: `authors: ((name: "示例作者", organization: [Sample]),)`. `abstract` is content/string or `none`; `keywords` is a tuple of strings. The upstream function sets the GB/T 7714 numeric bibliography style but does **not** append a bibliography: include `#bibliography("references.bib")` exactly once in body content when needed. The additional exports `problem-counter`, `problem(body)`, and `solution(body)` remain available unchanged.

## Offline fonts and layout compatibility

The local version uses Noto Serif CJK SC in place of the five FangZheng families, Libertinus Serif for Georgia and Times New Roman, and DejaVu Sans Mono for Courier New and Menlo. The substitution changes font metrics and line breaks. The bundled resources carry their own licenses.

Block-level headings keep the original labels and avoid overlapping adjacent paragraphs. The indentation helper uses zero-width horizontal space inside a paragraph. This retains the blank paragraph without the vertical spacing directive that Typst 0.13.7 rejects there. The public `project` API is unchanged. The patch records all local changes against the pinned upstream file.

## Existing licensed build-time resources

Do not download fonts during compilation. Reuse `src/frontend/scripts/fetch-typst-fonts.sh`, which pins font binaries to `typst-assets@v0.13.1` / `typst-dev-assets@v0.13.1` and verifies per-file SHA-256. Backend Dockerfiles already run that script and expose the files through `TYPST_FONT_DIR=/app/typst-fonts`; local rendering uses `src/frontend/public/typst-fonts`. The required family names were inspected directly from these bundled files (not guessed from filenames).

- Noto Serif CJK SC Regular/Bold: SIL Open Font License 1.1, https://github.com/notofonts/noto-cjk/blob/main/LICENSE .
- Libertinus Serif Regular/Italic/Bold and related bundled faces: SIL Open Font License 1.1, https://github.com/alerque/libertinus/blob/master/OFL.txt .
- DejaVu Sans Mono Regular/Bold/Oblique/BoldOblique: Bitstream Vera license plus public-domain DejaVu changes, https://dejavu-fonts.github.io/License.html .
- NewComputerModernMath (equation fallback): GUST Font License, https://ctan.org/pkg/newcomputermodern . These math fonts are already included by the same pinned build script.

`metadata.json` records the required filenames, measured hashes, font families, license identifiers, and existing provisioning script. Font binaries are not duplicated in source exports. A source bundle is reproducible with the documented build-time font cache and the supported `typst==0.13.7` Python binding; it is not a standalone PDF merely because it contains an entry `.typ` file.

## Real sample and offline acceptance

`sample.typ`, `sample-image.svg`, and `sample-references.bib` are local demonstration content, distributed under the same MIT terms in `LICENSE.txt`. They do not contain research results, personal contact details, or a user's proposal. `sample.pdf` is a real compiled output; `sample.png` is a rasterization of its first page, not a fabricated PDF or upstream screenshot.

Run from the repository root with a Python environment containing the locked backend Typst binding:

```sh
python -I src/backend/app/templates/proposal_templates/simple-paper/validate_sample.py
```

The acceptance script uses the actual `paper_rendering.py` worker and bundled-font path resolver, with a fresh compiler root, empty HOME/cache, Linux seccomp socket denial, ignored system fonts, process timeout, and Chinese/formula/image/table/reference fixture. It also checks traversal denial and the active network filter. `--write-samples` explicitly regenerates the sample PDFs/thumbnails; normal validation does not mutate the bundle. Read `validation.json` for measured compiler/Pandoc identity, warnings, page count, text/font checks, worker hash and isolation evidence. Catalog `verified` is set only after this real acceptance succeeds.
