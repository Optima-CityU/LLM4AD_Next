import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
let browser: Browser
let server: ViteDevServer
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-proposal-selection-vite-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
    import Markdown from 'react-markdown';import remarkGfm from 'remark-gfm';import remarkMath from 'remark-math';
    import rehypeHighlight from 'rehype-highlight';import rehypeKatex from 'rehype-katex';
    import {rehypeProposalSelection,readProposalTextSelection,proposalSelectionRange} from '@/lib/proposalTextSelection';
    function App(){
      const[content,setContent]=useState(window.selectionContent);
      window.updateContent=setContent;
      window.readSelection=(source=content)=>readProposalTextSelection(document.getElementById('preview'),source,window.getSelection());
      window.reverseSelection=(selection,source=content)=>proposalSelectionRange(document.getElementById('preview'),source,selection);
      return <><article id='preview'><Markdown remarkPlugins={[remarkGfm,remarkMath]} rehypePlugins={[rehypeHighlight,rehypeKatex,rehypeProposalSelection]}>{content}</Markdown></article><p id='outside'>Outside chapter evidence</p></>;
    }
    createRoot(document.getElementById('root')).render(<App/>);
    `,
    "proposal-text-selection-fixture.tsx",
    { loader: "tsx", jsx: "automatic" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    resolve: { alias: { "@": `${root}/src` } },
    optimizeDeps: {
      entries: [],
      noDiscovery: true,
      include: [
        "react",
        "react/jsx-runtime",
        "react-dom/client",
        "react-markdown",
        "remark-gfm",
        "remark-math",
        "rehype-highlight",
        "rehype-katex",
        "micromark-util-decode-string",
      ],
    },
    plugins: [
      {
        name: "proposal-selection-fixture",
        resolveId(id) {
          if (id === "virtual:proposal-selection") return "\0proposal-selection"
        },
        load(id) {
          if (id === "\0proposal-selection") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (
              request.url === "/synthetic.svg" ||
              request.url === "/favicon.ico"
            ) {
              response.statusCode = 204
              response.end()
              return
            }
            if (!request.url?.startsWith("/selection-test")) return next()
            response.setHeader("Content-Type", "text/html")
            response.end(
              '<html><body><div id="root"></div><script type="module" src="/@id/__x00__proposal-selection"></script></body></html>',
            )
          })
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, hmr: false },
  })
  await server.listen()
  const address = server.httpServer!.address()
  assert.ok(address && typeof address === "object")
  origin = `http://127.0.0.1:${address.port}`
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
    headless: true,
  })
})

after(async () => {
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

async function pageWith(content: string, run: (page: Page) => Promise<void>) {
  const page = await browser.newPage()
  const requests: string[] = []
  await page.route("**/api/**", async (route) => {
    requests.push(route.request().url())
    await route.abort()
  })
  await page.addInitScript((value) => {
    ;(window as any).selectionContent = value
  }, content)
  try {
    await page.goto(`${origin}/selection-test`)
    await expect(page.locator("#preview")).not.toBeEmpty()
    await run(page)
    assert.deepEqual(requests, [])
  } finally {
    await page.close()
  }
}

test("proposal selection browser: second repeated bold passage resolves its own source, including backward selections", async () => {
  const passage = "Repeated **same** and [link](https://example.invalid)."
  const content = `${passage}\n\n${passage}`
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate(() => {
      const element = document.querySelectorAll("#preview strong")[1]
      const text = document
        .createTreeWalker(element, NodeFilter.SHOW_TEXT)
        .nextNode()!
      const selection = window.getSelection()!
      selection.setBaseAndExtent(text, 4, text, 0)
      return {
        value: (window as any).readSelection(),
        display: selection.toString(),
      }
    })
    assert.deepEqual(evidence.value, {
      selection: {
        start: passage.length + 13,
        end: passage.length + 17,
        original_text: "same",
      },
      displayText: "same",
    })
    assert.equal(evidence.display, "same")
  })
})

test("proposal selection browser: formatted element boundaries preserve exact Markdown rather than whole-chapter text", async () => {
  const content =
    "# Heading\n\nBefore **bold** and [linked](https://example.invalid) after.\n\nOther chapter text."
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate(() => {
      const paragraph = document.querySelector("#preview p")!
      const end = paragraph.querySelector("a")!
      const range = document.createRange()
      range.setStart(paragraph, 0)
      range.setEnd(end, end.childNodes.length)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      return (window as any).readSelection()
    })
    const start = "# Heading\n\n".length
    const raw = "Before **bold** and [linked"
    assert.deepEqual(evidence, {
      selection: { start, end: start + raw.length, original_text: raw },
      displayText: "Before bold and linked",
    })
  })
})

test("proposal selection browser: escapes, atomic entities, Chinese emoji and CRLF retain raw offsets", async () => {
  const content = "中文😀 \\*转义\\* &amp; &#x1f600;\r\n下一行"
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate(() => {
      const text = document
        .createTreeWalker(
          document.querySelector("#preview p")!,
          NodeFilter.SHOW_TEXT,
        )
        .nextNode()!
      const range = document.createRange()
      range.setStart(text, "中文😀 ".length)
      range.setEnd(text, text.textContent!.length)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      const value = (window as any).readSelection()
      range.setStart(text, 3)
      selection.removeAllRanges()
      selection.addRange(range)
      return { value, splitSurrogate: (window as any).readSelection() }
    })
    const start = "中文😀 ".length
    assert.deepEqual(evidence.value, {
      selection: {
        start,
        end: content.length,
        original_text: content.slice(start),
      },
      displayText: "*转义* & 😀 下一行",
    })
    assert.equal(evidence.splitSurrogate, null)
  })
})

test("proposal selection browser: math, images and code reject uncertain endpoints and crossing ranges", async () => {
  const content = "Safe before $x^2$ ![image](synthetic.svg) `code` safe after."
  await pageWith(content, async (page) => {
    const result = await page.evaluate(() => {
      const selection = window.getSelection()!
      const results = []
      for (const selector of [".katex", "code", "p"]) {
        const target = document.querySelector(`#preview ${selector}`)!
        const range = document.createRange()
        range.selectNodeContents(target)
        selection.removeAllRanges()
        selection.addRange(range)
        results.push((window as any).readSelection())
      }
      return results
    })
    assert.deepEqual(result, [null, null, null])
  })
})

test("proposal selection browser: partial multi-codepoint entities fail closed without widening", async () => {
  await pageWith("A &NotEqualTilde; B &#x1f600; C", async (page) => {
    const evidence = await page.evaluate(() => {
      const text = document
        .createTreeWalker(
          document.querySelector("#preview p")!,
          NodeFilter.SHOW_TEXT,
        )
        .nextNode()!
      const selection = window.getSelection()!
      const values = []
      for (const [from, to] of [
        [2, 3],
        [2, 4],
        [7, 8],
      ]) {
        const range = document.createRange()
        range.setStart(text, from)
        range.setEnd(text, to)
        selection.removeAllRanges()
        selection.addRange(range)
        values.push((window as any).readSelection())
      }
      return values
    })
    assert.equal(evidence[0], null)
    assert.deepEqual(evidence[1], {
      selection: { start: 2, end: 17, original_text: "&NotEqualTilde;" },
      displayText: "≂̸",
    })
    assert.equal(evidence[2], null)
  })
})

test("proposal selection browser: stale source, changed DOM and external boundaries never guess a target", async () => {
  const content = "Repeated **same**.\n\nRepeated **same**."
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate((original) => {
      const element = document.querySelectorAll("#preview strong")[1]
      const text = document
        .createTreeWalker(element, NodeFilter.SHOW_TEXT)
        .nextNode()!
      const selection = window.getSelection()!
      const range = document.createRange()
      range.selectNodeContents(text)
      selection.removeAllRanges()
      selection.addRange(range)
      const stale = (window as any).readSelection(
        `${original}\n\nA newer saved paragraph.`,
      )
      text.textContent = "browser-translated"
      range.selectNodeContents(text)
      selection.removeAllRanges()
      selection.addRange(range)
      const changed = (window as any).readSelection()
      const outside = document.querySelector("#outside")!.firstChild!
      selection.setBaseAndExtent(outside, 0, text, 2)
      const external = (window as any).readSelection()
      selection.removeAllRanges()
      return {
        stale,
        changed,
        external,
        empty: (window as any).readSelection(),
      }
    }, content)
    assert.deepEqual(evidence, {
      stale: null,
      changed: null,
      external: null,
      empty: null,
    })
  })
})

test("proposal reverse selection: the second repeated formatted passage resolves exact text nodes without DOM or selection changes", async () => {
  const passage = "Repeated **same** and [link](https://example.invalid)."
  const content = `${passage}\n\n${passage}`
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate((source) => {
      const preview = document.querySelector("#preview")!
      const original = preview.innerHTML
      const strong = preview.querySelectorAll("strong")[1]
      const text = strong.firstElementChild!.firstChild!
      const outside = document.querySelector("#outside")!.firstChild!
      const active = window.getSelection()!
      active.setBaseAndExtent(outside, 0, outside, 7)
      const before = active.toString()
      const start =
        source.length - "same** and [link](https://example.invalid).".length
      const range = (window as any).reverseSelection({
        start,
        end: start + 4,
        original_text: "same",
      }) as Range | null
      return {
        text: range?.toString(),
        startNode: range?.startContainer === text,
        endNode: range?.endContainer === text,
        from: range?.startOffset,
        to: range?.endOffset,
        selectionUnchanged: active.toString() === before,
        domUnchanged: preview.innerHTML === original,
      }
    }, content)
    assert.deepEqual(evidence, {
      text: "same",
      startNode: true,
      endNode: true,
      from: 0,
      to: 4,
      selectionUnchanged: true,
      domUnchanged: true,
    })
  })
})

test("proposal reverse selection: formatted multi-node selections round-trip exact source endpoints", async () => {
  const content =
    "# Heading\n\nBefore **bold** and [linked](https://example.invalid) after."
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate((source) => {
      const start = "# Heading\n\n".length
      const original = "Before **bold** and [linked"
      const range = (window as any).reverseSelection({
        start,
        end: start + original.length,
        original_text: original,
      }) as Range | null
      if (!range) return null
      const active = window.getSelection()!
      active.removeAllRanges()
      active.addRange(range)
      return {
        value: (window as any).readSelection(source),
        startType: range.startContainer.nodeType,
        endType: range.endContainer.nodeType,
      }
    }, content)
    const start = "# Heading\n\n".length
    const original = "Before **bold** and [linked"
    assert.deepEqual(evidence, {
      value: {
        selection: {
          start,
          end: start + original.length,
          original_text: original,
        },
        displayText: "Before bold and linked",
      },
      startType: 3,
      endType: 3,
    })
  })
})

test("proposal reverse selection: escaped entities, emoji and CRLF keep UTF-16 boundaries atomic", async () => {
  const content = "中文😀 \\*转义\\* &amp; &#x1f600;\r\n下一行 &NotEqualTilde;"
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate((source) => {
      const ranges = [
        [2, 4],
        [5, source.length],
        [source.length - "&NotEqualTilde;".length, source.length],
      ].map(([start, end]) => {
        const range = (window as any).reverseSelection({
          start,
          end,
          original_text: source.slice(start, end),
        }) as Range | null
        if (!range) return null
        const active = window.getSelection()!
        active.removeAllRanges()
        active.addRange(range)
        return (window as any).readSelection()
      })
      const invalid = [
        [3, 4],
        [14, 17],
        [source.indexOf("\r\n") + 1, source.length],
      ].map(([start, end]) =>
        (window as any).reverseSelection({
          start,
          end,
          original_text: source.slice(start, end),
        }),
      )
      return { ranges, invalid }
    }, content)
    const selection = (start: number, end: number, displayText: string) => ({
      selection: { start, end, original_text: content.slice(start, end) },
      displayText,
    })
    assert.deepEqual(evidence.ranges, [
      selection(2, 4, "😀"),
      selection(5, content.length, "*转义* & 😀 下一行 ≂̸"),
      selection(content.length - "&NotEqualTilde;".length, content.length, "≂̸"),
    ])
    assert.deepEqual(evidence.invalid, [null, null, null])
  })
})

test("proposal reverse selection: opaque math, code, images and crossings cannot be highlighted as prose", async () => {
  const content = "Safe before $x^2$ ![image](synthetic.svg) `code` safe after."
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate((source) => {
      const ranges = [
        [0, source.length],
        [source.indexOf("code"), source.indexOf("code") + 4],
        [source.indexOf("x^2"), source.indexOf("x^2") + 3],
      ]
      return {
        rejected: ranges.map(([start, end]) =>
          (window as any).reverseSelection({
            start,
            end,
            original_text: source.slice(start, end),
          }),
        ),
        safe: (window as any)
          .reverseSelection({ start: 0, end: 11, original_text: "Safe before" })
          ?.toString(),
      }
    }, content)
    assert.deepEqual(evidence, {
      rejected: [null, null, null],
      safe: "Safe before",
    })
  })
})

test("proposal reverse selection: stale source, invalid offsets and changed or duplicate annotations fail closed", async () => {
  const content = "Repeated **same**.\n\nRepeated **same**."
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate((source) => {
      const start = "Repeated **same**.\n\nRepeated **".length
      const exact = { start, end: start + 4, original_text: "same" }
      const verifiedBefore = (window as any).reverseSelection(exact)?.toString()
      const invalid = [
        { ...exact, original_text: "else" },
        { ...exact, start: -1 },
        { ...exact, start: start + 0.5 },
        { ...exact, end: start },
        { ...exact, end: source.length + 1 },
      ].map((selection) => (window as any).reverseSelection(selection))
      const stale = (window as any).reverseSelection(
        exact,
        `${source}\nNew text`,
      )
      const strong = document.querySelectorAll("#preview strong")[1]
      const span = strong.firstElementChild!
      const text = span.firstChild!
      const original = text.textContent
      text.textContent = "translated"
      const changed = (window as any).reverseSelection(exact)
      text.textContent = original
      const duplicate = span.cloneNode(true)
      strong.appendChild(duplicate)
      const ambiguous = (window as any).reverseSelection(exact)
      duplicate.remove()
      span.setAttribute("data-proposal-source-start", "030")
      const malformed = (window as any).reverseSelection(exact)
      return { verifiedBefore, invalid, stale, changed, ambiguous, malformed }
    }, content)
    assert.deepEqual(evidence, {
      verifiedBefore: "same",
      invalid: [null, null, null, null, null],
      stale: null,
      changed: null,
      ambiguous: null,
      malformed: null,
    })
  })
})

test("proposal reverse selection: unpositioned visible insertions and Markdown-only endpoints are not widened", async () => {
  const content = "Before **bold** after."
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate((source) => {
      const boldMarkup = (window as any).reverseSelection({
        start: 7,
        end: 15,
        original_text: "**bold**",
      })
      const paragraph = document.querySelector("#preview p")!
      const strong = paragraph.querySelector("strong")!
      const inserted = document.createElement("span")
      inserted.textContent = "unpositioned content"
      paragraph.insertBefore(inserted, strong)
      const crossing = (window as any).reverseSelection({
        start: 0,
        end: source.length,
        original_text: source,
      })
      return { boldMarkup, crossing }
    }, content)
    assert.deepEqual(evidence, { boldMarkup: null, crossing: null })
  })
})

test("proposal reverse selection: newly inserted opaque elements cannot hide inside an otherwise mapped range", async () => {
  const content = "Before **bold** after."
  await pageWith(content, async (page) => {
    const evidence = await page.evaluate((source) => {
      const paragraph = document.querySelector("#preview p")!
      const strong = paragraph.querySelector("strong")!
      const request = { start: 0, end: source.length, original_text: source }
      const control = (window as any).reverseSelection(request)?.toString()
      const inserted = document.createElement("img")
      inserted.alt = "Not source-backed"
      paragraph.insertBefore(inserted, strong)
      return { control, opaque: (window as any).reverseSelection(request) }
    }, content)
    assert.deepEqual(evidence, { control: "Before bold after.", opaque: null })
  })
})
