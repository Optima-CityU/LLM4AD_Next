# Third-Party Licenses

This project incorporates and/or is derived from third-party open-source
software. Their original copyright notices and license terms are reproduced
below, as required by the respective licenses.

---

## AutoResearchClaw

The AutoResearch module of this project is based on / adapted from
[AutoResearchClaw](https://github.com/aiming-lab/AutoResearchClaw),
which is distributed under the MIT License.

```
MIT License

Copyright (c) 2026 Aiming Lab

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## SimplePaper

The complete SimplePaper academic template in
`src/backend/app/templates/proposal_templates/simple-paper/` is vendored from
[jinhao-huang/SimplePaper](https://github.com/jinhao-huang/SimplePaper) at commit
`2e72c65032ef8ab19bc24fdd0cdb182f8cec27a7`. The original author notice is retained
below and in `LICENSE.txt`. The original unmodified source is retained in
`upstream/simplepaper.typ`; the usable source differs only in documented offline
font constants and two comments, not layout logic. See `ATTRIBUTION.md`,
`patches/open-fonts.patch.txt`, and `metadata.json` for exact provenance and SHA-256.

[typst-cn/awesome-typst-cn](https://github.com/typst-cn/awesome-typst-cn) was the
discovery reference, not the implementation source or an umbrella license.
No proprietary fonts, institutional logos, or upstream example PDFs are bundled.
The sample PDF/thumbnail are newly generated from labeled demonstration content.

```
MIT License

Copyright (c) 2024 1bitbool

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Existing NSFC compatibility presentation layer

`src/backend/app/templates/nsfc-proposal.typ` and its exact sample copy under
`proposal_templates/nsfc/` contain layout parameters adapted from
[Readon/NSFC-application-template-typst](https://github.com/Readon/NSFC-application-template-typst)
at commit `39e6baf84a3db6691c2e3c95134a7dbb97f1de6b`. This is the existing LLM4AD
compatibility style, not a new complete upstream template or a claim of funder
compliance. Its embedded original MIT notice is reproduced here.

```
MIT License

Copyright (c) 2024 Readon

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Existing offline Typst fonts

Both template samples reuse the existing build-time font cache, provisioned by
`src/frontend/scripts/fetch-typst-fonts.sh`. That script pins font files to
`typst-assets@v0.13.1` / `typst-dev-assets@v0.13.1` and checks their SHA-256.
These font binaries are not newly vendored into template source bundles.

- **Noto Serif CJK SC**: SIL Open Font License 1.1;
  https://github.com/notofonts/noto-cjk/blob/main/LICENSE .
- **Libertinus Serif**: SIL Open Font License 1.1;
  https://github.com/alerque/libertinus/blob/master/OFL.txt .
- **DejaVu Sans Mono**: Bitstream Vera license with public-domain DejaVu changes;
  https://dejavu-fonts.github.io/License.html .
- **NewComputerModernMath** (existing equation fallback): GUST Font License;
  https://ctan.org/pkg/newcomputermodern .

See the SimplePaper `metadata.json` for exact required filenames, hashes, source
URLs, and font-family names inspected from the existing bundled files. Reusing
the existing build cache requires retaining each font's original applicable
license; the SimplePaper MIT license does not relicense these fonts.

## Conference Typst templates

Complete source, dependency notices and exact package digests are bundled under
`src/backend/app/templates/proposal_templates/<id>/`. The application only adapts
local imports, documented font choices and the template's public API.

| Template | Pinned package | Source | Licenses, including bundled dependencies |
| --- | --- | --- | --- |
| ACL / EMNLP | tracl 0.6.1 | https://github.com/coli-saar/tracl | Apache-2.0; oxifmt MIT-0; ACL CSL CC-BY-SA-3.0 |
| IEEE | charged-ieee 0.1.4 | https://github.com/typst/templates | MIT-0 |
| ICML | lucky-icml 0.7.0 | https://github.com/daskol/typst-templates | MIT; lemmify GPL-3.0-only; ICML CSL CC-BY-SA-3.0 |
| ICLR | clear-iclr 0.7.0 | https://github.com/daskol/typst-templates | MIT; ICLR CSL CC-BY-SA-3.0 |
| NeurIPS | bloated-neurips 0.7.0 | https://github.com/daskol/typst-templates | MIT |

TeX Gyre Termes, Heros and Cursor 2.501 are provisioned as checksum-verified
static fonts from CTAN under the GUST Font License. The full font notice is
retained as `FONT-LICENSE.txt` in conference source bundles. Inconsolata static
fonts are pinned to googlefonts/Inconsolata commit
`39212f90dae56b526abc65121a7039a542eb11f9` under the SIL Open Font License 1.1;
the ACL bundle retains `INCONSOLATA-LICENSE.txt`. Font binaries stay in the
build-time cache rather than Git.

---

## shadcn/ui AI Elements

The shared native assistant uses Radix component compositions from
[shadcn/ui](https://github.com/shadcn-ui/ui), including the AI Elements reasoning,
tool and subagent source recipes at commit
`c666d3cf934de461faf5ebfb24717cf06ab3bbd5`, and `@shadcn/react` version 0.3.1
for Questionnaire behavior. Component imports and layout are adapted to the
existing platform theme. The shared virtualized assistant uses TanStack Virtual
for positioning and measurement rather than an additional message scroller.

```text
MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
